import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import { callTool } from '../orchestration/tools';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';
import { claudeRateLimitEvent } from './claudeUsage';
import { limitIsCurrent, RESET_APPROACH_MS, UsageService } from './UsageService';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
async function waitFor(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('Usage, sign-in and what a job costs', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName: string, runnerKind: string): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind, cwd: world.dir }));
  const limits = () => runtime.usage.list().map((row) => [row.runnerKind, row.label, row.usedPercent, row.resetsAt, row.status]);

  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());

  test('a limit is as it stands now: one name for each, whichever way /usage worded it, and one whose reset has passed has reset (the owner, 2026-11-28)', async () => {
    runtime = await world.start();
    // (yesterday: "Current week (Fable)" at 100%, reset since; today: "Weekly · Fable" at 2%)
    world.time = 1_000_000;
    runtime.usage.note('claude', [{ label: 'Weekly Fable limit', usedPercent: 100, resetsAt: 1_500_000 }], { full: true });
    world.time = 2_000_000;
    runtime.usage.note('claude', [{ label: 'Weekly · Fable', usedPercent: 2, resetsAt: 9_000_000 }], { full: true });
    assert.deepEqual(limits(), [['claude', 'Weekly Fable limit', 2, 9_000_000, null]]);
    // (alone, a reading whose reset has passed is not still full)
    runtime.usage.note('codex', [{ label: 'Weekly limit', usedPercent: 100, resetsAt: 1_900_000, status: 'rejected' }], { full: true });
    assert.deepEqual(limits().find((row) => row[0] === 'codex'), ['codex', 'Weekly limit', 0, 1_900_000, null]);
  });

  test('a full reading replaces the tool\'s limits; a limit said by itself ends at its reset or at the next full reading that does not report it', async () => {
    runtime = await world.start();
    world.time = 1_000_000;
    runtime.usage.note('codex', [{ label: '5-hour limit', usedPercent: 30 }, { label: 'Weekly limit', usedPercent: 60 }], { full: true });
    // (a reading without a limit removes it)
    world.time = 2_000_000;
    runtime.usage.note('codex', [{ label: 'Weekly limit', usedPercent: 61 }], { full: true });
    assert.deepEqual(limits(), [['codex', 'Weekly limit', 61, null, null]]);
    // A refusal as a reply is cut off is kept until its reset passes, and then it is gone, not shown as reset
    runtime.usage.note('claude', [{ label: 'Weekly limit (incl. extra usage)', usedPercent: 100, resetsAt: 3_000_000, status: 'rejected' }], { full: false });
    assert.deepEqual(limits().filter((row) => row[0] === 'claude'), [['claude', 'Weekly limit (incl. extra usage)', 100, 3_000_000, 'rejected']]);
    world.time = 3_000_001;
    assert.deepEqual(limits().filter((row) => row[0] === 'claude'), []);
    // …or until a newer full reading of that tool does not report it, whichever comes first
    runtime.usage.note('claude', [{ label: 'Weekly limit (incl. extra usage)', usedPercent: 100, resetsAt: 9_000_000, status: 'rejected' }], { full: false });
    world.time = 3_100_000;
    runtime.usage.note('claude', [{ label: 'Weekly limit', usedPercent: 80 }, { label: 'Weekly Fable limit', usedPercent: 100, resetsAt: 9_000_000 }], { full: true });
    assert.deepEqual(limits().filter((row) => row[0] === 'claude'), [['claude', 'Weekly Fable limit', 100, 9_000_000, null], ['claude', 'Weekly limit', 80, null, null]]);
    // A limit said by itself after the reading changes only its own row; the reading's other limits stay
    world.time = 3_200_000;
    runtime.usage.note('claude', [{ label: 'Weekly limit', usedPercent: 81, status: 'allowed_warning' }], { full: false });
    assert.deepEqual(limits().filter((row) => row[0] === 'claude'), [['claude', 'Weekly Fable limit', 100, 9_000_000, null], ['claude', 'Weekly limit', 81, null, 'allowed_warning']]);
    assert.deepEqual(limitIsCurrent({ updatedAt: 5, readAt: null, resetsAt: 10 }, undefined, 10), false);
    assert.deepEqual(limitIsCurrent({ updatedAt: 5, readAt: 5, resetsAt: 10 }, 5, 10), true);
  });

  test('each runner\'s limits are kept current from its own source, without a model call and without being asked', async () => {
    const commands = (world.commands = new ScriptedCommands([{ code: 0, tail: 'Gemini Models\tWeekly Limit Remaining\t95%\t2026-11-20T22:47:13Z\nGemini Models\tFive Hour Limit Remaining\t40%\t2026-11-19T12:00:00Z\n' }]));
    world.codexUsage = [{ label: 'Weekly limit', usedPercent: 12, resetsAt: 1_795_000_000_000 }];
    runtime = await world.start();

    // Claude Code tells Relay its limits with each prompt
    const claude = await open('Lead', 'claude');
    runtime.sessions.send(claude.id, {
      source: 'user',
      text: script({ notify: { method: '_claude/sdkMessage', params: { message: { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.823, resetsAt: 1_795_000_000, status: 'allowed' } } } } }, { say: 'ok' }),
    });
    await runtime.sessions.settled(claude.id);
    await waitFor('Claude\'s limit', () => limits().length === 1);
    assert.deepEqual(limits(), [['claude', 'Weekly limit', 82.3, 1_795_000_000_000, 'allowed']]);

    // Codex and Antigravity are read after a reply of theirs, from their own records
    const codex = await open('Coder', 'codex');
    const agy = await open('Reviewer', 'antigravity');
    runtime.sessions.send(codex.id, { source: 'user', text: 'hello' });
    runtime.sessions.send(agy.id, { source: 'user', text: 'hello' });
    await waitFor('all limits', () => limits().length === 4);
    assert.deepEqual(limits(), [
      ['antigravity', 'Gemini · 5-hour limit', 60, Date.parse('2026-11-19T12:00:00Z'), null],
      ['antigravity', 'Gemini · Weekly limit', 5, Date.parse('2026-11-20T22:47:13Z'), null],
      ['claude', 'Weekly limit', 82.3, 1_795_000_000_000, 'allowed'],
      ['codex', 'Weekly limit', 12, 1_795_000_000_000, null],
    ]);
    assert.deepEqual(commands.calls.map((call) => call.command), ["'agy' -p /usage"]);
    // The Dashboard shows usage only for tools that are set up; this team's agents run on none of these three,
    // so figures kept from a tool that was removed are not shown
    const dashboard = await runtime.request('dashboard.get', {});
    assert.deepEqual(dashboard.ok && dashboard.value.usage, []);

    // Not read again within the minute, however many replies follow; read at once when the user asks
    world.codexUsage = [{ label: 'Weekly limit', usedPercent: 50 }];
    runtime.sessions.send(codex.id, { source: 'user', text: 'again' });
    await runtime.sessions.settled(codex.id);
    assert.equal(commands.calls.length, 1);
    assert.equal(runtime.usage.list().find((row) => row.runnerKind === 'codex')?.usedPercent, 12);
    const asked = await runtime.request('usage.refresh', { runnerKind: 'codex' });
    assert.equal(asked.ok && asked.value.limits.find((row) => row.runnerKind === 'codex')?.usedPercent, 50);
    // A minute later a reply reads it again by itself
    world.time += 61_000;
    world.codexUsage = [{ label: 'Weekly limit', usedPercent: 51 }];
    runtime.sessions.send(codex.id, { source: 'user', text: 'later' });
    await waitFor('the later reading', () => runtime.usage.list().find((row) => row.runnerKind === 'codex')?.usedPercent === 51);
  });

  test('after a reply usage is read only once replies have stopped and nothing works; the timer leaves a tool alone that has just said its own figures; a cut-off reads at once', async () => {
    world.usageQuietMs = 250;
    world.codexUsage = [{ label: 'Weekly limit', usedPercent: 12 }];
    runtime = await world.start();
    const codexNow = () => runtime.usage.list().find((row) => row.runnerKind === 'codex' && row.label === 'Weekly limit')?.usedPercent;
    const codex = await open('Coder', 'codex');
    const busy = await open('Lead', 'generic');
    // Another agent is still at work when Codex's reply ends: no reading yet, however long ago the reply ended
    runtime.sessions.send(busy.id, { source: 'user', text: script({ wait: 900 }, { say: 'done' }) });
    runtime.sessions.send(codex.id, { source: 'user', text: 'hello' });
    await runtime.sessions.settled(codex.id);
    assert.equal(codexNow(), undefined, 'not read the moment the reply ended');
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(runtime.working(), 1);
    assert.equal(codexNow(), undefined, 'not read while an agent works');
    // Quiet again: read by itself
    await runtime.sessions.settled(busy.id);
    await waitFor('the reading once it is quiet', () => codexNow() === 12);

    // The timer's reading: a tool that said its own figures in the last five minutes is not asked again…
    world.time += 61_000;
    world.codexUsage = [{ label: 'Weekly limit', usedPercent: 50 }];
    runtime.usage.notification('codex', '_claude/sdkMessage', { message: { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.4, status: 'allowed' } } });
    await runtime.usage.refresh('codex', { background: true });
    assert.equal(codexNow(), 12);
    // …a reply cut off by a limit still reads at once, whatever was said or read a moment ago (as `onUsageLimit` asks)…
    const forced = await runtime.request('usage.refresh', { runnerKind: 'codex' });
    assert.equal(forced.ok && forced.value.limits.find((row) => row.runnerKind === 'codex' && row.label === 'Weekly limit')?.usedPercent, 50);
    // …and once its full reading is fifteen minutes old, the timer reads it though it keeps saying its own
    world.codexUsage = [{ label: 'Weekly limit', usedPercent: 70 }];
    world.time += 14 * 60_000;
    runtime.usage.notification('codex', '_claude/sdkMessage', { message: { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.5, status: 'allowed' } } });
    await runtime.usage.refresh('codex', { background: true });
    assert.equal(codexNow(), 50);
    world.time += 61_000;
    await runtime.usage.refresh('codex', { background: true });
    assert.equal(codexNow(), 70);
  });

  test('Claude\'s limit events are read as percentages with their window and reset time', () => {
    const event = (info: Record<string, unknown>) => claudeRateLimitEvent({ message: { type: 'rate_limit_event', rate_limit_info: info } });
    assert.deepEqual(event({ rateLimitType: 'five_hour', utilization: 0.5, resetsAt: 1_795_000_000 }), { label: '5-hour limit', usedPercent: 50, resetsAt: 1_795_000_000_000, status: undefined });
    assert.deepEqual(event({ rateLimitType: 'seven_day_opus', status: 'rejected' }), { label: 'Weekly Opus limit', usedPercent: 100, resetsAt: undefined, status: 'rejected' });
    assert.equal(event({ rateLimitType: 'five_hour' }), undefined);
    // "Allowed" with no figure is not "0% used"
    assert.equal(event({ rateLimitType: 'seven_day', status: 'allowed' }), undefined);
    assert.equal(claudeRateLimitEvent({ message: { type: 'assistant' } }), undefined);
  });

  test('Claude\'s percentages are read by asking /usage in a chat of Relay\'s own, which no list shows', async () => {
    world.agents = { Lead: { onMail: [] } };
    runtime = await world.start();
    // (the fake answers any plain prompt with "echo: <prompt>"; here its answer stands in for Claude's /usage text)
    const reading = await runtime.request('usage.refresh', { runnerKind: 'generic' });
    assert.equal(reading.ok, true);
    const answer = await runtime.usage['deps'].askRunner?.('generic', 'Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)', world.dir);
    assert.equal(answer, 'echo: Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)');
    // The chat it used is closed, has no preamble or tools, and appears nowhere
    assert.deepEqual(runtime.journal.listSessions(), []);
    const dashboard = await runtime.request('dashboard.get', {});
    assert.deepEqual(dashboard.ok && [...dashboard.value.now, ...dashboard.value.yourTurn, ...dashboard.value.recent], []);
    assert.equal(world.events('session.closed').length, 1);
  });

  test('how full the model\'s context is, as the runner reports it, is kept with the chat', async () => {
    runtime = await world.start();
    const session = await open('Coder', 'generic');
    runtime.sessions.send(session.id, { source: 'user', text: script({ context: { used: 41_000, size: 200_000 } }, { say: 'ok' }) });
    await runtime.sessions.settled(session.id);
    assert.deepEqual(runtime.journal.getSession(session.id)?.runner?.context, { used: 41_000, size: 200_000 });
  });

  test('a runner that needs signing in shows a card with its ways to sign in; signing in starts the chat', async () => {
    world.fakeArgs = ['--needs-auth'];
    runtime = await world.start();
    const refused = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    assert.equal(refused.ok, false);
    const [session] = runtime.journal.listSessions();
    assert.equal(session.state, 'failed');
    assert.deepEqual(
      runtime.journal.listItems(session.id).map((item) => [item.payload.noticeKind, item.payload.methods]),
      [['sign_in_needed', [{ id: 'login', name: 'Log in with your account', description: 'Opens the sign-in page' }]]],
    );
    const signedIn = await runtime.request('session.signIn', { sessionId: session.id, methodId: 'login' });
    assert.equal(signedIn.ok && signedIn.value.state, 'idle');
    runtime.sessions.send(session.id, { source: 'user', text: 'hello' });
    await runtime.sessions.settled(session.id);
    assert.equal(runtime.journal.listItems(session.id).at(-1)?.payload.text, 'echo: hello');
  });

  test('what a job cost is read from the store: replies, time, and the text Relay sent, split into its parts', async () => {
    world.ticking = true;
    world.preamble = 'RULES';
    world.packs = [{ name: 'chat', summary: 'About the chat', text: 'PACK-TEXT-0123456789', hash: 'h1' }];
    world.agents.Coder.onDispatch = [
      { relay: { tool: 'knowledge_get', args: { pack: 'chat' } } },
      { relay: { tool: 'knowledge_get', args: { pack: 'chat' } } },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done' } } },
    ];
    runtime = await world.start();
    const lead = await open('Lead', 'generic');
    // A reply from before the job began is not part of the job
    runtime.sessions.send(lead.id, { source: 'user', text: 'before the job' });
    await runtime.sessions.settled(lead.id);
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'measure me' })) as { runId: string };
    const { taskId } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'do it', spec: 'the task' })) as { taskId: string };
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);

    const answer = await runtime.request('run.measures', { runId });
    assert.equal(answer.ok, true);
    const measures = (answer as { ok: true; value: import('../../shared/contracts/board').Measures }).value;
    const turns = (sessionId: string) => runtime.journal.listTurns(sessionId);
    const worker = runtime.journal.getSession(runtime.orchestration.listRunDispatches(runId)[0].sessionId as string) as Session;
    const index = '<knowledge-index>\nThis project keeps knowledge packs. Read one in full with the knowledge_get tool when your task touches it.\n- chat: About the chat\n</knowledge-index>';
    const preamble = `RULES\n\n${index}`.length;
    // The lead's reply to the worker's report, and the worker's one reply
    assert.deepEqual(measures.agents.map((agent) => [agent.agent, agent.replies]).sort(), [['Coder', 1], ['Lead', 1]]);
    const mail = runtime.orchestration.inbox(lead.id).concat(runtime.orchestration.inbox(worker.id));
    assert.deepEqual(measures.sent, {
      total: measures.agents.reduce((sum, agent) => sum + agent.sentChars, 0),
      // The worker's chat was new, so its first reply carried the preamble; the lead's had it before the job
      preamble,
      mail: mail.reduce((sum, message) => sum + message.body.length, 0),
      knowledge: 'PACK-TEXT-0123456789'.length,
      knowledgeSaved: 'PACK-TEXT-0123456789'.length,
    });
    assert.equal(measures.agents.find((agent) => agent.agent === 'Coder')?.sentChars, turns(worker.id)[0] && preamble + (runtime.journal.listItems(worker.id)[0].payload.text as string).length + '[Message from Lead]\n'.length);
    assert.deepEqual([measures.attempts, measures.tries, measures.checkMs], [1, 0, 0]);
    assert.ok(measures.wallMs > 0 && measures.replyMs > 0);
    assert.equal((await callTool(runtime.tools, lead.id, 'knowledge_get', { pack: 'nope' })).isError, true);
    assert.deepEqual(await runtime.request('run.measures', { runId: 'nope' }), { ok: false, error: { code: 'not_found', issues: [] } });
  });

  test('note(runnerKind, [], { full: true }) prunes existing rows and persisted resetsAt auto-resumes across restart', async () => {
    runtime = await world.start();
    const resetsAt = world.time + 60_000;
    runtime.usage.note('generic', [{ label: '5-hour', usedPercent: 100, resetsAt }], { full: true });
    assert.equal(runtime.usage.list().length, 1);
    // Empty full reading prunes existing rows for that runner
    runtime.usage.note('generic', [], { full: true });
    assert.deepEqual(runtime.usage.list(), []);

    // Re-seed reached limit, hit usage limit on a chat, restart past resetsAt after usage_limits cleared
    runtime.usage.note('generic', [{ label: '5-hour', usedPercent: 100, resetsAt }], { full: true });
    const session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    value(runtime.sessions.send(session.id, { source: 'user', text: JSON.stringify({ steps: [{ say: "You've hit your limit" }] }) }));
    await runtime.sessions.settled(session.id);
    const limited = runtime.journal.getSession(session.id)?.runner?.limited as { turnId: string; resetsAt?: number } | undefined;
    assert.equal(limited?.resetsAt, resetsAt, 'resetsAt persisted on session.runner.limited');

    // Simulate restart after resetsAt has passed and usage_limits has been cleared
    await runtime.shutdown();
    world.time = resetsAt + 5_000;
    runtime = await world.start();
    runtime.usage.note('generic', [], { full: true });
    assert.equal(runtime.limitStops().length, 1);
    await runtime.carryOnWhenLimitsReset();
    await runtime.sessions.settled(session.id);
    assert.equal(runtime.limitStops().length, 0, 'auto-resumed across restart using persisted resetsAt');
  });

  test('automatic probes back off when a tool is exhausted with a future resetsAt, resume near reset, and yield to manual refresh', async () => {
    world.agents = { Lead: { onMail: [] } };
    const exhaustedAgy = 'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-04T16:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t0%\t2026-12-04T18:00:00Z\n';
    const commands = (world.commands = new ScriptedCommands([
      { code: 0, tail: exhaustedAgy },
      { code: 0, tail: exhaustedAgy },
      { code: 0, tail: 'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-04T21:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t2026-12-04T21:00:00Z\n' },
    ]));
    runtime = await world.start();

    let claudeProbes = 0;
    let claudeReply = 'Current week (all models): 100% used · resets Nov 20 at 4:59pm (UTC)';
    const claudeUsage = new UsageService({
      core: runtime.usage['deps'].core,
      commands,
      log: { info: () => undefined, warn: () => undefined },
      askRunner: async () => {
        claudeProbes += 1;
        return claudeReply;
      },
    });

    // Seed Claude at 100% with a reset 2 hours in the future
    world.time = 10_000_000;
    const resetsAt = world.time + 2 * 3_600_000;
    claudeUsage.note('claude', [{ label: 'Weekly limit', usedPercent: 100, resetsAt }], { full: true });

    // Background and post-turn automatic probes skip while reset is far away
    world.time += 5 * 60_000;
    await claudeUsage.refresh('claude', { background: true });
    await claudeUsage.refresh('claude');
    assert.equal(claudeProbes, 0);

    // Manual refresh (force: true) runs immediately even while backed off
    claudeReply = 'Current week (all models): 80% used · resets Nov 20 at 4:59pm (UTC)';
    await claudeUsage.refresh('claude', { force: true });
    assert.equal(claudeProbes, 1);

    // Seed rejected limit without 100% utilization: still backs off until resetsAt approaches
    claudeUsage.note('claude', [{ label: '5-hour limit', usedPercent: 95, status: 'rejected', resetsAt }], { full: false });
    world.time += 30 * 60_000;
    await claudeUsage.refresh('claude', { background: true });
    assert.equal(claudeProbes, 1);

    // Once resetsAt approaches (within RESET_APPROACH_MS), automatic probes resume
    world.time = resetsAt - RESET_APPROACH_MS;
    claudeReply = 'Current week (all models): 0% used · resets Nov 20 at 4:59pm (UTC)';
    await claudeUsage.refresh('claude', { background: true });
    assert.equal(claudeProbes, 2);

    // A model-only limit at 100% while the tool-wide limit has room does NOT suppress probes
    world.time += 20 * 60_000;
    claudeUsage.note('claude', [
      { label: 'Weekly limit', usedPercent: 81, resetsAt: world.time + 4 * 86_400_000 },
      { label: 'Weekly Fable limit', usedPercent: 100, resetsAt: world.time + 4 * 86_400_000 },
    ], { full: true });
    await claudeUsage.refresh('claude', { background: true });
    assert.equal(claudeProbes, 3);

    // Provider-grouped tools (Antigravity) back off when every group is exhausted until the earliest reset approaches, and manual usage.refresh bypasses
    world.time = Date.parse('2026-12-04T14:00:00Z');
    await runtime.request('usage.refresh', { runnerKind: 'antigravity' });
    assert.equal(commands.calls.length, 1);
    world.time = Date.parse('2026-12-04T15:00:00Z');
    await runtime.usage.refresh('antigravity', { background: true });
    assert.equal(commands.calls.length, 1, 'Antigravity backed off while both groups are exhausted');
    // Manual usage.refresh runs immediately even while backed off
    const manual = await runtime.request('usage.refresh', { runnerKind: 'antigravity' });
    assert.equal(manual.ok, true);
    assert.equal(commands.calls.length, 2, 'manual usage.refresh bypasses backoff');
    // Still exhausted: subsequent background probe stays backed off until earliest reset approaches
    world.time = Date.parse('2026-12-04T15:10:00Z');
    await runtime.usage.refresh('antigravity', { background: true });
    assert.equal(commands.calls.length, 2);
    // Earliest group reset is 16:00:00Z; within RESET_APPROACH_MS background probing resumes
    world.time = Date.parse('2026-12-04T15:58:00Z');
    await runtime.usage.refresh('antigravity', { background: true });
    assert.equal(commands.calls.length, 3, 'Antigravity resumes probing as earliest group reset approaches');
  });
});
