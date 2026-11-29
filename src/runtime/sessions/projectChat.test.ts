import * as assert from 'node:assert/strict';
import type { Dashboard } from '../../shared/contracts/dashboard';
import type { Session } from '../../shared/contracts/journal';
import type { Plan } from '../../shared/contracts/plan';
import { chatsAtWork, needsCount, needsOf, projectAsks } from '../../shared/needs';
import { noteOf } from '../../shared/notes';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { IDLE_CLOSE_MS, idleToClose } from './idle';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('The project’s own chat with the agent in charge', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const chat = async (): Promise<Session> => {
    const made = await runtime.request('project.chat', { cwd: world.dir });
    assert.equal(made.ok, true);
    return (made as { ok: true; value: Session }).value;
  };
  const said = (session: Session) => runtime.journal.listItems(session.id).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text));

  setup(() => {
    world = new TestWorld();
    // (Lead is the agent chats start with)
    world.agents = { Coder: {}, Lead: {}, Critic: {} };
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('it is made once, on first need, closed; which chat it is is said in one place, and every list knows', async () => {
    assert.equal(runtime.projectChats.of(world.dir), undefined, 'not before it is needed');
    const first = await chat();
    assert.equal(first.state, 'stopped', 'its agent is not started until the owner writes');
    assert.equal((await chat()).id, first.id, 'asked again: the same chat');
    assert.equal(runtime.projectChats.is(first.id), true);
    const listed = await runtime.request('sessions.list', {});
    assert.deepEqual(listed.ok && listed.value.filter((session) => session.project).map((session) => session.id), [first.id]);
    const board = await runtime.request('dashboard.get', {});
    assert.deepEqual(board.ok && board.value.projectChats, [first.id]);
    // (another project in the same store has its own)
    const other = await runtime.request('project.chat', { cwd: `${world.dir}/elsewhere` });
    assert.ok(other.ok && other.value.id !== first.id);
  });

  test('it is with the agent in charge: the team’s default, or the one the host names', async () => {
    world.agents = { Coder: {}, Lead: {} };
    assert.equal((await chat()).agentName, 'Coder', 'no agent is marked as the one chats start with: the first');
    const named = await runtime.request('project.chat', { cwd: `${world.dir}/b`, agentName: 'Lead' });
    assert.equal(named.ok && named.value.agentName, 'Lead');
  });

  test('it is kept: it cannot be renamed, marked done or deleted', async () => {
    const mine = await chat();
    for (const refused of [await runtime.request('session.setTitle', { sessionId: mine.id, title: 'Mine' }), await runtime.request('session.setDone', { sessionId: mine.id, done: true }), await runtime.request('session.delete', { sessionId: mine.id })]) {
      assert.equal(refused.ok, false);
      assert.match(refused.ok ? '' : refused.error.issues.join(' '), /It is kept: it cannot be renamed, marked done or deleted/);
    }
    assert.equal(runtime.projectChats.of(world.dir)?.id, mine.id);
  });

  test('the owner’s first message starts its agent, and the reply is in the same chat', async () => {
    const mine = await chat();
    const sent = await runtime.request('session.send', { sessionId: mine.id, text: script({ say: 'Hello from Lead' }) });
    assert.equal(sent.ok, true);
    await runtime.sessions.settled(mine.id);
    assert.deepEqual(said(mine), ['Hello from Lead']);
    assert.equal(runtime.journal.getSession(mine.id)?.state, 'idle');
  });

  test('it is not one of the five chats kept warm: closed only for sitting idle', () => {
    const chats = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `c${n}`, lastActivity: n * 1000 }));
    assert.deepEqual(idleToClose([{ id: 'project', lastActivity: 0, kept: true }, ...chats], 10_000), ['c1'], 'the oldest of all, and it stays; the sixth of the others goes');
    assert.deepEqual(idleToClose([{ id: 'project', lastActivity: 0, kept: true }], IDLE_CLOSE_MS), ['project'], 'idle for half an hour: closed like any other');
  });

  test('"Chat with it": a chat with one agent alone opens at once, closed; unused, the same one is given again', async () => {
    const direct = async (agentName: string) => {
      const made = await runtime.request('agent.chat', { agentName, cwd: world.dir });
      assert.equal(made.ok, true);
      return (made as { ok: true; value: Session }).value;
    };
    const first = await direct('Critic');
    assert.deepEqual([first.agentName, first.state, first.cwd], ['Critic', 'stopped', world.dir]);
    assert.equal((await direct('Critic')).id, first.id, 'pressed again before anything was said: no second empty chat');
    assert.notEqual((await direct('Coder')).id, first.id);
    assert.equal(runtime.projectChats.is(first.id), false, 'never the project’s own chat');
    // Its first message starts its agent; once it holds something, "Chat with it" starts a new one
    await runtime.request('session.send', { sessionId: first.id, text: script({ say: 'Looking.' }) });
    await runtime.sessions.settled(first.id);
    assert.deepEqual(said(first), ['Looking.']);
    assert.notEqual((await direct('Critic')).id, first.id);
    const listed = await runtime.request('sessions.list', {});
    assert.deepEqual(listed.ok && listed.value.filter((session) => session.shows).map((session) => session.id), [first.id], 'only the one with something in it is listed under Earlier chats');
  });

  suite('Relay’s notes', () => {
    const note = { id: 'copies', text: 'Each build works in its own copy of the project, so it would be missing node_modules.', actions: [{ id: 'writeCopies', label: 'Give copies what they need' }] };

    test('a note is left once: it starts no reply, is no message, and is never left again whatever became of it', async () => {
      assert.equal(runtime.projectChats.post(world.dir, note), true, 'the chat is made for it');
      const mine = runtime.projectChats.of(world.dir) as Session;
      assert.deepEqual(runtime.projectChats.notes(world.dir).map((one) => [one.id, one.state, one.text, one.actions]), [['copies', 'open', note.text, note.actions]]);
      assert.equal(runtime.journal.listTurns(mine.id).length, 0, 'no reply is started');
      assert.equal(runtime.journal.listItems(mine.id).filter((item) => item.kind === 'user_message').length, 0, 'and nothing is sent to the agent');
      assert.equal(runtime.journal.getSession(mine.id)?.state, 'stopped');
      assert.equal(runtime.projectChats.post(world.dir, note), false, 'waiting: not left again');
      assert.equal(runtime.projectChats.settle(world.dir, 'copies', { state: 'done', chose: 'Give copies what they need', did: 'A build\'s own copy gets node_modules.' }), true);
      assert.deepEqual(runtime.projectChats.notes(world.dir).map((one) => [one.state, one.chose, one.did]), [['done', 'Give copies what they need', 'A build\'s own copy gets node_modules.']]);
      assert.equal(runtime.projectChats.settle(world.dir, 'copies', { state: 'not_now' }), false, 'at rest: it stays as it is');
      assert.equal(runtime.projectChats.post(world.dir, note), false, 'done: not left again');
      runtime.projectChats.post(world.dir, { ...note, id: 'check' });
      runtime.projectChats.settle(world.dir, 'check', { state: 'not_now' });
      assert.equal(runtime.projectChats.post(world.dir, { ...note, id: 'check' }), false, 'put off: not left again');
      assert.equal(runtime.journal.listItems(mine.id).filter((item) => noteOf(item)).length, 2);
    });

    test('the agent is told of the notes when it starts, and of a new one at the start of the owner’s next message, once', async () => {
      runtime.projectChats.post(world.dir, note);
      const mine = runtime.projectChats.of(world.dir) as Session;
      const ask = async () => {
        const before = said(mine).length;
        await runtime.request('session.send', { sessionId: mine.id, text: script({ echoPrompt: true }) });
        await runtime.sessions.settled(mine.id);
        return said(mine).slice(before).join('\n');
      };
      const first = await ask();
      assert.match(first, /<relay-notes>[\s\S]*Relay itself \(not you\) leaves the user notes[\s\S]*it would be missing node_modules\. \[waiting for the user \(buttons: Give copies what they need, Not now\)\]\n<\/relay-notes>/);
      assert.doesNotMatch(await ask(), /Relay itself/, 'said once');
      runtime.projectChats.settle(world.dir, 'copies', { state: 'done', chose: 'Give copies what they need', did: 'A build\'s own copy gets node_modules.' });
      const after = await ask();
      assert.match(after, /^\[From Relay\] Relay itself \(not you\)[\s\S]*\[the user chose "Give copies what they need"; A build's own copy gets node_modules\.\]/);
      assert.doesNotMatch(await ask(), /From Relay/, 'and not again');
      // (never a message of its own: every turn here is one the owner sent)
      assert.deepEqual([...new Set(runtime.journal.listTurns(mine.id).map((turn) => turn.source))], ['user']);
    });
  });

  test('what Lead asks in the project’s chat is no card and no row: it is counted once on the rail’s Project', async () => {
    const mine = await chat();
    await runtime.request('session.send', { sessionId: mine.id, text: script({ say: 'Before I go on:' }) });
    await runtime.sessions.settled(mine.id);
    assert.equal(runtime.sessions.askUser(mine.id, { title: 'Which one first?', options: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }] }).ok, true);
    const other = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    assert.ok(other.ok);
    runtime.sessions.send(other.value.id, { source: 'user', text: script({ say: 'One thing:' }) });
    await runtime.sessions.settled(other.value.id);
    assert.equal(runtime.sessions.askUser(other.value.id, { title: 'Tabs or spaces?', options: [{ id: 'Tabs', label: 'Tabs' }, { id: 'Spaces', label: 'Spaces' }] }).ok, true);
    const answer = await runtime.request('dashboard.get', {});
    const board = (answer as { ok: true; value: Dashboard }).value;
    assert.deepEqual(board.needsYou.map((need) => need.text).sort(), ['Tabs or spaces?', 'Which one first?']);
    const plan = { milestones: [] } as unknown as Plan;
    const needs = needsOf(plan, board);
    assert.deepEqual(needs.map((need) => need.ask?.text), ['Tabs or spaces?'], 'only the other chat’s question is a card');
    assert.deepEqual(projectAsks(board).map((ask) => ask.text), ['Which one first?']);
    assert.equal(needsCount(needs, board), 2, 'the card, and one for Lead asking');
    assert.equal(needsCount(needsOf(plan, { ...board, needsYou: board.needsYou.filter((need) => need.sessionId !== mine.id) }), { ...board, needsYou: board.needsYou.filter((need) => need.sessionId !== mine.id) }), 1);
    // (and while Lead answers in it, it is not a row under Working now: it is the conversation beside the list)
    const work = [...board.yourTurn, ...board.now].find((one) => one.sessionId === mine.id);
    assert.ok(work);
    assert.deepEqual(chatsAtWork({ ...board, now: [work, { ...work, sessionId: 'another' }] }).map((one) => one.sessionId), ['another']);
  });
});
