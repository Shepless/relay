import * as assert from 'node:assert/strict';
import { DISMISS } from '../../shared/needs';
import type { Runtime } from '../Runtime';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { buildDashboard, helperJobEnded } from './dashboard';

suite('A failed helper of a job that ended leaves Needs you by itself', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
    world.ticking = true;
  });
  teardown(() => world.shutdown());

  const SPEC = '.relay/milestones/v1/02-export.md';
  /** Lead's chat building a slice, with a Coder helper on it (a dispatch) that stopped with a problem. */
  const helperFailed = (runtime: Runtime) => {
    const { journal, orchestration } = runtime;
    journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    journal.setSessionState('lead', 'idle');
    const run = orchestration.createRun({ objective: 'Build 02', coordinatorSessionId: 'lead', specPath: SPEC });
    const task = orchestration.createTask({ runId: run.id, title: 'Build it', spec: 's', role: 'build' });
    orchestration.setTaskState(task.id, 'ready');
    orchestration.setTaskState(task.id, 'dispatched');
    const dispatchId = 'd1';
    journal.createSession({ id: 'coder', agentName: 'Coder', runnerKind: 'fake', parentSessionId: 'lead', dispatchId });
    assert.equal(orchestration.createDispatch({ id: dispatchId, taskId: task.id, agentName: 'Coder', sessionId: 'coder' }).ok, true);
    orchestration.setDispatchState(dispatchId, 'ready');
    for (const state of ['idle', 'working', 'failed'] as const) {
      journal.setSessionState('coder', state);
    }
    return { runId: run.id, dispatchId };
  };
  const asked = (runtime: Runtime) => buildDashboard(runtime.journal, runtime.orchestration, [], { recent: 12 }).needsYou.map((need) => [need.sessionId, need.kind]);
  const lines = (runtime: Runtime, sessionId: string) => runtime.journal.listItems(sessionId).filter((item) => item.kind === 'notice').map((item) => item.payload.text);

  test('while its job goes on it is asked about; once the job is stopped it is not, whatever its own state', () => {
    const runtime = world.open();
    const { runId } = helperFailed(runtime);
    assert.deepEqual(asked(runtime), [['coder', 'failed']]);
    runtime.orchestration.setRunState(runId, 'stopped');
    assert.deepEqual(asked(runtime), []);
    assert.equal(runtime.journal.getSession('coder')?.state, 'failed');
  });

  test('the rule for a job that ended: its run over, the chat it helps marked done, or, for a helper of no job, that chat closed', () => {
    const runtime = world.open();
    const { runId } = helperFailed(runtime);
    const { journal, orchestration } = runtime;
    const coder = () => journal.getSession('coder') as NonNullable<ReturnType<typeof journal.getSession>>;
    const ended = (session = coder()) => helperJobEnded(session, (id) => journal.getSession(id), orchestration);
    assert.equal(ended(), false);
    // (a job under way is not over because the chat in charge of it was closed to save memory)
    journal.setSessionState('lead', 'stopped');
    assert.equal(ended(), false);
    assert.equal(ended({ ...coder(), dispatchId: null }), true, 'a helper of no job: its chat closed ends it');
    journal.setDone('lead', 1);
    assert.equal(ended(), true);
    journal.setDone('lead', null);
    orchestration.setRunState(runId, 'completed');
    assert.equal(ended(), true);
  });

  test('the slice stopped: its failed helper is left as it is through the one end path, with one quiet line, and stays so', () => {
    const runtime = world.open();
    helperFailed(runtime);
    // (the job is still marked active: only the slice's end says it ended)
    runtime.endSliceQuestions(SPEC, 'the slice was stopped');
    assert.deepEqual(asked(runtime), []);
    assert.deepEqual(lines(runtime, 'coder'), [DISMISS.helperEnded]);
    runtime.endSliceQuestions(SPEC, 'the slice was stopped');
    assert.deepEqual(lines(runtime, 'coder'), [DISMISS.helperEnded], 'said once');
    // (started again and failing again later: it is asked about again)
    for (const state of ['starting', 'idle', 'working', 'failed'] as const) {
      runtime.journal.setSessionState('coder', state);
    }
    assert.deepEqual(asked(runtime), [['coder', 'failed']]);
  });

  test('at start, a failed helper whose job ended while Relay was closed is left as it is, with its line', async () => {
    const first = world.open();
    const { runId } = helperFailed(first);
    first.close();
    const raw = new StoreCore({ path: world.storePath });
    raw.run(`UPDATE runs SET state = 'stopped' WHERE id = ?`, runId);
    raw.close();
    const runtime = await world.start();
    assert.deepEqual(lines(runtime, 'coder'), [DISMISS.helperEnded]);
    assert.deepEqual(asked(runtime), []);
  });

  test('a helper that fails after its job was stopped is left as it is at once', async () => {
    const runtime = await world.start();
    const { runId } = helperFailed(runtime);
    assert.deepEqual(lines(runtime, 'coder'), [], 'its job was going on when it failed');
    runtime.orchestration.setRunState(runId, 'stopped');
    assert.deepEqual(lines(runtime, 'coder'), [DISMISS.helperEnded]);
  });
});
