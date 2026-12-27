// What a step running on a remote worker is offered of Relay's tools. Its calls are answered here on the main computer,
// so those that write Relay's own records (ticks, verdicts, reports) work as for a local step. Those that would act on
// the main computer's copy of the build, stale while the work is on the worker, or put its test load back here, are
// neither listed nor callable: the agent runs those in its own shell, on the worker.
import type { SqlConnection } from '@relay-v3/storage';
import type { ToolCaller, ToolHandler } from './server';

/** `preview` is hidden whole: the only action of it a step's agent is given is `exec`. */
const MAIN_COPY_TOOLS: readonly string[] = ['tests_run', 'git_status', 'preview'];
/** Whether a dispatch runs on a worker, through its primary key. */
const REMOTE_DISPATCH = 'SELECT 1 AS yes FROM step_dispatches WHERE id = ? AND worker_id IS NOT NULL';

/** Whether `caller`'s step runs on a worker. */
export const onWorker = (conn: SqlConnection, { dispatchId }: ToolCaller): boolean =>
  dispatchId !== null && conn.prepare(REMOTE_DISPATCH).get(dispatchId) !== undefined;

/** `handlers` with the tools that act on the main computer's copy hidden from a session whose step runs on a worker. */
export function hideFromRemoteSteps(conn: SqlConnection, handlers: Readonly<Record<string, ToolHandler>>): Record<string, ToolHandler> {
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => {
    if (!MAIN_COPY_TOOLS.includes(name)) return [name, handler];
    const shownTo = (caller: ToolCaller): boolean => !onWorker(conn, caller) && (handler.shownTo?.(caller) ?? true);
    return [name, Object.assign((args: Readonly<Record<string, unknown>>, caller: ToolCaller) => handler(args, caller), { shownTo })];
  }));
}
