import * as assert from 'node:assert/strict';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import type { Outcome } from './StoreCore';

suite('Orchestration store', () => {
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };
  const newRun = () => {
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    return runtime.orchestration.createRun({ objective: 'ship it', coordinatorSessionId: lead.id });
  };

  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.dispose());

  test('a task has one active dispatch; attempts are numbered once the earlier one is over', () => {
    const { orchestration } = runtime;
    const task = orchestration.createTask({ runId: newRun().id, title: 'build', spec: 'do it', role: 'build', dependsOn: ['t0'] });
    assert.deepEqual(task.dependsOn, ['t0']);
    const first = value(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder' }));
    assert.deepEqual([first.attempt, first.state], [1, 'starting']);
    assert.deepEqual(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder' }), {
      ok: false,
      reason: 'conflict',
      detail: `task ${task.id} already has an active dispatch (${first.id}, starting)`,
    });
    value(orchestration.setDispatchState(first.id, 'ready'));
    assert.equal(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder' }).ok, false);
    value(orchestration.setDispatchState(first.id, 'failed', { outcome: 'failed', lastError: 'exit 1' }));
    const second = value(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder' }));
    assert.equal(second.attempt, 2);
    assert.deepEqual(
      orchestration.listDispatches(task.id).map((dispatch) => [dispatch.attempt, dispatch.state, dispatch.outcome, dispatch.lastError]),
      [
        [1, 'failed', 'failed', 'exit 1'],
        [2, 'starting', null, null],
      ],
    );
  });

  test('a reported failure cannot be recorded as succeeded', () => {
    const { orchestration } = runtime;
    const task = orchestration.createTask({ runId: newRun().id, title: 'build', spec: 'do it', role: 'build' });
    const dispatch = value(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder' }));
    value(orchestration.setDispatchState(dispatch.id, 'ready'));
    assert.deepEqual(orchestration.setDispatchState(dispatch.id, 'succeeded', { outcome: 'failed' }), {
      ok: false,
      reason: 'conflict',
      detail: 'a dispatch reported as failed cannot be recorded as succeeded',
    });
    const after = orchestration.getDispatch(dispatch.id);
    assert.deepEqual([after?.state, after?.outcome], ['ready', null]);
  });

  test('mail arrives in order per recipient; the inbox can skip what was read or seen', () => {
    const { orchestration } = runtime;
    const run = newRun();
    const send = (to: string, subject: string) =>
      orchestration.sendMessage({ runId: run.id, from: 'worker', to, type: 'worker_done', subject, body: 'b', payload: { files: ['a.ts'] } });
    const one = send('lead', 'one');
    send('other', 'elsewhere');
    const two = send('lead', 'two');
    const three = send('lead', 'three');
    assert.deepEqual([one.sequence, two.sequence, three.sequence], [1, 3, 4]);
    assert.deepEqual(one.payload, { files: ['a.ts'] });
    value(orchestration.markMessageRead(two.id));
    assert.deepEqual(orchestration.inbox('lead').map((message) => message.subject), ['one', 'two', 'three']);
    assert.deepEqual(orchestration.inbox('lead', { unreadOnly: true }).map((message) => message.subject), ['one', 'three']);
    assert.deepEqual(orchestration.inbox('lead', { afterSequence: 1 }).map((message) => message.subject), ['two', 'three']);
  });

  test('a pack is delivered to a session once per hash', () => {
    const { orchestration, journal } = runtime;
    const a = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const b = journal.createSession({ agentName: 'Critic', runnerKind: 'fake' });
    assert.equal(orchestration.recordKnowledgeDelivery({ sessionId: a.id, packName: 'chat', packHash: 'h1' }), true);
    assert.equal(orchestration.recordKnowledgeDelivery({ sessionId: a.id, packName: 'chat', packHash: 'h1' }), false);
    assert.equal(orchestration.recordKnowledgeDelivery({ sessionId: a.id, packName: 'chat', packHash: 'h2' }), true);
    assert.equal(orchestration.recordKnowledgeDelivery({ sessionId: b.id, packName: 'chat', packHash: 'h1' }), true);
    assert.deepEqual(
      orchestration.listKnowledgeDeliveries(a.id).map((delivery) => [delivery.packName, delivery.packHash]),
      [
        ['chat', 'h1'],
        ['chat', 'h2'],
      ],
    );
  });

  test('a process is recorded once per pid and start time, and listed by session and state', () => {
    const { orchestration, journal } = runtime;
    const session = journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const runner = value(orchestration.recordProcess({ pid: 500, startedAt: 111, commandHash: 'runner', sessionId: session.id }));
    const mcp = value(orchestration.recordProcess({ pid: 501, startedAt: 112, commandHash: 'mcp', sessionId: session.id }));
    value(orchestration.recordProcess({ pid: 502, startedAt: 113, commandHash: 'other' }));
    assert.equal(orchestration.recordProcess({ pid: 500, startedAt: 111, commandHash: 'runner' }).ok, false);
    // The same pid reused by a later process is a different process
    assert.equal(orchestration.recordProcess({ pid: 500, startedAt: 999, commandHash: 'runner' }).ok, true);

    world.time = 5000;
    assert.equal(value(orchestration.setProcessState(runner.id, 'exited')).closedAt, 5000);
    assert.equal(value(orchestration.setProcessState(mcp.id, 'exit_unknown')).closedAt, null);
    assert.deepEqual(orchestration.listProcesses({ sessionId: session.id }).map((process) => [process.pid, process.state]), [
      [500, 'exited'],
      [501, 'exit_unknown'],
    ]);
    assert.deepEqual(orchestration.listProcesses({ state: 'running' }).map((process) => [process.pid, process.startedAt]), [
      [502, 113],
      [500, 999],
    ]);
  });

  test('a gate keeps its first answer', () => {
    const { orchestration } = runtime;
    const task = orchestration.createTask({ runId: newRun().id, title: 'build', spec: 'do it', role: 'build' });
    const gate = value(orchestration.createGate({ taskId: task.id, question: 'Merge?', options: ['yes', 'no'] }));
    world.time = 2000;
    value(orchestration.resolveGate(gate.id, { resolution: 'no', resolvedBy: 'user' }));
    assert.equal(orchestration.resolveGate(gate.id, { resolution: 'yes', resolvedBy: 'Lead' }).ok, false);
    const after = orchestration.getGate(gate.id);
    assert.deepEqual([after?.state, after?.resolution, after?.resolvedBy, after?.resolvedAt, after?.options], ['resolved', 'no', 'user', 2000, ['yes', 'no']]);
  });

  test('a finished check keeps its counts and stamp', () => {
    const { orchestration } = runtime;
    const run = newRun();
    const check = orchestration.startCheck({ runId: run.id, command: 'npm test', treeStamp: 'abc' });
    world.time = 9000;
    value(orchestration.finishCheck(check.id, 'failed', { exitCode: 1, passCount: 430, failCount: 2 }));
    assert.equal(orchestration.finishCheck(check.id, 'passed', { exitCode: 0, passCount: 432, failCount: 0 }).ok, false);
    const [stored] = orchestration.listChecks(run.id);
    assert.deepEqual(
      [stored.state, stored.treeStamp, stored.exitCode, stored.passCount, stored.failCount, stored.endedAt],
      ['failed', 'abc', 1, 430, 2, 9000],
    );
  });
});
