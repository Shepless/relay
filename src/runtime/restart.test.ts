// test-seconds: 3
import * as assert from 'node:assert/strict';
import type { Session } from '../shared/contracts/journal';
import type { Runtime } from './Runtime';
import { StoreCore, type Outcome } from './store/StoreCore';
import { TestWorld } from './testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 10000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('Carrying on after a restart', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };

  /**
   * A job with a worker mid-reply, then the host gone. The first runtime is shut down cleanly (so no
   * process is left for the test to trip over), and the rows are put back as a host that died would
   * have left them: the worker working, its reply running, its attempt under way, the lead idle.
   */
  async function cutOff(withLoop: boolean): Promise<{ lead: Session; worker: Session; runId: string; taskId: string; dispatchId: string; loopId: string | undefined }> {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    world.agents.Coder.onMail = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'finished after the restart' } } }];
    const first = await world.start();
    const lead = value(await first.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const { runId } = value(first.orchestrator.runCreate(lead.id, { objective: 'survive a restart' })) as { runId: string };
    const { taskId } = value(first.orchestrator.taskCreate(lead.id, { runId, title: 'long work', spec: 'do it' })) as { taskId: string };
    const { dispatchId } = value(first.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' })) as { dispatchId: string };
    await waitFor('the worker to be mid-reply', () => first.orchestration.getDispatch(dispatchId)?.state === 'ready' && first.journal.listItems(first.orchestration.getDispatch(dispatchId)?.sessionId as string).length >= 2);
    const worker = first.journal.getSession(first.orchestration.getDispatch(dispatchId)?.sessionId as string) as Session;
    const loopId = withLoop ? first.orchestration.createLoop({ runId, callerSessionId: lead.id, kind: 'review_loop', title: 'Add the parser', maxRounds: 3, config: {} }).id : undefined;
    await first.shutdown();

    const raw = new StoreCore({ path: world.storePath });
    raw.run(`UPDATE sessions SET state = 'working' WHERE id = ?`, worker.id);
    raw.run(`UPDATE sessions SET state = 'idle' WHERE id = ?`, lead.id);
    raw.run(`UPDATE turns SET state = 'running', ended_at = NULL, stop_reason = NULL WHERE session_id = ?`, worker.id);
    raw.run(`UPDATE dispatches SET state = 'ready', ended_at = NULL WHERE id = ?`, dispatchId);
    raw.run(`UPDATE tasks SET state = 'dispatched', result_json = NULL WHERE id = ?`, taskId);
    raw.run(`UPDATE runs SET state = 'active', ended_at = NULL WHERE id = ?`, runId);
    raw.run(`DELETE FROM messages`);
    if (loopId) {
      raw.run(`UPDATE loops SET state = 'running', ended_at = NULL, ended_reason = NULL WHERE id = ?`, loopId);
    }
    raw.close();
    return { lead, worker, runId, taskId, dispatchId, loopId };
  }

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    repo = world.dir;
  });
  teardown(() => world.shutdown());

  test('a slice whose agent cannot be picked up again after a restart has failed, cut off: its job is stopped and its record says why, never left "being built"', async () => {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    const first = await world.start();
    const lead = value(await first.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const spec = '.relay/milestones/v1/parser.md';
    const { runId } = value(first.orchestrator.runCreate(lead.id, { objective: 'build the parser', specPath: spec })) as { runId: string };
    const { taskId } = value(first.orchestrator.taskCreate(lead.id, { runId, title: 'long work', spec: 'do it' })) as { taskId: string };
    const { dispatchId } = value(first.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' })) as { dispatchId: string };
    await waitFor('the worker to be mid-reply', () => first.orchestration.getDispatch(dispatchId)?.state === 'ready' && first.journal.listItems(first.orchestration.getDispatch(dispatchId)?.sessionId as string).length >= 2);
    first.sliceRecords.sync();
    await waitFor('its slice record', () => first.sliceRecords.forRun(runId)?.state === 'building');
    const worker = first.orchestration.getDispatch(dispatchId)?.sessionId as string;
    await first.shutdown();
    const raw = new StoreCore({ path: world.storePath });
    raw.run(`UPDATE sessions SET state = 'working' WHERE id = ?`, worker);
    raw.run(`UPDATE turns SET state = 'running', ended_at = NULL, stop_reason = NULL WHERE session_id = ?`, worker);
    raw.run(`UPDATE dispatches SET state = 'ready', ended_at = NULL WHERE id = ?`, dispatchId);
    raw.run(`UPDATE tasks SET state = 'dispatched', result_json = NULL WHERE id = ?`, taskId);
    raw.run(`UPDATE runs SET state = 'active', ended_at = NULL WHERE id = ?`, runId);
    raw.close();
    // (its runner cannot even start again, so its conversation cannot be picked up)
    world.fakeArgs = ['--fail-start'];
    world.continueAfterRestart = true;
    const runtime: Runtime = await world.start();
    const record = runtime.sliceRecords.forRun(runId);
    assert.equal(record?.state, 'failed');
    assert.match(record?.reason ?? '', /^Relay restarted part-way through its build, and could not pick it up again\. Its work so far is kept$/);
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'stopped');
    assert.equal(runtime.sliceRecords.wasCutOff(world.dir, spec), true);
    assert.match(runtime.sliceRecords.view(record as NonNullable<typeof record>).failure?.again ?? '', /carries its build on from the work it kept/);
    world.fakeArgs = [];
  });

  test("a chat still being started for the owner's message when Relay went away is started after the restart and the message sent; it is not told it was cut off", async () => {
    // (as a host that died while the agent was starting leaves it: the chat `starting`, its message written and waiting)
    const first = world.open();
    const fresh = first.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    const waiting = value(first.journal.createTurn({ sessionId: fresh.id, source: 'user' }));
    first.journal.upsertItem({ sessionId: fresh.id, turnId: waiting.id, kind: 'user_message', payload: { text: JSON.stringify({ steps: [{ say: 'hello' }] }) } });
    assert.equal(first.journal.getSession(fresh.id)?.state, 'starting');
    first.close();
    world.continueAfterRestart = true;
    const runtime: Runtime = await world.start();
    await runtime.sessions.settled(fresh.id);
    assert.deepEqual(runtime.journal.listTurns(fresh.id).map((turn) => [turn.source, turn.state]), [['user', 'ended']]);
    const items = runtime.journal.listItems(fresh.id);
    assert.ok(items.some((item) => item.kind === 'assistant_message' && item.payload.text === 'hello'));
    assert.deepEqual(items.filter((item) => item.kind === 'notice').map((item) => item.payload.noticeKind), []);
    assert.equal(runtime.journal.getSession(fresh.id)?.state, 'idle');
  });

  test('a worker that was cut off is continued with its memory, told to pick up where it left off, and the job goes on', async () => {
    const { lead, worker, runId, taskId, dispatchId } = await cutOff(false);
    world.continueAfterRestart = true;
    const runtime: Runtime = await world.start();
    // The agent in charge was resting while its worker worked. It is started again straight away,
    // so its chat does not read as closed while work it is in charge of goes on.
    assert.deepEqual([runtime.sessions.isLive(lead.id), runtime.journal.getSession(lead.id)?.state === 'stopped'], [true, false]);
    await waitFor('the worker to report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    // (its report completes the task from inside its reply, which ends only after: a slow machine still has that
    // reply running here, so it is awaited too, never assumed over)
    await runtime.sessions.settled(worker.id);

    // The cut-off reply is recorded as cut off; the chat was continued, not replaced
    const turns = runtime.journal.listTurns(worker.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state, turn.stopReason]), [
      ['dispatch', 'interrupted', 'host_restart'],
      ['system', 'ended', 'end_turn'],
    ]);
    assert.equal(runtime.journal.getSession(worker.id)?.runnerSessionId, worker.runnerSessionId);
    const items = runtime.journal.listItems(worker.id);
    assert.deepEqual(items.filter((item) => item.kind === 'notice').map((item) => item.payload.noticeKind), ['continued_after_restart']);
    const told = String(items.find((item) => item.turnId === turns[1].id && item.kind === 'user_message')?.payload.text);
    assert.equal(
      told,
      [
        '[restart] You were cut off',
        `run: ${runId}`,
        `task: ${taskId}`,
        `dispatch: ${dispatchId}`,
        '',
        'Relay was restarted while you were working, so your last reply was cut off part-way. Check what you had already done (the files are as you left them), then carry on from there. Do not start again from the beginning.',
        `When you are done, report with report_done (task "${taskId}", dispatch "${dispatchId}"), exactly once.`,
      ].join('\n'),
    );
    // The same attempt finished the task: nothing was abandoned or started over
    const dispatch = runtime.orchestration.getDispatch(dispatchId);
    assert.deepEqual([dispatch?.state, dispatch?.outcome, runtime.orchestration.listRunDispatches(runId).length], ['succeeded', 'succeeded', 1]);
    assert.equal(runtime.orchestration.getTask(taskId)?.result?.summary, 'finished after the restart');
    // The worker's report reached the agent in charge, which replied to it
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => [message.type, message.deliveredAt !== null]), [['worker_done', true]]);
    assert.deepEqual(runtime.journal.listTurns(lead.id).map((turn) => [turn.source, turn.state]), [['mail', 'ended']]);
    assert.equal(runtime.sessions.isLive(lead.id), true);
    assert.equal(runtime.orchestration.getRun(runId)?.state, 'active');
  });

  test('a worker whose conversation could not be picked up after a restart is given its task again, not only told to carry on', async () => {
    const { worker, runId, taskId, dispatchId } = await cutOff(false);
    world.continueAfterRestart = true;
    // (its tool cannot resume or load a conversation: the chat starts afresh)
    world.fakeArgs = ['--no-resume'];
    const runtime: Runtime = await world.start();
    await waitFor('the worker to report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(worker.id);
    world.fakeArgs = [];
    const items = runtime.journal.listItems(worker.id);
    assert.deepEqual(items.filter((item) => item.kind === 'notice').map((item) => item.payload.noticeKind), ['context_not_restored', 'continued_after_restart']);
    const turns = runtime.journal.listTurns(worker.id);
    const told = String(items.find((item) => item.turnId === turns[1]?.id && item.kind === 'user_message')?.payload.text);
    assert.match(told, /^\[restart\] You were cut off\n\nRelay was restarted while you were working, and your earlier conversation could not be picked up again, so you do not remember it\. Here is the task you were given\./);
    // (the task as it was first given: its ids, its title and spec, and how to finish)
    for (const line of [`run: ${runId}`, `task: ${taskId}`, `dispatch: ${dispatchId}`, '# long work', 'do it', `call the \`report_done\` tool exactly once with task "${taskId}"`]) {
      assert.ok(told.includes(line), line);
    }
    assert.equal(runtime.orchestration.getDispatch(dispatchId)?.state, 'succeeded');
  });

  test('a quiet start (RELAY_NO_PROBE=1, a throwaway copy for a screenshot) carries nothing on and ends nothing; the owner\'s first message carries the work on as a start would', async () => {
    const { lead, worker, taskId, dispatchId } = await cutOff(false);
    world.continueAfterRestart = true;
    world.quiet = true;
    const { NodeProcessSpawner } = await import('./processes/ProcessSpawner');
    const real = new NodeProcessSpawner();
    const started: string[] = [];
    world.spawner = { spawn: (spec) => (started.push(spec.command), real.spawn(spec)) };
    try {
      const runtime: Runtime = await world.start();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(started, [], 'no agent was started');
      assert.deepEqual([runtime.sessions.isLive(lead.id), runtime.sessions.isLive(worker.id)], [false, false]);
      assert.deepEqual(runtime.journal.listTurns(worker.id).map((turn) => [turn.source, turn.state]), [['dispatch', 'interrupted']], 'not told to carry on');
      assert.deepEqual([runtime.orchestration.getDispatch(dispatchId)?.state, runtime.orchestration.getTask(taskId)?.state], ['ready', 'dispatched'], 'and nothing ended in its place: it can still be carried on');
      // The owner writes: what the start held back is done now, once
      const other = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
      assert.equal((await runtime.request('session.send', { sessionId: other.id, text: JSON.stringify({ steps: [{ say: 'hi' }] }) })).ok, true);
      assert.equal(runtime.quiet, false);
      await waitFor('the worker to report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
      await runtime.orchestrator.quiet();
      await runtime.sessions.settled(lead.id);
      await runtime.sessions.settled(worker.id);
      assert.deepEqual(runtime.journal.listTurns(worker.id).map((turn) => [turn.source, turn.state]), [['dispatch', 'interrupted'], ['system', 'ended']]);
      assert.equal(runtime.journal.listItems(worker.id).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'continued_after_restart').length, 1, 'carried on once');
    } finally {
      world.quiet = false;
      world.spawner = undefined;
    }
  });

  test('a chat whose agent was moved to another AI tool since it was made moves with it when started again: its tool is set, the old tool\'s conversation is not asked for, and the agent starts from Relay\'s notes', async () => {
    const first = await world.start();
    const chat = value(await first.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
    value(first.sessions.send(chat.id, { source: 'user', text: JSON.stringify({ steps: [{ say: 'hello' }] }) }));
    await first.sessions.settled(chat.id);
    const before = first.journal.getSession(chat.id) as Session;
    assert.ok(before.runnerSessionId);
    await first.shutdown();
    // (made on Claude Code; its agent has been moved since, so its runner now starts on another tool)
    const raw = new StoreCore({ path: world.storePath });
    raw.run(`UPDATE sessions SET runner_kind = 'claude' WHERE id = ?`, chat.id);
    raw.close();
    world.launchKind = () => 'generic';
    const runtime: Runtime = await world.start();
    value(await runtime.sessions.resume(chat.id));
    const now = runtime.journal.getSession(chat.id) as Session;
    assert.equal(now.runnerKind, 'generic');
    assert.notEqual(now.runnerSessionId, before.runnerSessionId, "the old tool's conversation was not sent to the new one");
    assert.equal(now.runner?.route, undefined, 'it follows its agent: no route is pinned on it');
    assert.equal((now.runner?.handover as { from?: string } | undefined)?.from, 'records');
    const notices = runtime.journal.listItems(chat.id).filter((item) => item.kind === 'notice');
    assert.deepEqual(notices.map((item) => [item.payload.noticeKind, item.payload.text]), [['route', "Coder now runs on Generic, not Claude Code: it starts again here from Relay's notes of this chat."]]);
    assert.deepEqual(world.events('session.agent_moved').map((facts) => [facts.from, facts.to]), [['claude', 'generic']]);
  });

  test('a build, check and review that was cut off is handed back to the agent in charge once, with its worker not left running', async () => {
    const { lead, worker, runId, taskId, dispatchId, loopId } = await cutOff(true);
    world.continueAfterRestart = true;
    const runtime: Runtime = await world.start();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);

    assert.deepEqual([runtime.orchestration.getLoop(loopId as string)?.state, runtime.orchestration.getLoop(loopId as string)?.endedReason], ['interrupted', 'host_restart']);
    // Its worker is not continued: nothing would be waiting for its report
    assert.deepEqual([runtime.journal.getSession(worker.id)?.state, runtime.sessions.isLive(worker.id)], ['interrupted', false]);
    assert.deepEqual([runtime.orchestration.getDispatch(dispatchId)?.state, runtime.orchestration.getTask(taskId)?.state], ['abandoned', 'failed']);
    // One message, about the whole of it, and the agent in charge was started to read it
    const mail = runtime.orchestration.inbox(lead.id);
    assert.deepEqual(mail.map((message) => [message.type, message.subject, message.deliveredAt !== null]), [['escalation', 'Cut off by a restart: Add the parser', true]]);
    assert.ok(mail[0].body.includes(`review_loop_start, giving run ${runId}`));
    assert.deepEqual(runtime.journal.listTurns(lead.id).map((turn) => [turn.source, turn.state]), [['mail', 'ended']]);
  });

  test('a build, check and review cut off mid-build picks up where it was: the same builder continues, then it is reviewed and approved', async () => {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    world.agents.Coder.onMail = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'built after the restart' } } }];
    world.agents.Critic.onDispatch = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'fine', verdict: 'approved' } } }];
    const first = await world.start();
    const lead = value(await first.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const { loopId, runId } = value(first.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'write it', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
    await waitFor('the builder to be mid-reply', () => {
      const [dispatch] = first.orchestration.listRunDispatches(runId);
      return dispatch?.state === 'ready' && first.journal.listItems(dispatch.sessionId as string).length >= 2;
    });
    const [dispatch] = first.orchestration.listRunDispatches(runId);
    const builder = dispatch.sessionId as string;
    await first.shutdown();

    // The rows as a host that died mid-build would have left them
    const raw = new StoreCore({ path: world.storePath });
    raw.run(`UPDATE sessions SET state = 'working' WHERE id = ?`, builder);
    raw.run(`UPDATE sessions SET state = 'idle' WHERE id = ?`, lead.id);
    raw.run(`UPDATE turns SET state = 'running', ended_at = NULL, stop_reason = NULL WHERE session_id = ?`, builder);
    raw.run(`UPDATE dispatches SET state = 'ready', ended_at = NULL, last_error = NULL WHERE id = ?`, dispatch.id);
    raw.run(`UPDATE tasks SET state = 'dispatched', result_json = NULL WHERE id = ?`, dispatch.taskId);
    raw.run(`UPDATE loops SET state = 'running', ended_at = NULL, ended_reason = NULL, receipt_path = NULL WHERE id = ?`, loopId);
    raw.run(`DELETE FROM messages`);
    raw.run(`DELETE FROM gates`);
    raw.close();

    world.continueAfterRestart = true;
    const runtime: Runtime = await world.start();
    await waitFor('the loop to finish', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await runtime.reviewLoop.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);

    assert.deepEqual([runtime.orchestration.getLoop(loopId)?.state, runtime.orchestration.getLoop(loopId)?.round], ['approved', 1]);
    // The same builder, in the same chat, on the same attempt: no second builder was started
    const attempts = runtime.orchestration.listRunDispatches(runId);
    assert.deepEqual(attempts.map((attempt) => [attempt.agentName, attempt.attempt, attempt.state, attempt.id === dispatch.id]), [
      ['Coder', 1, 'succeeded', true],
      ['Critic', 1, 'succeeded', false],
    ]);
    assert.equal(attempts[0].sessionId, builder);
    assert.deepEqual(runtime.journal.listTurns(builder).map((turn) => [turn.source, turn.state]), [
      ['dispatch', 'interrupted'],
      ['system', 'ended'],
    ]);
    assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.reviewerAgent, review.verdict]), [['Critic', 'approved']]);
    // The agent in charge hears once, at the end, as if nothing had happened; it is not asked to start anything again
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => [message.type, message.subject]), [['worker_done', 'Review loop approved: Add the parser']]);
  });

  test('closing the window in the ordinary way mid-build ends nothing: the build is picked up at the next start, by the same builder, and approved', async () => {
    world.agents.Coder.onDispatch = [{ say: 'starting' }, { wait: 30000 }];
    world.agents.Coder.onMail = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'built after the restart' } } }];
    world.agents.Critic.onDispatch = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'fine', verdict: 'approved' } } }];
    const first = await world.start();
    const lead = value(await first.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const { loopId, runId } = value(first.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'write it', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
    await waitFor('the builder to be mid-reply', () => {
      const [dispatch] = first.orchestration.listRunDispatches(runId);
      return dispatch?.state === 'ready' && first.journal.listItems(dispatch.sessionId as string).length >= 2;
    });
    const [dispatch] = first.orchestration.listRunDispatches(runId);
    // No rows are touched by hand here: this is what Relay itself leaves when the window closes
    await first.shutdown();
    const raw = new StoreCore({ path: world.storePath });
    assert.deepEqual(
      [raw.get<{ state: string }>('SELECT state FROM loops WHERE id = ?', loopId)?.state, raw.get<{ state: string }>('SELECT state FROM dispatches WHERE id = ?', dispatch.id)?.state, raw.get<{ state: string }>('SELECT state FROM turns WHERE session_id = ?', dispatch.sessionId)?.state, raw.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE type <> 'dispatch'")?.n],
      ['running', 'ready', 'running', 0],
    );
    raw.close();

    world.continueAfterRestart = true;
    const runtime: Runtime = await world.start();
    await waitFor('the loop to finish', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await runtime.reviewLoop.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    assert.deepEqual([runtime.orchestration.getLoop(loopId)?.state, runtime.orchestration.getLoop(loopId)?.round], ['approved', 1]);
    assert.deepEqual(runtime.orchestration.listRunDispatches(runId).map((attempt) => [attempt.agentName, attempt.state, attempt.id === dispatch.id]), [['Coder', 'succeeded', true], ['Critic', 'succeeded', false]]);
    // The agent in charge hears once, of the approval: never of a stop or a failure it did not have
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => message.subject), ['Review loop approved: Add the parser']);
  });

  test('a restart after the reviewers approved does not set them to review the same thing again: what was left is finished', async () => {
    world.agents.Coder.onDispatch = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'built' } } }];
    world.agents.Critic.onDispatch = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'fine', verdict: 'approved' } } }];
    const first = await world.start();
    const lead = value(await first.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const { loopId, runId } = value(first.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'write it', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
    await waitFor('the loop to be approved', () => first.orchestration.getLoop(loopId)?.state === 'approved');
    await first.reviewLoop.quiet();
    await first.orchestrator.quiet();
    await first.sessions.settled(lead.id);
    assert.equal((first.orchestration.getLoop(loopId)?.config.progress as { phase: string }).phase, 'accept');
    const before = first.orchestration.listRunDispatches(runId).map((dispatch) => dispatch.id);
    await first.shutdown();

    for (const phase of ['accept', 'review']) {
      // The rows as a host that died after the verdict but before the report would have left them: once
      // with the progress as it is saved now, once as an older Relay saved it (still at "review")
      const raw = new StoreCore({ path: world.storePath });
      raw.run(`UPDATE loops SET state = 'running', ended_at = NULL, ended_reason = NULL, receipt_path = NULL, config_json = json_set(config_json, '$.progress.phase', ?) WHERE id = ?`, phase, loopId);
      raw.run(`UPDATE runs SET state = 'active', ended_at = NULL WHERE id = ?`, runId);
      raw.run(`DELETE FROM messages`);
      raw.close();
      world.continueAfterRestart = true;
      const runtime: Runtime = await world.start();
      await waitFor(`the loop to finish (${phase})`, () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
      await runtime.reviewLoop.quiet();
      await runtime.orchestrator.quiet();
      await runtime.sessions.settled(lead.id);
      assert.equal(runtime.orchestration.getLoop(loopId)?.state, 'approved', phase);
      // Nobody was started again, and the one verdict is still the only one
      assert.deepEqual(runtime.orchestration.listRunDispatches(runId).map((dispatch) => dispatch.id), before, phase);
      assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.reviewerAgent, review.round, review.verdict]), [['Critic', 1, 'approved']], phase);
      assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => message.subject), ['Review loop approved: Add the parser'], phase);
      await runtime.shutdown();
    }
  });

  test('with carrying on turned off, a restart leaves the work cut off and waits for the user', async () => {
    const { lead, worker, taskId, dispatchId } = await cutOff(false);
    const runtime: Runtime = await world.start();
    await runtime.orchestrator.quiet();
    assert.deepEqual([runtime.journal.getSession(worker.id)?.state, runtime.sessions.isLive(worker.id), runtime.sessions.isLive(lead.id)], ['interrupted', false, false]);
    assert.deepEqual([runtime.orchestration.getDispatch(dispatchId)?.state, runtime.orchestration.getTask(taskId)?.state], ['abandoned', 'failed']);
    assert.deepEqual(runtime.orchestration.inbox(lead.id).map((message) => [message.payload?.reason, message.deliveredAt]), [['interrupted', null]]);
  });

  test('after a restart, a worker that had asked something and was waiting for the answer is not cut off: it keeps its task', async () => {
    runtime = world.open();
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    const builder = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, parentSessionId: lead.id });
    runtime.journal.setSessionState(lead.id, 'idle');
    runtime.journal.setSessionState(builder.id, 'idle');
    const run = runtime.orchestration.createRun({ objective: 'o', coordinatorSessionId: lead.id });
    const task = runtime.orchestration.createTask({ runId: run.id, title: 'build', spec: 's', role: 'build' });
    runtime.orchestration.setTaskState(task.id, 'ready');
    runtime.orchestration.setTaskState(task.id, 'dispatched');
    const dispatch = value(runtime.orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: builder.id }));
    runtime.orchestration.setDispatchState(dispatch.id, 'ready');
    // It worked, asked Lead which way to go, and ended its turn: nothing of it was running when the window closed
    const turn = value(runtime.journal.createTurn({ sessionId: builder.id, source: 'dispatch' }));
    runtime.journal.setTurnState(turn.id, 'running');
    runtime.journal.setTurnState(turn.id, 'ended', { stopReason: 'end_turn' });
    runtime.orchestration.sendMessage({ runId: run.id, from: builder.id, to: lead.id, type: 'question', subject: 'Question about: build', body: 'Which way?', payload: { taskId: task.id, dispatchId: dispatch.id } });
    runtime.close();

    const next = world.open();
    await next.start();
    assert.deepEqual([next.orchestration.getDispatch(dispatch.id)?.state, next.orchestration.getTask(task.id)?.state], ['ready', 'dispatched']);
    assert.deepEqual(next.orchestration.inbox(lead.id).map((mail) => mail.type), ['question'], 'nobody is told it was interrupted');
    next.close();
  });

  test('after a restart, a chat that was waiting on the owner (its reply had finished) is not told it was cut off', async () => {
    world.continueAfterRestart = true;
    runtime = world.open();
    const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    runtime.journal.setSessionState(chat.id, 'idle');
    // It asked the owner something through a tool, and its reply ended: the question outlives the turn
    const turn = value(runtime.journal.createTurn({ sessionId: chat.id, source: 'user' }));
    runtime.journal.setTurnState(turn.id, 'running');
    runtime.journal.setTurnState(turn.id, 'ended', { stopReason: 'end_turn' });
    runtime.journal.setSessionState(chat.id, 'needs_user');
    runtime.close();

    const next = world.open();
    await next.start();
    const items = next.journal.listItems(chat.id);
    assert.equal(items.some((item) => item.kind === 'notice' && item.payload.noticeKind === 'continued_after_restart'), false, 'not carried on as if cut off');
    assert.equal(next.journal.listTurns(chat.id).length, 1, 'no "[restart] You were cut off" message was sent');
    next.close();
    world.continueAfterRestart = false;
  });

  test('after a restart, work that was under way is abandoned and said so; nothing is left looking as if it runs', async () => {
    runtime = world.open();
    // The rows a host leaves when it dies mid-loop: a builder on a task, a loop running (no runner is started here)
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    const builder = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, parentSessionId: lead.id });
    runtime.journal.setSessionState(lead.id, 'idle');
    runtime.journal.setSessionState(builder.id, 'idle');
    runtime.journal.setSessionState(builder.id, 'working');
    const run = runtime.orchestration.createRun({ objective: 'o', coordinatorSessionId: lead.id });
    const task = runtime.orchestration.createTask({ runId: run.id, title: 'build', spec: 's', role: 'build' });
    runtime.orchestration.setTaskState(task.id, 'ready');
    runtime.orchestration.setTaskState(task.id, 'dispatched');
    const dispatch = value(runtime.orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: builder.id }));
    runtime.orchestration.setDispatchState(dispatch.id, 'ready');
    const done = runtime.orchestration.createTask({ runId: run.id, title: 'earlier', spec: 's', role: 'build' });
    runtime.orchestration.setTaskState(done.id, 'ready');
    runtime.orchestration.setTaskState(done.id, 'dispatched');
    runtime.orchestration.setTaskState(done.id, 'completed');
    const loop = runtime.orchestration.createLoop({ runId: run.id, callerSessionId: lead.id, kind: 'review_loop', title: 't', maxRounds: 3, config: {} });
    runtime.close();

    const next = world.open();
    await next.start();
    assert.deepEqual([next.orchestration.getLoop(loop.id)?.state, next.orchestration.getLoop(loop.id)?.endedReason], ['interrupted', 'host_restart']);
    assert.deepEqual([next.orchestration.getDispatch(dispatch.id)?.state, next.orchestration.getDispatch(dispatch.id)?.lastError], ['abandoned', 'host_restart']);
    assert.deepEqual(next.orchestration.listTasks(run.id).map((entry) => [entry.title, entry.state, entry.result?.reason]), [
      ['build', 'failed', 'interrupted'],
      ['earlier', 'completed', undefined],
    ]);
    assert.equal(next.journal.getSession(builder.id)?.state, 'interrupted');
    // The coordinator is written to; it reads the mail when the user resumes it
    const [mail] = next.orchestration.inbox(lead.id);
    assert.deepEqual([mail.type, mail.payload?.reason, mail.deliveredAt], ['escalation', 'interrupted', null]);
    assert.equal(next.orchestration.getRun(run.id)?.state, 'active');
    // A second start finds nothing more to do
    next.close();
    const third = world.open();
    await third.start();
    assert.equal(third.orchestration.inbox(lead.id).length, 1);
  });
});
