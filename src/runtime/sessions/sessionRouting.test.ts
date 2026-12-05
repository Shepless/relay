import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { Dashboard } from '../../shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { needKindOf, needsOf } from '../../shared/needs';
import type { Runtime, SharedReading } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { script } from './sessionsFixture';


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

  test('a chat routed away from its agent\'s own model starts there, says why, and stays there when it is continued', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Coder: { model: 'fake-smart', effort: 'high' } };
    const asked: unknown[] = [];
    world.routeFor = (agentName, need) => {
      asked.push([agentName, need.differFromSession]);
      return agentName === 'Coder' ? { runner: 'Other Tool', runnerKind: 'generic', model: 'fake-fast', why: 'Tool · fake-smart is at 97% of its usage (Weekly limit), so Coder runs on Other Tool · fake-fast here.', tag: 'fake-smart at 97% of its usage' } : undefined;
    };
    const coder = await open('Coder');
    const stored = () => runtime.journal.getSession(coder.id)?.runner as { route?: { runner: string; model: string; tag: string }; options: { category: string; current: string }[] };
    const current = () => Object.fromEntries(stored().options.map((option) => [option.category, option.current]));
    // The route's model, and the tool's own effort: the agent's "high" belongs to its own tool
    assert.deepEqual([stored().route?.runner, current().model, current().effort], ['Other Tool', 'fake-fast', 'medium']);
    assert.deepEqual(items(coder).map((item) => [item.payload.noticeKind, item.payload.text]), [['route', 'Tool · fake-smart is at 97% of its usage (Weekly limit), so Coder runs on Other Tool · fake-fast here.']]);
    // Its card says why in a few words
    const work = await runtime.request('session.work', { sessionId: coder.id });
    assert.deepEqual(work.ok && work.value.root.reasons, ['fake-fast · medium', 'fake-smart at 97% of its usage']);
    // Continued later: not asked again, and still where it started
    value(await runtime.sessions.close(coder.id));
    value(await runtime.sessions.resume(coder.id));
    assert.deepEqual([asked, stored().route?.runner, current().model], [[['Coder', undefined]], 'Other Tool', 'fake-fast']);
    // An agent that is not routed runs on what its file says
    const critic = await open('Critic');
    assert.equal(runtime.journal.getSession(critic.id)?.runner?.route, undefined);
  });
});
