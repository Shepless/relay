// What a step running on a remote worker is offered of Relay's tools. Its calls are answered here on the main computer,
// so those that write Relay's own records (ticks, verdicts, reports) work as for a local step. Those that would act on
// the main computer's copy of the build, stale while the work is on the worker, or put its test load back here, are
// neither listed nor callable: the agent runs those in its own shell, on the worker.
import type { SqlConnection } from '@relay-v3/storage';
import type { ToolCaller, ToolHandler } from './server';

/** `preview` is hidden whole: the only action of it a step's agent is given is `exec`. */
const MAIN_COPY_TOOLS: readonly string[] = ['tests_run', 'git_status', 'preview'];
/** Pairing sessions work in their own folder with their own shell, so these two, which read the repository root, would mislead them. */
const REPO_ROOT_TOOLS: readonly string[] = ['tests_run', 'git_status'];
const PAIRING_SESSION = 'SELECT 1 AS yes FROM worktree_sessions WHERE session_id = ? AND discarded_at IS NULL';
/** Whether a dispatch runs on a worker, through its primary key. */
const REMOTE_DISPATCH = 'SELECT 1 AS yes FROM step_dispatches WHERE id = ? AND worker_id IS NOT NULL';

/** Whether `caller`'s step runs on a worker. */
export const onWorker = (conn: SqlConnection, { dispatchId }: ToolCaller): boolean =>
  dispatchId !== null && conn.prepare(REMOTE_DISPATCH).get(dispatchId) !== undefined;

const inPairing = (conn: SqlConnection, { sessionId }: ToolCaller): boolean => conn.prepare(PAIRING_SESSION).get(sessionId) !== undefined;

/**
 * `handlers` with the tools that act on the main computer's copy hidden from a session whose step runs on a worker,
 * and the repo-root status and test tools hidden from a pairing session.
 */
export function hideFromRemoteSteps(conn: SqlConnection, handlers: Readonly<Record<string, ToolHandler>>): Record<string, ToolHandler> {
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => {
    const remote = MAIN_COPY_TOOLS.includes(name);
    const pairing = REPO_ROOT_TOOLS.includes(name);
    if (!remote && !pairing) return [name, handler];
    const shownTo = (caller: ToolCaller): boolean =>
      !(remote && onWorker(conn, caller)) && !(pairing && inPairing(conn, caller)) && (handler.shownTo?.(caller) ?? true);
    return [name, Object.assign((args: Readonly<Record<string, unknown>>, caller: ToolCaller) => handler(args, caller), { shownTo })];
  }));
}
