import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import { NodeProcessInspector } from '../processes/ProcessSpawner';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import type { TestWorld } from '../testing/harness';

export const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
export const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;
export async function waitFor(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
export const report = (outcome: 'succeeded' | 'failed', summary = 'did the task') => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome, summary, files: ['a.ts'] } } });

export const value = <T>(outcome: Outcome<T>): T => {
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
  return (outcome as { ok: true; value: T }).value;
};

/** The Orchestration suites' helpers on the world and runtime each test sets afresh (read through `at` when called). */
export function orchestrationHelpers(at: () => { world: TestWorld; runtime: Runtime }) {
  const open = async (agentName: string): Promise<Session> => value(await at().runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: at().world.dir }));
  const said = (session: Session) =>
    at()
      .runtime.journal.listItems(session.id)
      .filter((item) => item.kind === 'assistant_message')
      .map((item) => String(item.payload.text));
  /** A run with one ready task, made directly (no runner involved). */
  const runWithTask = (lead: Session, title = 'build it') => {
    const { runtime } = at();
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'ship' })) as { runId: string };
    const { taskId } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title, spec: 'the spec', role: 'build' })) as { taskId: string };
    return { runId, taskId };
  };
  const dispatchesOf = (runId: string) => at().runtime.orchestration.listRunDispatches(runId);
  const worker = (dispatchId: string) => {
    const { runtime } = at();
    return runtime.journal.getSession(runtime.orchestration.getDispatch(dispatchId)?.sessionId as string) as Session;
  };
  return { open, said, runWithTask, dispatchesOf, worker };
}
