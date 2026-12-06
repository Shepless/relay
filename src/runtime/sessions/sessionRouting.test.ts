import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Dashboard } from '../../shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { needKindOf, needsOf } from '../../shared/needs';
import type { Runtime, SharedReading } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { resolveStartRoute } from './sessionAccess';
import { script } from './sessionsFixture';
import type { SessionRoute } from './sessionTypes';


suite('Sessions on the fake runner', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Coder'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const send = (session: Session, text: string, source: Turn['source'] = 'user', from?: string) => value(runtime.sessions.send(session.id, { source, text, from }));
  const items = (session: Session): Item[] => runtime.journal.listItems(session.id);

  setup(() => {
    world = new TestWorld();
    world.realAgentProcesses = true;
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('Relay asks an AI tool what it offers without a chat anyone sees: one reading per tool is kept, and a failed one leaves the last good one', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    const probe = async () => value(await runtime.request('runners.probe', { name: 'Coder', runnerKind: 'generic', cwd: world.dir }) as Outcome<{ read: boolean }>);
    assert.deepEqual(await probe(), { read: true });
    assert.deepEqual(await probe(), { read: true });
    const offered = runtime.offered();
    assert.deepEqual(offered.map((entry) => [entry.name, (entry.options as { category: string; values: { id: string }[] }[]).find((option) => option.category === 'model')?.values.map((choice) => choice.id)]), [['Coder', ['fake-smart', 'fake-fast']]]);
    // Nothing a user can see: no chat in any list, nothing left running, no message sent
    assert.deepEqual(runtime.journal.listSessions(), []);
    const [kept] = runtime.journal.listInternalSessions();
    assert.deepEqual([kept.state, runtime.sessions.isLive(kept.id), runtime.journal.listTurns(kept.id).length], ['stopped', false, 0]);
    // Another start command can be tried for the tool without changing how its chats start
    world.fakeArgs = ['--fail-start'];
    const good = [path.join(__dirname, '..', 'testing', 'fakeAcpAgent.js'), '--options'];
    assert.deepEqual(value(await runtime.request('runners.probe', { name: 'Coder', runnerKind: 'generic', cwd: world.dir, launch: { command: process.execPath, args: good } }) as Outcome<{ read: boolean }>), { read: true });
    const tried = runtime.journal.listInternalSessions();
    assert.equal(tried.length, 1);
    assert.equal((await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir })).ok, false);
    const keptAfterTrial = tried[0];
    // A tool that cannot be started now keeps what it said before, and the failed try leaves nothing behind
    world.fakeArgs = ['--fail-start'];
    assert.deepEqual(await probe(), { read: false });
    assert.deepEqual(runtime.offered().map((entry) => entry.name), ['Coder']);
    assert.deepEqual(runtime.journal.listInternalSessions().map((session) => session.id), [keptAfterTrial.id]);
  });

  test('what an AI tool offers, its usage and who is signed in are read in one project and shared; a reading given from elsewhere is not shared again', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    const shared: SharedReading[] = [];
    runtime.shareReading = (reading) => void shared.push(reading);
    const models = () => runtime.offered().map((entry) => [entry.name, (entry.options as { category: string; values: { id: string }[] }[]).find((option) => option.category === 'model')?.values.map((choice) => choice.id)]);
    assert.equal(runtime.offeredAt(), -Infinity, 'nothing read yet');
    assert.deepEqual(value(await runtime.request('runners.probe', { name: 'Coder', runnerKind: 'generic', cwd: world.dir }) as Outcome<{ read: boolean }>), { read: true });
    const readHere = runtime.offeredAt();
    assert.ok(Number.isFinite(readHere), 'when it was read here');
    assert.deepEqual(shared.map((reading) => [reading.kind, reading.kind === 'offered' ? reading.name : '']), [['offered', 'Coder']]);
    // A newer reading from another project is what this one shows; an older one does not replace its own
    runtime.takeReading({ kind: 'offered', name: 'Coder', options: [{ category: 'model', values: [{ id: 'read-elsewhere' }] }], at: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(models(), [['Coder', ['read-elsewhere']]]);
    // (how old the newest reading is: one fact for the app, whichever project read it, src/app/engine/readings.ts)
    assert.equal(runtime.offeredAt(), Number.MAX_SAFE_INTEGER);
    runtime.takeReading({ kind: 'offered', name: 'Coder', options: [{ category: 'model', values: [{ id: 'old' }] }], at: -1 });
    assert.deepEqual(models(), [['Coder', ['fake-smart', 'fake-fast']]]);
    assert.equal(runtime.offeredAt(), readHere, 'an older reading from elsewhere: this one\'s own is the newest');
    // Usage read here is shared; usage given from elsewhere is kept, and not sent back
    shared.length = 0;
    runtime.usage.note('claude', [{ label: 'Weekly limit', usedPercent: 50 }], { full: true });
    runtime.takeReading({ kind: 'usage', runnerKind: 'antigravity', limits: [{ label: 'Gemini · Weekly limit', usedPercent: 10 }], full: true });
    assert.deepEqual(shared.map((reading) => [reading.kind, reading.kind === 'usage' ? reading.runnerKind : '']), [['usage', 'claude']]);
    assert.deepEqual(runtime.usage.list().map((row) => [row.runnerKind, row.usedPercent]), [['antigravity', 10], ['claude', 50]]);
    runtime.takeReading({ kind: 'account', runnerKind: 'claude', account: { label: 'Claude Max', email: null, plan: 'max' } });
    assert.equal(runtime.accounts().claude?.plan, 'max');
    assert.equal(shared.length, 1);
  });

  test('a plain chat with an AI tool starts on the model and effort the user picked, when the tool offers them', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    const current = (session: Session) => Object.fromEntries(((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).map((option) => [option.category, option.current]));
    const picked = value(await runtime.request('session.open', { agentName: 'Coder', cwd: world.dir, model: 'Fast', effort: 'high' }) as Outcome<Session>);
    assert.deepEqual([current(picked).model, current(picked).effort], ['fake-fast', 'high']);
    // Something the tool does not offer is left at the tool's own choice
    const other = value(await runtime.request('session.open', { agentName: 'Coder', cwd: world.dir, model: 'nope' }) as Outcome<Session>);
    assert.deepEqual([current(other).model, current(other).effort], ['fake-smart', 'medium']);
  });

  test('a usage limit that has stopped work is one thing for the owner, for each AI tool: who stopped and when it starts again; never also a chat "with a problem"; Relay carries on when it starts again, and the owner can at once', async () => {
    // Two agents with nothing else to run on are cut off part-way; a third answers as usual
    const lead = await open('Lead');
    const coder = await open('Coder');
    const critic = await open('Critic');
    send(lead, script({ say: 'Rate limit exceeded.' }));
    send(coder, script({ say: 'You have reached your usage limit.' }));
    send(critic, script({ say: 'All done.' }));
    await Promise.all([lead, coder, critic].map((session) => runtime.sessions.settled(session.id)));
    // (as the AI tool says its limit: reached, and when it starts again)
    const resetsAt = world.time + 30 * 60_000;
    runtime.usage.note('generic', [{ label: 'Five-hour limit', usedPercent: 100, resetsAt }, { label: 'Weekly limit', usedPercent: 40, resetsAt: world.time + 5 * 24 * 60 * 60_000 }], { full: true });
    const board = async () => value((await runtime.request('dashboard.get', {})) as Outcome<Dashboard>);
    const stopped = await board();
    assert.deepEqual(stopped.limits, [{ runnerKind: 'generic', tool: 'generic', agents: ['Lead', 'Coder'], sessions: [lead.id, coder.id], resetsAt }]);
    // One need, of its own kind: not a card per chat, and neither chat is also listed as cut off or having a problem
    assert.deepEqual(needsOf(undefined, stopped).map((need) => [need.key, need.about, need.why, needKindOf(need)]), [['limit:generic', 'limit', 'limit', 'limit']]);
    assert.deepEqual(stopped.needsYou, []);
    // Nothing is carried on while the limit is still reached
    await runtime.carryOnWhenLimitsReset();
    assert.deepEqual(runtime.journal.listTurns(lead.id).map((turn) => turn.source), ['user']);
    // The owner writes to one of them: that chat is no longer waiting on the limit
    send(coder, script({ say: 'Carrying on.' }));
    await runtime.sessions.settled(coder.id);
    assert.deepEqual((await board()).limits?.map((limit) => [limit.agents, limit.sessions]), [[['Lead'], [lead.id]]]);
    // The limit starts again: Relay carries the other on by itself, in the same chat, told what happened
    world.time = resetsAt + 1000;
    await runtime.carryOnWhenLimitsReset();
    await runtime.sessions.settled(lead.id);
    const turns = runtime.journal.listTurns(lead.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['system', 'ended']]);
    assert.equal(runtime.journal.listTurnItems(turns[1].id).find((item) => item.kind === 'user_message')?.payload.text, 'Your last reply was cut short because the AI tool had no allowance left. It has allowance again now. Carry on from where you stopped; do not start again.');
    assert.deepEqual((await board()).limits, []);
    assert.deepEqual(needsOf(undefined, await board()), []);
    // Cut off again, on a tool that does not say when it starts again: no time is given, and the owner carries on from the card
    send(lead, script({ say: 'Usage limit reached.' }));
    await runtime.sessions.settled(lead.id);
    assert.deepEqual((await board()).limits?.map((limit) => [limit.agents, limit.resetsAt]), [[['Lead'], null]]);
    await runtime.carryOnWhenLimitsReset();
    assert.equal(runtime.journal.listTurns(lead.id).length, 3, 'not carried on by itself: nothing says its usage is back');
    assert.deepEqual(value((await runtime.request('usage.carryOn', { runnerKind: 'generic' })) as Outcome<{ carriedOn: number }>), { carriedOn: 1 });
    await runtime.sessions.settled(lead.id);
    assert.equal(runtime.journal.listTurns(lead.id).length, 4);
    assert.deepEqual((await board()).limits, []);
  });

  test('a reply cut off by a usage limit carries on by itself on the agent\'s next option, in its fallback list\'s order: another model of the same tool in the same conversation; said in one line', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.nextRouteFor = (session) => (session.agentName === 'Coder' ? { runner: 'Tool', runnerKind: 'generic', model: 'Fast', sameTool: true, why: 'w', tag: 't' } : session.agentName === 'Lead' ? undefined : { runner: 'Tool', runnerKind: 'generic', model: 'Fast', sameTool: true, room: false, why: 'w', tag: 't' });
    const coder = await open('Coder');
    const model = (session: Session) => ((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'model')?.current;
    assert.equal(model(coder), 'fake-smart');
    send(coder, script({ say: 'You have reached your usage limit.', model: 'fake-smart' }, { say: 'Done on the fast one.', notModel: 'fake-smart' }));
    await runtime.sessions.settled(coder.id);
    // The chat moved to the next model, kept its conversation, was told to carry on, and did
    assert.equal(model(coder), 'fake-fast');
    const turns = runtime.journal.listTurns(coder.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['system', 'ended']]);
    assert.match(String(runtime.journal.listTurnItems(turns[1].id).find((item) => item.kind === 'user_message')?.payload.text), /^Your last reply was cut off because the AI tool ran out of usage on the model you were on\. You are now on another model\. Carry on from where you stopped; do not start again\. What you were asked:/);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text, 'Done on the fast one.');
    assert.deepEqual(items(coder).filter((item) => item.kind === 'notice').map((item) => [item.payload.noticeKind, item.payload.text, item.payload.moved]), [['usage_limit', 'Smart ran out · Coder carries on on Fast in this chat.', true]]);
    assert.equal(world.events('turn.retried_after_limit').length, 1);
    // Further replies stay there; its record says where it runs now
    assert.equal((runtime.journal.getSession(coder.id)?.runner?.route as { model?: string } | undefined)?.model, 'Fast');
    // Nothing has room: the one line says so, with when it starts again and where to pick another; the chat is marked for Needs you
    const critic = await open('Critic');
    send(critic, script({ say: "You've hit your Fable limit · resets Dec 4 at 5pm (Europe/London)." }));
    await runtime.sessions.settled(critic.id);
    assert.deepEqual([runtime.journal.listTurns(critic.id).length, model(critic)], [1, 'fake-smart']);
    assert.deepEqual(items(critic).filter((item) => item.kind === 'notice').map((item) => item.payload.text), ['Every option for Critic is out of usage until Dec 4 at 5pm. Pick another model below, or add one to its tier in the model tiers (Global Settings).']);
    assert.equal((runtime.journal.getSession(critic.id)?.runner?.limited as { turnId?: string } | undefined)?.turnId, runtime.journal.listTurns(critic.id)[0].id);
    // No other option at all
    const lead = await open('Lead');
    send(lead, script({ say: 'Rate limit exceeded.' }));
    await runtime.sessions.settled(lead.id);
    assert.match(String(items(lead).find((item) => item.payload.noticeKind === 'usage_limit')?.payload.text), /^Smart is out of usage, and Lead has nothing else set to run on\. Pick another model below, or add one to its tier in the model tiers \(Global Settings\)\.$/);
    // An ordinary reply changes nothing
    const other = await open('Docs');
    send(other, script({ say: 'All done.' }));
    await runtime.sessions.settled(other.id);
    assert.deepEqual(items(other).filter((item) => item.kind === 'notice'), []);
  });

  test('the fallback list is the order: cut off with [another tool, a model of the same tool], the same chat carries on on the other tool, from a note Relay writes from its records, and the cut-off message is answered', async () => {
    world.fakeArgs = ['--options'];
    // Lead's list: Antigravity · gemini-4-neon first, then Claude Code · opus (both the scripted runner here)
    const order = [
      { runner: 'Antigravity', runnerKind: 'antigravity', model: 'fake-fast' },
      { runner: 'Claude Code', runnerKind: 'generic', model: 'opus' },
    ];
    const asked: { tried: number }[] = [];
    world.nextRouteFor = (_session, tried = []) => {
      asked.push({ tried: tried.length });
      const next = order.find((route) => !tried.some((done) => done.runner === route.runner && done.model === route.model));
      return next && { ...next, sameTool: next.runnerKind === 'generic', room: true, from: { runner: 'Claude Code', model: 'fable' }, why: 'w', tag: 't' };
    };
    const lead = await open('Lead');
    await new Promise<void>((resolve) => {
      send(lead, script({ say: 'We ship v1 on port 8080.' }));
      void runtime.sessions.settled(lead.id).then(resolve);
    });
    const old = runtime.journal.getSession(lead.id)?.runnerSessionId;
    send(lead, script({ fail: "You've hit your Fable limit · resets Dec 4 at 5pm (Europe/London).", model: 'fake-smart' }, { echoPrompt: true, notModel: 'fake-smart' }));
    await runtime.sessions.settled(lead.id);
    const now = runtime.journal.getSession(lead.id) as Session;
    // The same chat, on the other tool, in a new session of it
    assert.equal(now.id, lead.id);
    assert.equal(now.runnerKind, 'antigravity');
    assert.notEqual(now.runnerSessionId, old);
    assert.deepEqual([(now.runner?.route as { runner: string }).runner, (now.runner?.route as { model: string }).model], ['Antigravity', 'fake-fast']);
    // One line: what ran out, and where it carries on; the AI tool's own error is not said again
    const lines = items(lead).filter((item) => item.kind === 'notice' && !item.hidden);
    assert.deepEqual(lines.filter((item) => item.payload.noticeKind === 'usage_limit').map((item) => [item.payload.text, item.payload.moved]), [['Smart ran out · Lead carries on on Antigravity · fake-fast.', true]]);
    // Primed from Relay's records: the note holds the conversation, and was not written by the model that ran out
    const handover = now.runner?.handover as { note: string; from: string; by: string };
    assert.deepEqual([handover.from, handover.by], ['records', 'relay']);
    assert.ok(handover.note.includes('Lead: We ship v1 on port 8080.'));
    assert.ok(!items(lead).some((item) => item.payload.handover === true), 'the model that ran out was never asked for a note');
    // The cut-off message is sent again, and answered there: its first prompt carries the note, then the message
    const turns = runtime.journal.listTurns(lead.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['user', 'failed'], ['system', 'ended']]);
    const answer = String(items(lead).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text);
    assert.match(answer, /<hand-over-note>\nRelay wrote this note from its records of the chat/);
    assert.match(answer, /The last message in this chat was cut off before it was answered/);
    assert.ok(answer.indexOf('</fresh-start>') < answer.indexOf('The last message in this chat'));
    assert.equal(world.events('turn.moved_after_limit').length, 1);
    // Further replies stay on that option
    send(lead, script({ say: 'still here' }));
    await runtime.sessions.settled(lead.id);
    assert.equal(runtime.journal.getSession(lead.id)?.runnerKind, 'antigravity');
  });

  test('the picker shows the chat\'s live model; a pick applies at once, unblocks a chat a limit stopped, and is kept when its agent starts again', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Coder: { model: 'fake-smart' } };
    const coder = await open('Coder');
    const model = () => ((runtime.journal.getSession(coder.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'model')?.current;
    send(coder, script({ say: 'Usage limit reached.' }));
    await runtime.sessions.settled(coder.id);
    assert.ok(runtime.journal.getSession(coder.id)?.runner?.limited, 'stopped by the limit, with nothing else set');
    // The owner picks another model: applied to the running chat, the limit no longer holds it, and its next message runs there
    value(await runtime.sessions.setOption(coder.id, 'model', 'fake-fast'));
    assert.equal(model(), 'fake-fast');
    assert.equal(runtime.journal.getSession(coder.id)?.runner?.limited, undefined);
    assert.deepEqual(runtime.journal.getSession(coder.id)?.runner?.chosen, { model: 'fake-fast' });
    send(coder, script({ say: 'on fast', model: 'fake-fast' }));
    await runtime.sessions.settled(coder.id);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text, 'on fast');
    // Closed and started again: on the owner's pick, not the agent file's model
    value(await runtime.sessions.close(coder.id));
    value(await runtime.sessions.resume(coder.id));
    assert.equal(model(), 'fake-fast');
    // A chat that is not running keeps a pick for its next start
    value(await runtime.sessions.close(coder.id));
    value(await runtime.sessions.setOption(coder.id, 'model', 'fake-smart'));
    assert.equal(model(), 'fake-smart');
    value(await runtime.sessions.resume(coder.id));
    assert.equal(model(), 'fake-smart');
    // Moved to another AI tool in the picker: the same chat carries on there, from Relay's notes, said in one line
    const moved = await runtime.request('session.move', { sessionId: coder.id, runner: 'Antigravity', model: 'fake-fast' });
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.issues.join(' '));
    assert.equal((runtime.journal.getSession(coder.id)?.runner?.handover as { from: string }).from, 'records');
    assert.equal(items(coder).filter((item) => item.payload.noticeKind === 'fresh_start').at(-1)?.payload.text, "Coder carries on on Antigravity · fake-fast, from Relay's notes of this chat.");
    assert.equal(model(), 'fake-fast');
  });
});

suite('Where a chat runs, worked out each time it starts', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  /** The first usable option of the agents' tier, as `routeFor` gives it: what each test changes. */
  let tier: SessionRoute | undefined;
  const on = (runner: string, runnerKind: string, model: string): SessionRoute => ({ runner, runnerKind, model, why: `${runner} · ${model} is first in the tier.`, tag: 'tier' });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const now = (session: Session) => runtime.journal.getSession(session.id) as Session;
  const route = (session: Session) => now(session).runner?.route as SessionRoute | undefined;
  const model = (session: Session) => ((now(session).runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'model')?.current;
  const said = (session: Session) => runtime.journal.listItems(session.id).filter((item) => item.payload.noticeKind === 'route').map((item) => item.payload.text);
  const open = async (agentName: string) => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const startAgain = async (session: Session) => {
    value(await runtime.sessions.close(session.id));
    value(await runtime.sessions.resume(session.id));
  };

  /**
   * A read-only chat's fallback list, as `nextRouteFor` gives it: Antigravity first (out of usage, and it cannot be kept
   * read-only here), then Claude Code. Options the chat cannot use are skipped with `canUse`, as the product's are;
   * returned is, for each time it was asked, whether `canUse` came with the question.
   */
  const readOnlyFallbacks = (): boolean[] => {
    const asked: boolean[] = [];
    const order = [{ ...on('Antigravity', 'antigravity', 'fake-fast'), room: false }, { ...on('Claude Code', 'generic', 'fake-fast'), room: true }];
    world.nextRouteFor = (_session, tried = [], canUse) => {
      asked.push(!!canUse);
      const next = order.find((option) => (!canUse || canUse(option.runner, option.runnerKind)) && !tried.some((done) => done.runner === option.runner && done.model === option.model));
      return next && { ...next, sameTool: false };
    };
    return asked;
  };

  setup(() => {
    world = new TestWorld();
    world.fakeArgs = ['--options', '--all-options'];
    world.agents = { Lead: { onMail: [{ say: 'NOTE THE AGENT WROTE' }] }, Coder: {} };
    world.routeFor = () => tier;
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('a new chat, and a legacy one with no route and its picker on "default", start on the tier\'s first usable option and say so once', async () => {
    tier = on('Other Tool', 'generic', 'fake-fast');
    const coder = await open('Coder');
    assert.deepEqual([route(coder)?.runner, model(coder), said(coder)], ['Other Tool', 'fake-fast', [tier.why]]);
    // (Lead's chat as it was kept before: no route, no need, and "default" picked)
    tier = undefined;
    const lead = await open('Lead');
    const { routeNeed: _need, ...legacy } = now(lead).runner ?? {};
    runtime.journal.setRunnerInfo(lead.id, { runner: { ...legacy, chosen: { model: 'default' } } });
    tier = on('Other Tool', 'generic', 'fake-fast');
    await startAgain(lead);
    assert.deepEqual([route(lead)?.runner, model(lead), said(lead), now(lead).runner?.chosen], ['Other Tool', 'fake-fast', [tier.why], undefined]);
  });

  test('a chat follows its tier at its next start, and back from a fallback Relay made: same tool, same conversation; another tool, Relay\'s notes; a fresh start keeps the agent\'s own note', async () => {
    tier = on('Tool', 'generic', 'fake-smart');
    const lead = await open('Lead');
    value(runtime.sessions.send(lead.id, { source: 'user', text: script({ say: 'We ship v1 on port 8080.' }) }));
    await runtime.sessions.settled(lead.id);
    const first = now(lead).runnerSessionId;
    // Unchanged: the same conversation, nothing said
    await startAgain(lead);
    assert.deepEqual([now(lead).runnerSessionId, said(lead).length], [first, 1]);
    // The tier's first option is another model of the same tool: moved, in the same conversation
    tier = on('Tool', 'generic', 'fake-fast');
    await startAgain(lead);
    assert.deepEqual([now(lead).runnerSessionId, model(lead), said(lead).length], [first, 'fake-fast', 2]);
    // Another tool: a new conversation there, from Relay's notes of this one
    tier = on('Antigravity', 'antigravity', 'fake-fast');
    await startAgain(lead);
    const handover = now(lead).runner?.handover as { from: string; note: string };
    assert.deepEqual([now(lead).runnerKind, handover.from, said(lead).length], ['antigravity', 'records', 3]);
    assert.notEqual(now(lead).runnerSessionId, first);
    assert.ok(handover.note.includes('We ship v1 on port 8080.'));
    // Cut off by a usage limit: the chat starts on the fallback Relay moved it to, not straight back on the tier's first option
    world.nextRouteFor = () => ({ ...on('Claude Code', 'generic', 'fake-fast'), sameTool: false, room: true });
    value(runtime.sessions.send(lead.id, { source: 'user', text: script({ fail: 'Usage limit reached.' }, { say: 'on the fallback' }) }));
    await runtime.sessions.settled(lead.id);
    assert.deepEqual([now(lead).runnerKind, route(lead)?.runner, now(lead).runner?.routeBy], ['generic', 'Claude Code', undefined]);
    // That fallback is not kept: the next start goes back to the tier
    await startAgain(lead);
    assert.deepEqual([now(lead).runnerKind, route(lead)?.runner], ['antigravity', 'Antigravity']);
    // A fresh start onto another tool keeps the note the agent wrote
    tier = on('Tool', 'generic', 'fake-smart');
    value(await runtime.sessions.startFresh(lead.id));
    assert.deepEqual([now(lead).runnerKind, route(lead)?.runner, (now(lead).runner?.handover as { from: string }).from], ['generic', 'Tool', 'agent']);
  });

  test('a model the owner picked, or a tool they moved the chat to, is kept across starts and fresh starts; picking "default" hands it back to the tier', async () => {
    tier = on('Tool', 'generic', 'fake-smart');
    const coder = await open('Coder');
    value(await runtime.sessions.setOption(coder.id, 'model', 'fake-fast'));
    tier = on('Other Tool', 'generic', 'fake-smart');
    await startAgain(coder);
    assert.deepEqual([route(coder)?.runner, model(coder), said(coder).length], ['Tool', 'fake-fast', 1]);
    // ...and across a fresh start
    value(await runtime.sessions.startFresh(coder.id));
    assert.deepEqual([route(coder)?.runner, model(coder)], ['Tool', 'fake-fast']);
    // Moved by the owner to another tool: stays there too, across a start and a fresh start
    value(await runtime.request('session.move', { sessionId: coder.id, runner: 'Antigravity', model: 'fake-fast' }) as Outcome<Session>);
    await startAgain(coder);
    assert.deepEqual([now(coder).runnerKind, now(coder).runner?.routeBy], ['antigravity', 'owner']);
    value(await runtime.sessions.startFresh(coder.id));
    assert.deepEqual([now(coder).runnerKind, route(coder)?.runner, now(coder).runner?.routeBy], ['antigravity', 'Antigravity', 'owner']);
    // "default": no pick any more, and the next start is on the tier
    value(await runtime.sessions.setOption(coder.id, 'model', 'default'));
    assert.deepEqual([now(coder).runner?.chosen, now(coder).runner?.routeBy], [undefined, undefined]);
    await startAgain(coder);
    assert.deepEqual([now(coder).runnerKind, route(coder)?.runner, model(coder)], ['generic', 'Other Tool', 'fake-smart']);
  });

  test('a chat that may only read, whose tier skips a tool that cannot be held to it, is not started when what is left is out of usage or nothing', async () => {
    world.settings = { Lead: { access: 'read' } };
    fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ toolPermission: 'always-proceed' }));
    world.nextRouteFor = () => undefined;
    // (the tier as `routeFor` gives it: Antigravity first; skipped, the next usable option, or none)
    let rest: SessionRoute | undefined;
    world.routeFor = (_agent, need) => ((need as { canUse?: (runner: string, runnerKind: string) => boolean }).canUse?.('Antigravity', 'antigravity') === false ? rest : on('Antigravity', 'antigravity', 'fake-fast'));
    const stopLine = async () => {
      assert.equal((await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'claude', cwd: world.dir })).ok, false);
      const failed = runtime.journal.listSessions().filter((session) => session.agentName === 'Lead' && session.state === 'failed').at(-1) as Session;
      return [failed.runnerKind, String(runtime.journal.listItems(failed.id).find((item) => item.payload.noticeKind === 'runner_start_failed')?.payload.text)];
    };
    rest = { ...on('Claude Code', 'generic', 'opus'), room: false };
    const [fullOn, full] = await stopLine();
    assert.equal(fullOn, 'claude', 'never moved to, or started on, the option out of usage');
    assert.match(full, /^Lead only reads here, and Antigravity cannot be kept read-only; Claude Code · opus, its next option that can be, is at its usage limit\./);
    rest = undefined;
    const [noneOn, none] = await stopLine();
    assert.equal(noneOn, 'claude');
    assert.match(none, /^Lead only reads here, and Antigravity cannot be kept read-only: it runs commands/);
  });

  test('a chat that may only read, cut off by a usage limit, carries on only on a tool that can be held to it', async () => {
    world.settings = { Lead: { access: 'read' } };
    fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ toolPermission: 'always-proceed' }));
    tier = on('Tool', 'generic', 'fake-smart');
    const asked = readOnlyFallbacks();
    const lead = await open('Lead');
    value(runtime.sessions.send(lead.id, { source: 'user', text: script({ fail: 'Usage limit reached.' }, { say: 'on the fallback' }) }));
    await runtime.sessions.settled(lead.id);
    assert.ok(asked.length > 0 && asked.every(Boolean), 'asked for the next option with what the chat can use');
    assert.deepEqual([now(lead).runnerKind, route(lead)?.runner], ['generic', 'Claude Code']);
    // (moved once, past Antigravity, to Claude Code, and said so)
    assert.deepEqual(world.events('turn.moved_after_limit').map((facts) => facts.runner), ['generic']);
    const moved = runtime.journal.listItems(lead.id).find((item) => item.payload.noticeKind === 'usage_limit' && item.payload.moved);
    assert.match(String(moved?.payload.text), /carries on on Claude Code · fake-fast\.$/);
  });

  test('a chat that may only read, started fresh from Relay\'s notes after a usage limit, starts and says it starts only on a tool that can be held to it', async () => {
    world.settings = { Lead: { access: 'read' } };
    fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ toolPermission: 'always-proceed' }));
    // (asked for its hand-over note, the agent is cut off by a usage limit: Relay starts it fresh from its records)
    world.agents = { Lead: { onMail: [{ fail: 'Usage limit reached.' }] } };
    tier = on('Tool', 'generic', 'fake-smart');
    const asked = readOnlyFallbacks();
    const lead = await open('Lead');
    value(await runtime.sessions.startFresh(lead.id));
    assert.deepEqual(asked, [true], 'asked for the next option with what the chat can use');
    assert.deepEqual([now(lead).runnerKind, route(lead)?.runner, (now(lead).runner?.handover as { from: string }).from], ['generic', 'Claude Code', 'records']);
    const notice = runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === 'fresh_start').at(-1);
    assert.equal(notice?.payload.text, "Lead started fresh on Claude Code · fake-fast from Relay's notes of this chat.");
  });

  test('working out where a chat starts runs the same statements however long the chat and however many chats there are', () => {
    const { journal } = runtime;
    const chat = (items: number) => {
      const session = journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
      journal.setRunnerInfo(session.id, { runner: { route: on('Tool', 'generic', 'fake-smart'), routeNeed: {} } });
      for (let index = 0; index < items; index++) {
        journal.upsertItem({ sessionId: session.id, kind: index % 2 ? 'assistant_message' : 'user_message', payload: { text: `message ${index}` } });
      }
      return journal.getSession(session.id) as Session;
    };
    const statements = (session: Session) => {
      const before = journal.core.prepares.made + journal.core.prepares.reused;
      assert.ok(!('problem' in resolveStartRoute(runtime.sessions, session, 'conversation')));
      return journal.core.prepares.made + journal.core.prepares.reused - before;
    };
    // (moved to another tool after a conversation: the most it reads; and unchanged, which reads no item at all)
    const moved = (items: number) => {
      tier = on('Antigravity', 'antigravity', 'fake-fast');
      return statements(chat(items));
    };
    const unchanged = (items: number) => {
      tier = on('Tool', 'generic', 'fake-smart');
      return statements(chat(items));
    };
    const short = [moved(5), unchanged(5)];
    assert.deepEqual([moved(200), unchanged(200)], short, '5 items or 200');
    for (let index = 0; index < 48; index++) {
      chat(3);
    }
    assert.deepEqual([moved(5), unchanged(5)], short, '1 finished chat or 50');
    const read = journal.listItems.bind(journal);
    let reads = 0;
    journal.listItems = (...args) => (reads++, read(...args));
    unchanged(200);
    assert.equal(reads, 0, 'an unchanged route reads no item');
  });
});
