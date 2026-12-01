import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Item, Session } from '../../shared/contracts/journal';
import { asksOfSlices } from '../../shared/needs';
import { buildDashboard } from '../board/dashboard';
import { callTool } from '../orchestration/tools';
import type { Runtime } from '../Runtime';
import { StoreCore, type Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

/** As the owner's wan-editor had it on 2026-11-30: the slice's builder asks, and Lead (in a chat of its own) asks the same. */
const SPEC = '.relay/milestones/v1/06-refresh-the-male-characters.md';
const CODER_ASKS = { question: 'All 6 male characters already have exact raw backups locally. How should we refresh them?', options: ['Local re-polish ($0.00, recommended)', 'Six fresh paid runs'] };
const LEAD_ASKS = { question: 'Slices 1 to 5 are merged. How would you like to refresh the 6 male characters in Slice 6?', options: ['$0 local re-polish (Recommended)', 'Paid fresh runs'] };

suite('A slice\'s question is one question, in one place', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const questions = (sessionId: string): Item[] => runtime.journal.listItems(sessionId).filter((item) => item.kind === 'question');
  const needs = () => buildDashboard(runtime.journal, runtime.orchestration, [], { recent: 50 }).needsYou.filter((need) => need.kind === 'answer');
  /** The slice is started; its builder asks the owner, and waits. */
  const builderAsks = async (): Promise<{ runId: string; coder: Session; asked: Item }> => {
    const started = value(await runtime.slices.start({ specPath: SPEC, cwd: repo, agentName: 'Lead' }));
    await waitFor('the builder\'s question', () => runtime.orchestration.listRunDispatches(started.runId).some((dispatch) => !!dispatch.sessionId && questions(dispatch.sessionId).some((item) => item.payload.state === 'open')));
    const coder = runtime.journal.getSession(runtime.orchestration.listRunDispatches(started.runId)[0].sessionId as string) as Session;
    return { runId: started.runId, coder, asked: questions(coder.id).find((item) => item.payload.state === 'open') as Item };
  };

  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.agents.Coder.onDispatch = [{ relay: { tool: 'ask_user', args: CODER_ASKS } }];
    // (told the answer, it says so and carries on building: held here, so the test can look)
    world.agents.Coder.onMail = [{ echoPrompt: true }, { wait: 60_000 }];
  });
  teardown(() => world.shutdown());

  test('the builder asks, then Lead asks the same: one question; Lead is told who asked, its card shows the same question, and answering it there gives the builder the answer', async () => {
    runtime = await world.start();
    const { coder, asked } = await builderAsks();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const said = await callTool(runtime.tools, lead.id, 'ask_user', LEAD_ASKS);
    assert.equal(said.isError, false, said.text);
    const reply = JSON.parse(said.text) as { questionId: string; alreadyAsked: boolean; shownAs: string; next: string };
    assert.deepEqual([reply.questionId, reply.alreadyAsked], [asked.itemId, true]);
    assert.match(reply.next, /^Coder already asked this: "All 6 male characters .*". It is waiting for the owner on the slice .*; their answer goes to Coder/);
    // Lead's chat shows the builder's question, the same record: no second question
    const card = questions(lead.id);
    assert.equal(card.length, 1);
    assert.deepEqual([card[0].itemId, card[0].payload.state, card[0].payload.title, card[0].payload.linkedTo], [reply.shownAs, 'open', CODER_ASKS.question, { sessionId: coder.id, questionId: asked.itemId }]);
    // One thing waits on the owner, and it is the slice's
    assert.deepEqual(needs().map((need) => [need.sessionId, need.questionId, need.specPath]), [[coder.id, asked.itemId, SPEC]]);
    // Asked with the slice named, it is the same question again
    const named = JSON.parse((await callTool(runtime.tools, lead.id, 'ask_user', { question: 'Which way?', slice: SPEC })).text) as { questionId: string };
    assert.equal(named.questionId, asked.itemId);

    // The owner answers on the card in Lead's chat: the builder's question is answered, and the builder told
    value(runtime.sessions.answer(lead.id, reply.shownAs, { optionId: CODER_ASKS.options[0] }));
    const answered = runtime.journal.getItem(coder.id, asked.itemId);
    assert.deepEqual([answered?.payload.state, answered?.payload.answer], ['answered', CODER_ASKS.options[0]]);
    assert.deepEqual(questions(lead.id).map((item) => item.payload.state), ['answered', 'answered']);
    await waitFor('the builder to be told', () => runtime.journal.listItems(coder.id).some((item) => item.kind === 'user_message' && String(item.payload.text).includes(`The user answered "${CODER_ASKS.question}"`) && String(item.payload.text).includes(CODER_ASKS.options[0])));
    // Lead is not woken with it: the answer is the builder's
    assert.equal(runtime.journal.listItems(lead.id).some((item) => item.kind === 'user_message' && String(item.payload.text).includes('The user answered')), false);
    assert.deepEqual(needs(), []);
  });

  test('two records of one slice\'s question (old data: Lead asked it again itself): answering either answers both, and each asker is told', async () => {
    runtime = await world.start();
    const { coder, asked } = await builderAsks();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    // (as a version before this one wrote it: a question of Lead's own, not a card of the builder's)
    const again = value(runtime.sessions.askUser(lead.id, { title: LEAD_ASKS.question, options: LEAD_ASKS.options.map((option) => ({ id: option, label: option })) }));
    assert.equal(runtime.sliceQuestions.sliceOf(lead.id, again), SPEC);
    value(runtime.sessions.answer(lead.id, again.itemId, { optionId: LEAD_ASKS.options[0] }));
    // (the builder's offered other words: it is given the owner's choice in theirs)
    assert.deepEqual([runtime.journal.getItem(coder.id, asked.itemId)?.payload.state, runtime.journal.getItem(coder.id, asked.itemId)?.payload.answer], ['answered', LEAD_ASKS.options[0]]);
    await waitFor('the builder to be told', () => runtime.journal.listItems(coder.id).some((item) => item.kind === 'user_message' && String(item.payload.text).includes('The user answered')));
    assert.deepEqual(needs(), []);
  });

  test('a slice stopped with a question open: the question is withdrawn everywhere, with a quiet line where it was asked; the Board has nothing waiting on it', async () => {
    runtime = await world.start();
    const { coder, asked } = await builderAsks();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const reply = JSON.parse((await callTool(runtime.tools, lead.id, 'ask_user', LEAD_ASKS)).text) as { shownAs: string };
    runtime.sliceRecords.sync();
    const stopped = await runtime.request('slice.stop', { project: repo, specPath: SPEC });
    assert.equal(stopped.ok && stopped.value.problem, null);
    assert.equal(runtime.sliceRecords.get(repo, SPEC)?.state, 'stopped');
    assert.deepEqual([runtime.journal.getItem(coder.id, asked.itemId)?.payload.state, runtime.journal.getItem(coder.id, asked.itemId)?.payload.withdrawn], ['cancelled', 'the slice was stopped']);
    assert.equal(runtime.journal.getItem(lead.id, reply.shownAs)?.payload.state, 'cancelled');
    assert.ok(runtime.journal.listItems(coder.id).some((item) => item.kind === 'notice' && item.payload.noticeKind === 'question_withdrawn' && item.payload.text === 'Question withdrawn: the slice was stopped.'));
    assert.deepEqual(needs(), []);
  });

  test('at the engine\'s start, questions left open on slices that are stopped, merged or back to Planned are withdrawn', async () => {
    runtime = await world.start();
    const { coder } = await builderAsks();
    runtime.sliceRecords.sync();
    await runtime.request('slice.stop', { project: repo, specPath: SPEC });
    for (const [left, sql, why] of [
      ['stopped', "UPDATE slices SET state = 'stopped'", 'the slice was stopped'],
      ['merged', "UPDATE slices SET state = 'done'", 'the slice was merged'],
      ['planned', 'UPDATE slices SET run_id = NULL', 'the slice was put back to Planned'],
    ] as const) {
      // (as a version before this one left it: the slice is no longer at work, and its question still open)
      const stale = value(runtime.sessions.askUser(coder.id, { title: `Still open while ${left}?`, options: [{ id: 'yes', label: 'Yes' }] }));
      await runtime.shutdown();
      const raw = new StoreCore({ path: world.storePath });
      raw.run(sql);
      raw.close();
      runtime = await world.start();
      assert.deepEqual([runtime.journal.getItem(coder.id, stale.itemId)?.payload.state, runtime.journal.getItem(coder.id, stale.itemId)?.payload.withdrawn], ['cancelled', why], left);
      assert.deepEqual(needs(), [], left);
    }
  });

  // ---- One end path for a slice's cards (docs/how-relay-works.md, "No stale state") ----

  /** A card of Relay's own on the chat, of a kind an agent's own question filter leaves out. */
  const relayCard = (sessionId: string, title: string, kind: Record<string, unknown>): Item => {
    const asked = value(runtime.sessions.askUser(sessionId, { title, options: [{ id: 'again', label: 'Try again' }] }));
    runtime.journal.upsertItem({ sessionId, itemId: asked.itemId, kind: 'question', mode: 'merge', payload: kind });
    return asked;
  };

  test('a slice stopped with Relay\'s own cards open (its held-slice question, a consent): every one is closed, and nothing is left in Needs you', async () => {
    runtime = await world.start();
    const { coder } = await builderAsks();
    const hold = relayCard(coder.id, 'Try again, or stop it?', { coreHold: { sliceId: 'x' } });
    const consent = relayCard(coder.id, 'May it run this?', { consent: { id: 'c1' } });
    runtime.sliceRecords.sync();
    await runtime.request('slice.stop', { project: repo, specPath: SPEC });
    for (const card of [hold, consent]) {
      assert.equal(runtime.journal.getItem(coder.id, card.itemId)?.payload.state, 'cancelled', String(card.payload.title));
    }
    assert.deepEqual(runtime.journal.allOpenQuestions().filter((item) => item.sessionId === coder.id), []);
  });

  test('a slice deleted with a card open: the card ends with it', async () => {
    runtime = await world.start();
    const { coder, asked } = await builderAsks();
    const hold = relayCard(coder.id, 'Try again, or stop it?', { coreHold: { sliceId: 'x' } });
    runtime.sliceRecords.sync();
    runtime.sliceRecords.forget(repo, SPEC);
    for (const card of [asked, hold]) {
      assert.deepEqual([runtime.journal.getItem(coder.id, card.itemId)?.payload.state, runtime.journal.getItem(coder.id, card.itemId)?.payload.withdrawn], ['cancelled', 'the slice was deleted']);
    }
  });

  test('at the engine\'s start, a card left open on a slice that has no record any more, and no job at work, is withdrawn; so is Relay\'s own on a stopped one', async () => {
    runtime = await world.start();
    const { coder } = await builderAsks();
    runtime.sliceRecords.sync();
    await runtime.request('slice.stop', { project: repo, specPath: SPEC });
    const hold = relayCard(coder.id, 'Try again, or stop it?', { coreHold: { sliceId: 'x' } });
    await runtime.shutdown();
    let raw = new StoreCore({ path: world.storePath });
    raw.run("UPDATE slices SET state = 'stopped'");
    raw.close();
    runtime = await world.start();
    assert.deepEqual([runtime.journal.getItem(coder.id, hold.itemId)?.payload.state, runtime.journal.getItem(coder.id, hold.itemId)?.payload.withdrawn], ['cancelled', 'the slice was stopped']);
    const left = relayCard(coder.id, 'Keep these changes?', { changeReview: { id: 'r1' } });
    await runtime.shutdown();
    raw = new StoreCore({ path: world.storePath });
    raw.run('DELETE FROM slices');
    raw.close();
    runtime = await world.start();
    assert.deepEqual([runtime.journal.getItem(coder.id, left.itemId)?.payload.state, runtime.journal.getItem(coder.id, left.itemId)?.payload.withdrawn], ['cancelled', 'the slice was deleted']);
  });

  test('at the engine\'s start, a check\'s consent card and a workflow\'s card that nothing waits on any more are withdrawn, with why; a setup consent, answered without a waiter, stays', async () => {
    runtime = await world.start();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const options = [{ id: 'always', label: 'Always' }];
    const consent = value(runtime.sessions.askUser(lead.id, { title: 'Run the check?', options, context: { consent: { key: 'check:x', label: 'Run it', check: true } } }));
    const workflow = value(runtime.sessions.askUser(lead.id, { title: 'Carry on?', options, context: { workflow: true } }));
    const setup = value(runtime.sessions.askUser(lead.id, { title: 'Run the setup?', options, context: { consent: { key: 'setup:x', label: 'Run it', worktreeId: 'w1' } } }));
    await runtime.shutdown();
    runtime = await world.start();
    for (const card of [consent, workflow]) {
      assert.deepEqual([runtime.journal.getItem(lead.id, card.itemId)?.payload.state, runtime.journal.getItem(lead.id, card.itemId)?.payload.withdrawn], ['cancelled', 'Relay was closed while it waited for this answer'], String(card.payload.title));
    }
    assert.equal(runtime.journal.getItem(lead.id, setup.itemId)?.payload.state, 'open');
  });
});

suite('Lead only reads, on every AI tool', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const items = (session: Session) => runtime.journal.listItems(session.id);
  const asked = async (session: Session, permission: Record<string, unknown>) => {
    value(runtime.sessions.send(session.id, { source: 'user', text: script({ permission: { id: `p${Math.random()}`, ...permission } }, { say: ' ok' }) }));
    await runtime.sessions.settled(session.id);
    return String(items(session).at(-1)?.payload.text);
  };

  /** Antigravity's own setting, as the owner's settings file would say it (the test's own file, never the owner's). */
  const agySays = (toolPermission: string) => fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ model: 'Gemini 4 Neon (Medium)', toolPermission }));
  /** Permission requests as agy 1.5.20 sends them with "request-review" (measured 2026-11-30): the command line in `CommandLine`, "Allow" once or "Deny". */
  const AGY_OPTIONS = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
  const agyAsks = (command: string) => ({ title: command, kind: 'execute', commandLine: command, options: AGY_OPTIONS });

  setup(() => {
    world = new TestWorld();
    world.permissions = 'auto';
    world.settings = { Lead: { access: 'read' }, Critic: { access: 'read' } };
    world.routeFor = (agentName) => ({ runner: 'Antigravity', runnerKind: 'antigravity', model: 'gemini-4-neon', why: `${agentName} runs on Antigravity here.`, tag: 'on Antigravity' });
  });
  teardown(() => world.shutdown());

  test('a read-only Lead on a tool that asks (Claude Code, Codex): an edit, and a shell command that writes, are refused; a command that only reads is allowed', async () => {
    runtime = world.open();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(await asked(lead, { title: 'Edit a.ts', kind: 'edit' }), 'permission: reject ok');
    // (as Antigravity and Claude Code titled them for the owner's Lead on 2026-11-30: outside the project, where no check sees)
    for (const command of ['mv "$GEN/raw_hunyuan_backups" "$GEN/raw_3d_backups"', 'find "$HOME/WAN/generations" -maxdepth 2 -name "*anatomy-keys*" -print -delete', 'echo probe > made.txt', '/opt/homebrew/bin/blender -b -P polish.py']) {
      assert.equal(await asked(lead, { title: command, kind: 'execute', command }), 'permission: reject ok', command);
    }
    assert.equal(await asked(lead, { title: 'ls -la ~/WAN/generations 2>&1 | head -n 20; git log -n 6 --oneline', kind: 'execute' }), 'permission: allow ok');
    assert.equal(fs.existsSync(path.join(world.dir, 'made.txt')), false);
    // (an agent on auto is not held: the same command is allowed)
    const coder = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(await asked(coder, { title: 'echo probe > made.txt', kind: 'execute', command: 'echo probe > made.txt' }), 'permission: allow ok');
  });

  test('Antigravity set to request review: Lead and reviewers stay on it; every request is answered at once by the access rule (a builder\'s allowed, a read-only chat\'s write refused, a plain read allowed), and nothing waits for the owner', async () => {
    agySays('request-review');
    runtime = world.open();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const critic = value(await runtime.sessions.open({ agentName: 'Critic', runnerKind: 'generic', cwd: world.dir }));
    const coder = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
    assert.deepEqual([lead, critic, coder].map((session) => runtime.journal.getSession(session.id)?.runnerKind), ['antigravity', 'antigravity', 'antigravity']);
    for (const session of [lead, critic]) {
      for (const command of ['mv "$GEN/raw_hunyuan_backups" "$GEN/raw_3d_backups"', 'find "$GEN" -maxdepth 2 -name "*anatomy-keys*" -print -delete', 'echo probe > /tmp/outside.txt']) {
        assert.equal(await asked(session, agyAsks(command)), 'permission: deny ok', command);
      }
      assert.equal(await asked(session, { title: 'File made.txt', kind: 'edit', options: AGY_OPTIONS }), 'permission: deny ok');
      assert.equal(await asked(session, agyAsks('ls -la')), 'permission: allow ok');
      // (Relay's own tools, as Antigravity titles them, are allowed at every level)
      assert.equal(await asked(session, { title: 'Run mcp_relay_roadmap_status', kind: 'other', options: AGY_OPTIONS }), 'permission: allow ok');
    }
    assert.equal(await asked(coder, agyAsks('echo probe > made.txt')), 'permission: allow ok');
    assert.equal(await asked(coder, { title: 'File made.txt', kind: 'edit', options: AGY_OPTIONS }), 'permission: allow ok');
    // Nothing was put to the owner, and no chat waits on them
    assert.equal(world.events('question.asked').length, 0);
    assert.deepEqual([lead, critic, coder].map((session) => runtime.journal.getSession(session.id)?.state), ['idle', 'idle', 'idle']);
    assert.equal(runtime.health.check(Date.now() + 3_600_000).some((finding) => /always proceed/.test(finding.what)), false);
  });

  test('a read-only chat is never run on a tool that cannot be held to it (Antigravity set to always proceed): Lead and reviewers move to the next option that can, and say so in one line; with none, they are not started; Health says why', async () => {
    agySays('always-proceed');
    world.nextRouteFor = (session, tried) => (tried?.length ? undefined : { runner: 'Claude Code', runnerKind: 'generic', model: 'opus', why: '', tag: '', sameTool: false, room: true, from: { runner: 'Antigravity', model: 'gemini-4-neon' } });
    runtime = world.open();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    const now = runtime.journal.getSession(lead.id);
    assert.deepEqual([now?.runnerKind, (now?.runner?.route as { runner: string; model: string }).runner, (now?.runner?.route as { model: string }).model, now?.runner?.access], ['generic', 'Claude Code', 'opus', 'read']);
    assert.ok(items(lead).some((item) => item.kind === 'notice' && item.payload.text === 'Lead runs on Claude Code · opus here: Antigravity cannot be kept read-only.'));
    // There, what writes is refused as on any tool that asks
    assert.equal(await asked(lead, { title: 'rm -rf build', kind: 'execute', command: 'rm -rf build' }), 'permission: reject ok');
    // A reviewer is held the same way
    const critic = value(await runtime.sessions.open({ agentName: 'Critic', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(runtime.journal.getSession(critic.id)?.runnerKind, 'generic');
    assert.ok(runtime.health.check(Date.now() + 3_600_000).some((finding) => finding.what === 'Antigravity is set to always proceed, so Relay cannot keep its read-only chats from writing; Lead and reviewers run elsewhere.'));
    // An agent that may change files stays where it was routed
    const coder = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(runtime.journal.getSession(coder.id)?.runnerKind, 'antigravity');

    // Nothing else to run on: Lead is not started, and the chat says what to do
    world.nextRouteFor = () => undefined;
    const alone = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir });
    assert.equal(alone.ok, false);
    const failed = runtime.journal.listSessions().filter((session) => session.agentName === 'Lead' && session.state === 'failed');
    assert.equal(failed.length, 1);
    assert.match(String(runtime.journal.listItems(failed[0].id).find((item) => item.payload.noticeKind === 'runner_start_failed')?.payload.text), /^Lead only reads here, and Antigravity cannot be kept read-only/);
    assert.equal(world.events('session.read_only_not_held').length, 1);
    // (nor on one that can be held but is out of usage: it would be cut off at once, and moved back again)
    world.nextRouteFor = () => ({ runner: 'Claude Code', runnerKind: 'generic', model: 'opus', why: '', tag: '', sameTool: false, room: false, from: { runner: 'Antigravity', model: 'gemini-4-neon' } });
    assert.equal((await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir })).ok, false);
    assert.equal(world.events('session.read_only_not_held').length, 2);
  });

  test('on Antigravity, which ends the whole reply when a step is refused, Lead is told what was refused and carries on; once in a row; a tool that goes on after a refusal is told nothing', async () => {
    agySays('request-review');
    // (a follow-up that is itself ended by a refusal: not followed again)
    world.agents.Lead.onMail = [{ permission: { id: 'again', ...agyAsks('python3 x.py'), endsOnReject: true } }];
    runtime = world.open();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(runtime.journal.getSession(lead.id)?.runnerKind, 'antigravity');
    const command = 'for f in a b; do echo "$f" > /tmp/out.txt; done';
    value(runtime.sessions.send(lead.id, { source: 'user', text: script({ permission: { id: 'p1', ...agyAsks(command), endsOnReject: true } }, { say: 'never said' }) }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runtime.sessions.settled(lead.id);
    const turns = runtime.journal.listTurns(lead.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['system', 'ended']]);
    const told = runtime.journal.listItems(lead.id).find((item) => item.turnId === turns[1].id && item.kind === 'user_message');
    assert.equal(told?.payload.text, `[refused] Relay refused \`${command}\`: this chat may only read, and a shell command that might write is refused. That ended your reply part-way. Carry on with what you were doing without it: read files with your file tools or Relay's tools instead.`);
    assert.equal(world.events('session.refusal_followed').length, 1);
    // (its reply to that was refused too, and ended: left for the owner, not told again)
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question').map((item) => [item.turnId === turns[1].id, item.payload.refused]), [[false, 'read_only'], [true, 'read_only']]);
    // A tool that goes on after a refusal (Claude Code, Codex) says what it does next itself: nothing is sent
    world.routeFor = undefined;
    world.agents.Lead.onMail = undefined;
    const other = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(runtime.journal.getSession(other.id)?.runnerKind, 'generic');
    value(runtime.sessions.send(other.id, { source: 'user', text: script({ permission: { id: 'p2', title: 'rm -rf build', kind: 'execute', command: 'rm -rf build', endsOnReject: true } }) }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runtime.sessions.settled(other.id);
    assert.deepEqual(runtime.journal.listTurns(other.id).map((turn) => turn.source), ['user']);
    assert.equal(world.events('session.refusal_followed').length, 1);
  });
});

suite('The card says what the record says', () => {
  test('a slice that is stopped or done never shows a question as waiting: the one rule that ties a question to a slice leaves it out', () => {
    const record = (state: 'building' | 'stopped' | 'done') => ({ state, runId: 'run-1' }) as never;
    const asked = [{ key: 'need:coder:q1', chatId: 'chat-1', runId: 'run-1', asks: true, specPath: SPEC }];
    const tied = (state: 'building' | 'stopped' | 'done') => [...asksOfSlices([{ specPath: SPEC, record: record(state), checked: false, chatId: 'chat-1', sessionId: null }], asked)];
    assert.deepEqual(tied('building'), [[SPEC, 'need:coder:q1']]);
    assert.deepEqual(tied('stopped'), []);
    assert.deepEqual(tied('done'), []);
  });
});
