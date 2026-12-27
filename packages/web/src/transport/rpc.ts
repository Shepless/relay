import { RPC_CATALOG, type ProblemPayload, type EngineToServer, type RpcInput, type RpcName, type RpcOutput, type ServerToEngine } from '@relay-v3/contract';

type RpcErrorCode = Extract<EngineToServer, { type: 'rpc.error' }>['error']['code'];
type RpcCall = Extract<ServerToEngine, { type: 'rpc.call' }>;

/** A call as the browser sends it on `/ws`: a project's call names the project whose engine answers it. */
export type RpcCallMessage = RpcCall & { readonly projectId?: string };
/** The server's reply to one call. */
export type RpcReply = Extract<EngineToServer, { type: 'rpc.answer' | 'rpc.error' }>;

/** A call the server (or the connection) refused: the contract's category, the readable message, and the reason the engine named, if any. */
export class RpcFailure extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
    readonly problem?: ProblemPayload,
  ) {
    super(message);
    this.name = 'RpcFailure';
  }
}

interface Pending {
  readonly name: RpcName;
  readonly resolve: (output: unknown) => void;
  readonly reject: (error: RpcFailure) => void;
}

/**
 * Typed RPC over the socket: each call's input is checked against the contract before it is sent, and its answer
 * (checked on receipt by the socket) settles the promise with the procedure's output type.
 */
export class RpcClient {
  private nextCallId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly send: (message: RpcCallMessage) => void) {}

  call<N extends RpcName>(name: N, input: RpcInput<N>, projectId?: string): Promise<RpcOutput<N>> {
    const checked = RPC_CATALOG[name].input.safeParse(input);
    if (!checked.ok) return Promise.reject(new RpcFailure('invalid', `${name}: ${checked.issues.map((i) => `${i.path} ${i.message}`).join('; ')}`));
    const callId = this.nextCallId++;
    const call = { name, input: checked.value } as RpcCall['call'];
    return new Promise<RpcOutput<N>>((resolve, reject) => {
      this.pending.set(callId, { name, resolve: resolve as (output: unknown) => void, reject });
      this.send({ type: 'rpc.call', callId, call, ...(projectId === undefined ? {} : { projectId }) });
    });
  }

  /** Settles the call a reply answers; a reply to no waiting call is ignored (its caller has already been failed). */
  settle(reply: RpcReply): void {
    const pending = this.pending.get(reply.callId);
    if (!pending) return;
    this.pending.delete(reply.callId);
    if (reply.type === 'rpc.error') pending.reject(new RpcFailure(reply.error.code, reply.error.message, problemOf(reply.error)));
    else if (reply.answer.name !== pending.name) pending.reject(new RpcFailure('invalid', `${pending.name} was answered as ${reply.answer.name}`));
    else pending.resolve(reply.answer.output);
  }

  /** Fails one waiting call: its reply could not be read. */
  fail(callId: number, error: RpcFailure): void {
    this.pending.get(callId)?.reject(error);
    this.pending.delete(callId);
  }

  /** Fails every waiting call: the connection is gone, so no reply will come. */
  failAll(error: RpcFailure): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

export const problemOf = ({ reason, params, detail }: Extract<RpcReply, { type: 'rpc.error' }>['error']) =>
  reason === undefined ? undefined : { reason, ...(params ? { params } : {}), ...(detail === undefined ? {} : { detail }) };

/** Shows a change at once, then commits it; if the commit fails the change is rolled back and the failure rethrown. */
export async function optimistic<T>(change: { apply(): void; rollback(): void; commit(): Promise<T> }): Promise<T> {
  change.apply();
  try {
    return await change.commit();
  } catch (error) {
    change.rollback();
    throw error;
  }
}
