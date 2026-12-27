// Worker machines as the owner manages them (`global.workers`), and the one exchange a new machine makes to join. A
// pairing code is single use, lives ten minutes and only in this process's memory: a restart simply voids it.
import { WORKER_PATHS, type RpcHandler, type RpcInput, type RpcOutput, type WorkerId } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomBytes, randomUUID } from 'node:crypto';
import { HttpError, type RouteHandlers } from '../http/router';
import { CodedError } from '../ws/project-served';

const CODE_TTL_MS = 10 * 60_000;
/** Codes that may be waiting at once; issuing past this voids the oldest. */
const MAX_CODES = 8;
const DEFAULT_NAME = 'Linux worker';
/** The join command is pasted into a shell, so only an address with nothing a shell would read into it goes in. */
const SHELL_SAFE_ORIGIN = /^https?:\/\/[A-Za-z0-9.\-_[\]:]+$/;

type Pairing = NonNullable<RpcOutput<'global.workers'>['pairing']>;

interface WorkerControlOptions {
  readonly workers: GlobalStore['workers'];
  readonly now?: () => number;
}

function joinCommand(serverUrl: string | undefined): string {
  if (serverUrl === undefined) return 'relay worker pair <server-url>';
  const origin = URL.canParse(serverUrl) ? new URL(serverUrl).origin : '';
  if (!SHELL_SAFE_ORIGIN.test(origin)) throw new CodedError('invalid', 'The server address must be an http:// or https:// address');
  return `relay worker pair ${origin}`;
}

export function createWorkerControl({ workers, now = Date.now }: WorkerControlOptions) {
  /** Unredeemed codes, oldest first. */
  const codes = new Map<string, { readonly name: string; readonly expiresAt: number }>();

  const issue = (name = DEFAULT_NAME, serverUrl?: string): Pairing => {
    const command = joinCommand(serverUrl);
    for (const [code, pending] of codes) if (pending.expiresAt <= now()) codes.delete(code);
    const oldest = codes.keys().next().value;
    if (codes.size >= MAX_CODES && oldest !== undefined) codes.delete(oldest);
    const code = randomBytes(12).toString('base64url');
    const expiresAt = now() + CODE_TTL_MS;
    codes.set(code, { name, expiresAt });
    return { code, expiresAt, command };
  };

  /** Trades a live code for a new worker's identity; the code is spent whether or not anything after it succeeds. */
  const redeem = (code: string): { workerId: WorkerId; credential: string } => {
    const pending = codes.get(code);
    codes.delete(code);
    if (!pending || pending.expiresAt <= now()) throw new HttpError(401, 'That pairing code is wrong, used or expired');
    const workerId = randomUUID() as WorkerId;
    const credential = randomBytes(32).toString('base64url');
    workers.create({ id: workerId, name: pending.name, credential });
    return { workerId, credential };
  };

  const find = (workerId: WorkerId) => {
    const worker = workers.list().find((each) => each.id === workerId);
    if (!worker) throw new CodedError('notFound', `No worker ${workerId}`);
    return worker;
  };

  const assertProject = (projectId: string): void => {
    if (!workers.routing(projectId)) throw new CodedError('notFound', `No project ${projectId}`);
  };

  /** Applies a change; a revoked worker's socket is then closed by the server's watch on the `workers` table. */
  const apply = (input: RpcInput<'global.workers'>): Pairing | undefined => {
    switch (input.op) {
      case 'list':
        return undefined;
      case 'pair':
        return issue(input.name, input.serverUrl);
      case 'setProjectRouting':
        assertProject(input.projectId);
        workers.setRouting(input.projectId, { mode: input.mode, needs: input.needs });
        return undefined;
      case 'authorize':
        assertProject(input.projectId);
        if (find(input.workerId).status === 'revoked') throw new CodedError('conflict', 'That worker has been revoked; pair the machine again');
        workers.setAllowed(input.workerId, input.projectId, input.allowed);
        return undefined;
      case 'revoke':
        find(input.workerId);
        workers.revoke(input.workerId); // revoking one already revoked changes nothing
        return undefined;
    }
  };

  const manage: RpcHandler<'global.workers'> = async (input) => {
    const pairing = apply(input);
    return { workers: workers.list(), projects: workers.routings(), ...(pairing ? { pairing } : {}) };
  };

  return {
    handlers: { 'global.workers': manage },
    routes: { [WORKER_PATHS.pair]: async ({ code }) => redeem(code) } satisfies RouteHandlers,
  };
}
