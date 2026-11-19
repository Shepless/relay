import * as assert from 'node:assert/strict';
import type { WorkNode } from '../../shared/contracts/dashboard';
import { TestWorld } from '../testing/harness';
import { activityOf, buildDashboard } from './dashboard';

suite('Dashboard', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());
  const made = <T>(outcome: { ok: true; value: T } | { ok: false }): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };

  test('work is a tree under the chat that started it; each agent says what it is on and doing; what needs the user is listed once with its action', async () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const state = (id: string, ...states: Parameters<typeof journal.setSessionState>[1][]) => states.forEach((next) => journal.setSessionState(id, next));
    journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    journal.createSession({ id: 'coder', agentName: 'Coder', runnerKind: 'fake', parentSessionId: 'lead' });
    journal.createSession({ id: 'critic', agentName: 'Critic', runnerKind: 'fake', parentSessionId: 'lead' });
    journal.createSession({ id: 'scout', agentName: 'Scout', runnerKind: 'fake', parentSessionId: 'coder' });
    journal.createSession({ id: 'old', agentName: 'Docs', runnerKind: 'fake' });
    journal.createSession({ id: 'cut', agentName: 'Helper', runnerKind: 'fake' });
    state('lead', 'idle');
    state('coder', 'idle', 'working');
    state('critic', 'idle');
    state('scout', 'idle');
    state('old', 'idle', 'stopped');
    state('cut', 'idle', 'working', 'interrupted');

    const asked = made(journal.createTurn({ sessionId: 'lead', source: 'user' }));
    journal.upsertItem({ sessionId: 'lead', turnId: asked.id, kind: 'user_message', payload: { text: 'Please add a parser\nwith tests' } });
    journal.setTurnState(asked.id, 'running');
    journal.setTurnState(asked.id, 'ended');
    const building = made(journal.createTurn({ sessionId: 'coder', source: 'dispatch' }));
    journal.setTurnState(building.id, 'running');
    journal.upsertItem({ sessionId: 'coder', turnId: building.id, kind: 'user_message', payload: { text: 'task' } });
    journal.upsertItem({ sessionId: 'coder', turnId: building.id, kind: 'reasoning', payload: { text: 'hm' } });
    journal.upsertItem({ sessionId: 'coder', turnId: building.id, itemId: 'c1', kind: 'tool_call', payload: { callId: 'c1', title: 'Edit src/parser.ts', state: 'running' } });
    journal.upsertItem({ sessionId: 'critic', itemId: 'q', kind: 'question', payload: { questionId: 'q', title: 'Run npm test?\nin /repo', state: 'open', options: [{ id: 'once', label: 'Allow once' }] } });
    journal.upsertItem({ sessionId: 'old', kind: 'summary', payload: { text: 'Requested → Done\n- docs → written' } });

    const run = orchestration.createRun({ id: 'run', objective: 'Ship the parser', coordinatorSessionId: 'lead' });
    const inner = orchestration.createRun({ id: 'inner', objective: 'Look around', coordinatorSessionId: 'coder' });
    const give = (runId: string, title: string, agentName: string, sessionId: string, end?: 'succeeded') => {
      const task = orchestration.createTask({ runId, title, spec: 's', role: 'build' });
      orchestration.setTaskState(task.id, 'ready');
      orchestration.setTaskState(task.id, 'dispatched');
      const dispatch = orchestration.createDispatch({ taskId: task.id, agentName, sessionId });
      assert.equal(dispatch.ok, true);
      if (dispatch.ok) {
        orchestration.setDispatchState(dispatch.value.id, 'ready');
        if (end) {
          orchestration.setDispatchState(dispatch.value.id, end);
        }
      }
      return task;
    };
    give(run.id, 'Add the parser', 'Coder', 'coder');
    const reviewed = give(run.id, 'Review the parser', 'Critic', 'critic');
    give(inner.id, 'Find the grammar', 'Scout', 'scout', 'succeeded');
    orchestration.createGate({ taskId: reviewed.id, question: 'Ship without docs?', options: ['yes', 'no'] });

    const dashboard = buildDashboard(journal, orchestration, []);
    const shape = (node: WorkNode): unknown => [node.agent, node.headline, node.state, node.activity, node.children.map(shape)];
    // Happening now: one piece of work, titled by its job, with helpers nested as they were started
    assert.deepEqual(dashboard.now.map((work) => [work.sessionId, work.title, work.runId, shape(work.root)]), [
      [
        'lead',
        // (the chat's own words name it; its jobs are steps under it)
        'Please add a parser',
        'run',
        [
          'Lead',
          'Please add a parser',
          'idle',
          'Finished its reply',
          [
            ['Coder', 'Add the parser', 'working', 'Edit src/parser.ts', [['Scout', 'Find the grammar', 'done', 'Ready', []]]],
            ['Critic', 'Review the parser', 'waiting', 'Waiting for you: Run npm test?', []],
          ],
        ],
      ],
    ]);
    assert.equal(typeof dashboard.now[0].root.children[0].since, 'number');
    // Finished or quiet work is recent, not now
    assert.deepEqual(dashboard.recent.map((work) => [work.sessionId, work.root.state, work.root.result]).sort(), [
      ['cut', 'cut_off', null],
      ['old', 'stopped', 'Requested → Done\n- docs → written'],
    ]);
    // Needs you: the question with its choices, the decision with its choices, and the chat that was cut off
    assert.deepEqual(dashboard.needsYou.map((need) => [need.kind, need.agent, need.text, need.questionId, need.gateId !== null, need.options.map((option) => option.label)]).sort(), [
      ['answer', 'Critic', 'Run npm test?', 'q', false, ['Allow once']],
      ['cut_off', 'Helper', 'Was cut off when the window closed and could not be continued.', null, false, []],
      ['decision', 'Lead', 'Ship without docs?', null, true, ['yes', 'no']],
    ]);

    // The same picture through the API, and a helper's own chat sees its own helpers
    const answer = await runtime.request('dashboard.get', {});
    assert.equal(answer.ok, true);
    const own = await runtime.request('session.work', { sessionId: 'coder' });
    assert.deepEqual(own.ok && [own.value.sessionId, own.value.root.agent, own.value.root.children.map((child) => child.agent)], ['coder', 'Coder', ['Scout']]);
    assert.equal((await runtime.request('session.work', { sessionId: 'nobody' })).ok, false);
  });

  test('what an agent is doing is one plain line read from its chat', () => {
    const runtime = world.open();
    const { journal } = runtime;
    journal.createSession({ id: 's', agentName: 'Coder', runnerKind: 'fake' });
    const read = () => activityOf(journal.getSession('s')!, journal.listTurns('s'), journal.listItems('s')).activity;
    assert.equal(read(), 'Starting');
    journal.setSessionState('s', 'idle');
    assert.equal(read(), 'Ready');
    const turn = made(journal.createTurn({ sessionId: 's', source: 'user' }));
    journal.setSessionState('s', 'working');
    journal.setTurnState(turn.id, 'running');
    assert.equal(read(), 'Starting');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 'r', kind: 'reasoning', payload: { text: 'hm' } });
    assert.equal(read(), 'Thinking');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 't', kind: 'tool_call', payload: { callId: 't', title: 'Run npm test', state: 'running' } });
    assert.equal(read(), 'Run npm test');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 't', kind: 'tool_call', payload: { callId: 't', title: 'Run npm test', state: 'completed' } });
    assert.equal(read(), 'Thinking');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 'a', kind: 'assistant_message', payload: { text: 'All' } });
    assert.equal(read(), 'Writing');
    journal.createTurn({ sessionId: 's', source: 'user' });
    journal.setTurnState(turn.id, 'ended');
    journal.setSessionState('s', 'idle');
    assert.equal(read(), '1 message waiting to send');
  });
});
