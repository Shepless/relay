import * as assert from 'node:assert/strict';
import { TestWorld } from '../testing/harness';
import { buildBoard } from './board';

suite('Board', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());

  test('every session is a card in one column; a run carries its counters; a failed task is counted as failed', async () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const state = (id: string, ...states: Parameters<typeof journal.setSessionState>[1][]) => states.forEach((next) => journal.setSessionState(id, next));
    const lead = journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    const coder = journal.createSession({ id: 'coder', agentName: 'Coder', runnerKind: 'fake', parentSessionId: 'lead' });
    const critic = journal.createSession({ id: 'critic', agentName: 'Critic', runnerKind: 'fake', parentSessionId: 'lead' });
    const closed = journal.createSession({ id: 'closed', agentName: 'Docs', runnerKind: 'fake' });
    const broken = journal.createSession({ id: 'broken', agentName: 'Helper', runnerKind: 'fake' });
    state(lead.id, 'idle');
    state(coder.id, 'idle', 'working');
    state(critic.id, 'idle');
    state(closed.id, 'idle', 'stopped');
    state(broken.id, 'failed');
    journal.upsertItem({ sessionId: critic.id, itemId: 'q', kind: 'question', payload: { questionId: 'q', title: 'Run npm test?\nin /repo', state: 'open', options: [] } });
    journal.upsertItem({ sessionId: closed.id, kind: 'summary', payload: { text: 'Requested → Done\n- docs → written' } });
    journal.createTurn({ sessionId: lead.id, source: 'mail' });

    const run = orchestration.createRun({ id: 'run', objective: 'Ship', coordinatorSessionId: lead.id });
    const task = (title: string, sessionId: string, end: 'completed' | 'failed' | undefined) => {
      const created = orchestration.createTask({ runId: run.id, title, spec: 's', role: 'build' });
      orchestration.setTaskState(created.id, 'ready');
      orchestration.setTaskState(created.id, 'dispatched');
      const dispatch = orchestration.createDispatch({ taskId: created.id, agentName: 'x', sessionId });
      assert.equal(dispatch.ok, true);
      if (dispatch.ok) {
        orchestration.setDispatchState(dispatch.value.id, 'ready');
        if (end) {
          orchestration.setDispatchState(dispatch.value.id, end === 'completed' ? 'succeeded' : 'failed');
          orchestration.setTaskState(created.id, end);
        }
      }
      return created;
    };
    task('build it', coder.id, undefined);
    const reviewed = task('review it', critic.id, 'failed');
    orchestration.createGate({ taskId: reviewed.id, question: 'Go on?', options: ['yes', 'no'] });

    const board = buildBoard(journal, orchestration);
    assert.deepEqual(
      board.cards.map((card) => [card.sessionId, card.column, card.runId, card.task, card.needs, card.lastResult, card.queued]),
      [
        ['lead', 'idle', 'run', null, null, null, 1],
        ['coder', 'working', 'run', 'build it', null, null, 0],
        ['critic', 'needs_you', 'run', 'review it', 'Run npm test?', null, 0],
        ['closed', 'done', null, null, null, 'Requested → Done\n- docs → written', 0],
        ['broken', 'needs_you', null, null, 'It failed. Resume it or close it.', null, 0],
      ],
    );
    assert.deepEqual(board.runs, [
      { runId: 'run', objective: 'Ship', state: 'active', coordinatorSessionId: 'lead', worktreeId: null, tasks: 2, tasksDone: 0, tasksFailed: 1, dispatches: 2, workersRunning: 1, turns: 1, openGates: 1 },
    ]);
    // The same answer through the API, in the shape its clients check
    const answer = await runtime.request('board.get', {});
    assert.deepEqual(answer, { ok: true, value: board });
  });
});
