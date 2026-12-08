// The engine's one hop to its host for agents' tools: it runs no previews and never opens `global.db`, so a preview
// command goes over IPC as a `preview.command` (answered by `preview.answer`/`preview.error`) and a host procedure as a
// `host.call` (answered by `host.answer`/`host.error`), each paired with its answer by `callId`.
import { engineToServer, type EngineToServer, type ServerToEngine } from '@relay-v3/contract';
import type { ToolHandler } from './server';

/** Each `preview_*` tool and the IPC preview command it becomes. */
const FORWARDED = {
  preview_status: 'status',
  preview_logs: 'logs',
  preview_snapshot: 'snapshot',
  preview_exec: 'exec',
} as const;

type PreviewCommand = Extract<EngineToServer, { type: 'preview.command' }>['command'];
type HostCall = Extract<EngineToServer, { type: 'host.call' }>['call'];
type HostAnswer = Extract<ServerToEngine, { type: 'host.answer' }>['answer'];

/** A preview tool the server's preview manager answers. */
export type PreviewTool = PreviewCommand['tool'];
/** A host procedure an engine may call (the contract's default-deny list). */
export type HostProcedure = HostCall['name'];
/** What host procedure `N` takes, and what it answers. */
export type HostInput<N extends HostProcedure> = Extract<HostCall, { name: N }>['input'];
export type HostOutput<N extends HostProcedure> = Extract<HostAnswer, { name: N }>['output'];

/** Every server reply the bridge settles a call with. */
export type BridgeReply = Extract<ServerToEngine, { type: 'preview.answer' | 'preview.error' | 'host.answer' | 'host.error' }>;

/** Pairs forwarded preview commands and host calls with the server's answers by `callId`. */
export class HostBridge {
  private nextCallId = 1;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private closedBy: Error | null = null;

  constructor(private readonly send: (message: EngineToServer) => void) {}

  /** One handler per `preview_*` tool; arguments are checked against the IPC contract before anything is sent. */
  handlers(): Record<string, ToolHandler> {
    return Object.fromEntries(Object.entries(FORWARDED).map(([name, tool]) => [name, (input: unknown) => this.preview(tool, input)]));
  }

  /** Runs preview command `tool` on the server; resolves with its output. */
  preview(tool: PreviewTool, input: unknown): Promise<unknown> {
    return this.forward((callId) => ({ type: 'preview.command', callId, command: { tool, input } }));
  }

  /** Calls host procedure `name` for this engine's project; resolves with its output. */
  host<N extends HostProcedure>(name: N, input: HostInput<N>): Promise<HostOutput<N>> {
    return this.forward((callId) => ({ type: 'host.call', callId, call: { name, input } })) as Promise<HostOutput<N>>;
  }

  /** Settles the call a server reply answers; a reply for no waiting call is ignored. */
  receive(reply: BridgeReply): void {
    const call = this.waiting.get(reply.callId);
    if (!call) return;
    this.waiting.delete(reply.callId);
    if (reply.type === 'preview.answer' || reply.type === 'host.answer') call.resolve(reply.answer.output);
    else call.reject(new Error(reply.error.message));
  }

  /** Refuses every call still waiting, and every later one, as when the engine drains. */
  close(reason: Error): void {
    this.closedBy = reason;
    for (const call of this.waiting.values()) call.reject(reason);
    this.waiting.clear();
  }

  /** Sends the message `build` makes for a fresh `callId` once the contract accepts it, and waits for its answer. */
  private forward(build: (callId: number) => unknown): Promise<unknown> {
    if (this.closedBy) return Promise.reject(this.closedBy);
    const callId = this.nextCallId++;
    let message: EngineToServer;
    try {
      message = engineToServer.parse(build(callId));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return new Promise((resolve, reject) => {
      this.waiting.set(callId, { resolve, reject });
      try {
        this.send(message);
      } catch (error) {
        this.waiting.delete(callId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}

/** The name the `preview_*` forwarding was first given; the same bridge. */
export { HostBridge as PreviewForwarder };
