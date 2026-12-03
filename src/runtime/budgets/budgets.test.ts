import * as assert from 'node:assert/strict';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { buildDashboard } from '../board/dashboard';

/**
 * Budgets (design, section 12): Relay stays quick with a long history. A workspace with 200 chats,
 * each with helpers and a finished job, and one chat with 5,000 entries. Each budget is ten to twenty
 * times what this took when it was written (32 ms, 2 ms and 11 ms on a laptop), so it fails on a real slowdown, not on a busy machine.
 * What is timed is the processor time Relay's own process spent, not the time on the clock: tests running side by side
 * share the machine, and their work is not Relay's.
 */
suite('Budgets', function () {
  this.timeout(120000);
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
    world.ticking = true;
  });
  teardown(() => world.shutdown());
  const made = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };
  const timed = <T>(work: () => T): { value: T; ms: number } => {
    const from = process.cpuUsage();
    const value = work();
    const used = process.cpuUsage(from);
    return { value, ms: (used.user + used.system) / 1000 };
  };

  /** A chat with `turns` replies, each with a message in, some steps, and a message out. */
  const fill = (runtime: Runtime, sessionId: string, turns: number, steps = 3) => {
    const { journal } = runtime;
    for (let index = 0; index < turns; index++) {
      const turn = made(journal.createTurn({ sessionId, source: 'user' }));
      journal.upsertItem({ sessionId, turnId: turn.id, kind: 'user_message', payload: { text: `Please do part ${index} of the work, carefully.` } });
      journal.setTurnState(turn.id, 'running');
      for (let step = 0; step < steps; step++) {
        journal.upsertItem({ sessionId, turnId: turn.id, kind: 'tool_call', payload: { callId: `${turn.id}-${step}`, title: `Read src/part-${index}-${step}.ts`, state: 'completed', toolKind: 'read' } });
      }
      journal.upsertItem({ sessionId, turnId: turn.id, kind: 'assistant_message', payload: { text: `Part ${index} is done. ${'It reads well. '.repeat(20)}` } });
      journal.setTurnState(turn.id, 'ended');
    }
  };

  test('the Dashboard of a workspace with 200 chats, their helpers and their jobs is built in under 0.4 s', () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const core = runtime['core'];
    core.transaction(() => {
      for (let chat = 0; chat < 200; chat++) {
        const lead = `lead-${chat}`;
        journal.createSession({ id: lead, agentName: 'Lead', runnerKind: 'fake' });
        journal.setSessionState(lead, 'idle');
        fill(runtime, lead, 6);
        // Every fourth chat ran a job with two helpers
        if (chat % 4 === 0) {
          const run = orchestration.createRun({ objective: `Job ${chat}`, coordinatorSessionId: lead });
          for (const agent of ['Coder', 'Critic']) {
            const task = orchestration.createTask({ runId: run.id, title: `${agent} part`, spec: 'do it', role: agent === 'Coder' ? 'build' : 'review' });
            const helper = `${agent}-${chat}`;
            journal.createSession({ id: helper, agentName: agent, runnerKind: 'fake', parentSessionId: lead });
            journal.setSessionState(helper, 'idle');
            fill(runtime, helper, 4);
            orchestration.createDispatch({ taskId: task.id, agentName: agent, sessionId: helper });
          }
        }
      }
    });
    // (once to warm up, as a window that is already open would be)
    buildDashboard(journal, orchestration, [], { recent: 12 });
    const { value, ms } = timed(() => buildDashboard(journal, orchestration, [], { recent: 12 }));
    assert.ok(value.recent.length + value.yourTurn.length + value.now.length > 0);
    assert.ok(ms < 400, `the Dashboard took ${Math.round(ms)} ms`);
    // One chat's own work (what a chat asks for while its helpers work) reads only that chat
    const one = timed(() => runtime.request('session.work', { sessionId: 'lead-0' }));
    assert.ok(one.ms < 50, `one chat's work took ${Math.round(one.ms)} ms`);
  });

  test('a chat of 5,000 entries is read in under 0.2 s', async () => {
    const runtime = world.open();
    runtime.journal.createSession({ id: 'long', agentName: 'Lead', runnerKind: 'fake' });
    runtime.journal.setSessionState('long', 'idle');
    // 1,000 replies of 5 entries each
    runtime['core'].transaction(() => fill(runtime, 'long', 1000));
    assert.equal(runtime.journal.listItems('long').length, 5000);
    await runtime.request('session.transcript', { sessionId: 'long' });
    const from = process.cpuUsage();
    const answer = await runtime.request('session.transcript', { sessionId: 'long' });
    const used = process.cpuUsage(from);
    const ms = (used.user + used.system) / 1000;
    assert.equal(answer.ok && answer.value.items.length, 5000);
    assert.ok(ms < 200, `reading the chat took ${Math.round(ms)} ms`);
  });
});
