import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { IDLE_CLOSE_MS, WARM_CHATS, idleToClose } from './idle';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('Idle chats are closed to free memory (performance, item 1)', function () {
  this.timeout(40000);

  test('the rule: the five most recently used stay open; one idle for half an hour, or a helper whose job is over, is closed', () => {
    const chats = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `c${n}`, lastActivity: n * 1000 }));
    assert.equal(WARM_CHATS, 5);
    assert.deepEqual(idleToClose(chats, 10_000).sort(), ['c1', 'c2']);
    assert.deepEqual(idleToClose(chats.slice(0, 5), 10_000), [], 'five or fewer: none is closed for the count');
    // (half an hour idle: closed however few are open)
    assert.deepEqual(idleToClose([{ id: 'old', lastActivity: 0 }, { id: 'new', lastActivity: IDLE_CLOSE_MS - 1 }], IDLE_CLOSE_MS), ['old']);
    // (a helper whose job is over is closed though it was the last one used, and does not take a warm place)
    assert.deepEqual(idleToClose([...chats.slice(0, 5), { id: 'helper', lastActivity: 9000, finished: true }], 10_000), ['helper']);
  });

  suite('on the fake runner', () => {
    let world: TestWorld;
    let runtime: Runtime;
    const value = <T>(outcome: Outcome<T>): T => {
      assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
      return (outcome as { ok: true; value: T }).value;
    };
    const open = async (agentName: string, more: { parentSessionId?: string; dispatchId?: string } = {}): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir, ...more }));
    const state = (session: Session) => runtime.journal.getSession(session.id)?.state;

    setup(() => {
      world = new TestWorld();
      runtime = world.open();
    });
    teardown(() => world.shutdown());

    test('past the cap the least recently used are closed; a chat with a reply running is kept, and so is one a message waits in', async () => {
      const oldest = await open('Oldest');
      world.time += 1000;
      const older = await open('Older');
      world.time += 1000;
      const working = await open('Working');
      value(runtime.sessions.send(working.id, { source: 'user', text: script({ wait: 1500 }) }));
      // (a second message waits behind the reply: the chat has more to do)
      value(runtime.sessions.send(working.id, { source: 'user', text: 'and then this' }));
      world.time += 1000;
      const newest = await open('Newest');
      // (one warm place: the newest idle chat keeps it; the working chat is never counted or closed)
      assert.deepEqual((await runtime.trimIdle({ keep: 1 })).sort(), [oldest.id, older.id].sort());
      assert.deepEqual([state(oldest), state(older), state(newest), runtime.sessions.isLive(working.id)], ['stopped', 'stopped', 'idle', true]);
      // Closed for sitting idle, not by the owner: mail may start it again, and its history is as it was
      assert.equal(runtime.sessions.wasRetired(oldest.id), true);
      assert.equal(world.events('sessions.trimmed').length, 1);
      // The reply that was running still ends as it would have, and the message behind it is answered
      await runtime.sessions.settled(working.id);
      assert.deepEqual(runtime.journal.listTurns(working.id).map((turn) => turn.state), ['ended', 'ended']);
    });

    test('a chat in charge of an open job and a helper on its task are kept; a helper whose job is over is closed at once', async () => {
      const lead = await open('Lead');
      const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'ship' })) as { runId: string };
      const { taskId } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'build it', spec: 'the spec', role: 'build' })) as { taskId: string };
      const helper = await open('Coder', { parentSessionId: lead.id, dispatchId: 'set-below' });
      const dispatch = value(runtime.orchestration.createDispatch({ taskId, agentName: 'Coder', sessionId: helper.id }));
      runtime.orchestration.setTaskState(taskId, 'dispatched');
      runtime.orchestration.setDispatchState(dispatch.id, 'ready');
      const plain = await open('Plain');
      // No warm places at all, and everyone idle for an hour: only the chat that is in no job is closed
      world.time += 60 * 60_000;
      assert.deepEqual(await runtime.trimIdle({ keep: 0 }), [plain.id]);
      assert.deepEqual([state(lead), state(helper)], ['idle', 'idle']);
      // The job ends: its helper has nothing more to be asked, and goes though it has a warm place to spare
      value(runtime.orchestrator.reportDone(helper.id, { taskId, dispatchId: dispatch.id, outcome: 'succeeded', summary: 'done' }));
      await runtime.orchestrator.quiet();
      await runtime.sessions.settled(lead.id);
      value(runtime.orchestration.setRunState(runId, 'completed'));
      assert.deepEqual(await runtime.trimIdle(), [helper.id]);
      assert.deepEqual([state(lead), state(helper)], ['idle', 'stopped']);
    });
  });
});
