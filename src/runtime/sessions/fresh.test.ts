import * as assert from 'node:assert/strict';
import type { Item, Session } from '../../shared/contracts/journal';
import { FRESH_PERCENT, FULL_PERCENT, NEAR_PERCENT, fullnessTone, limitTone } from '../../shared/limits';
import { callTool } from '../orchestration/tools';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { chatHistory } from './history';
import { HAND_OVER_ASK } from './SessionManager';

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

suite('Start fresh: an agent starts again with a summary, in the same chat (the owner, 2026-11-29)', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  const NOTE = 'Decided: ship v1 on port 8080. In progress: slice 02. Asked and not done: the README. Preferences: short answers.';
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const now = (session: Session) => runtime.journal.getSession(session.id) as Session;
  const items = (session: Session): Item[] => runtime.journal.listItems(session.id);
  const shown = (session: Session) => items(session).filter((item) => !item.hidden).map((item) => [item.kind, item.payload.text ?? item.payload.noticeKind]);
  /** A message of the owner's, and its reply waited for. */
  const say = async (session: Session, text: string) => {
    value(runtime.sessions.sendWhenLive(session.id, { source: 'user', text }));
    await runtime.sessions.settled(session.id);
  };
  /** What the agent was sent with the owner's next message: it says its whole prompt back. */
  const promptOf = async (session: Session) => {
    const before = items(session).length;
    await say(session, script({ echoPrompt: true }));
    return items(session).slice(before).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text)).join('');
  };
  const fresh = (session: Session) => runtime.request('session.fresh', { sessionId: session.id });

  setup(() => {
    world = new TestWorld();
    world.preamble = 'WHAT EVERY AGENT IS TOLD FIRST';
    world.roadmap = 'Milestone v1: 2 slices, 1 merged';
    // (asked for its hand-over note, the agent writes one: the request begins "[hand_over] ", as mail does)
    world.agents = { Lead: { onMail: [{ say: NOTE }] }, Coder: {} };
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('the bar of an agent’s memory follows the rule of the usage bars, and Relay starts a fresh one between amber and red', () => {
    assert.deepEqual([fullnessTone(0), fullnessTone(NEAR_PERCENT - 1), fullnessTone(NEAR_PERCENT), fullnessTone(FULL_PERCENT - 1), fullnessTone(FULL_PERCENT), fullnessTone(100)], [undefined, undefined, 'needs', 'needs', 'bad', 'bad']);
    for (const percent of [10, 74, 75, 80, 89, 90, 99]) {
      assert.equal(fullnessTone(percent), limitTone({ usedPercent: percent, resetsAt: null, status: null }, 0), `${percent}%: one rule`);
    }
    assert.ok(FRESH_PERCENT > NEAR_PERCENT && FRESH_PERCENT < FULL_PERCENT);
  });

  test('pressed: the agent is asked for a hand-over note unseen, its session is closed, and a new one starts for the same chat with the note and the project’s state', async () => {
    const session = await open();
    await say(session, script({ context: { used: 62, size: 100 } }, { say: 'We ship v1 on port 8080.' }));
    assert.deepEqual(now(session).runner?.context, { used: 62, size: 100 });
    // (said as only how full its memory is: the plan and the Dashboard are not made again for it, src/plan/views.ts)
    const context: unknown[] = [];
    const off = runtime.onChange((event) => event.table === 'sessions' && event.kind === 'context' && context.push(event));
    await say(session, script({ context: { used: 64, size: 100 } }, { say: 'Still on port 8080.' }));
    off();
    assert.deepEqual(context, [{ table: 'sessions', op: 'update', id: session.id, sessionId: session.id, kind: 'context' }]);
    const old = now(session).runnerSessionId;
    const before = shown(session);
    const answer = await fresh(session);
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.issues.join(' '));
    const after = now(session);
    assert.equal(after.id, session.id, 'the same chat');
    assert.notEqual(after.runnerSessionId, old, 'a new session with its AI tool, not the old one continued');
    assert.equal(after.state, 'idle');
    // Every earlier item is still there, and after them one quiet line of Relay's; the request and the note are kept unseen
    assert.deepEqual(shown(session), [...before, ['notice', 'fresh_start']]);
    const unseen = items(session).filter((item) => item.hidden);
    assert.deepEqual(unseen.map((item) => [item.kind, item.payload.text]), [['user_message', HAND_OVER_ASK], ['assistant_message', NOTE]]);
    assert.deepEqual(items(session).find((item) => item.payload.noticeKind === 'fresh_start')?.payload, { noticeKind: 'fresh_start', agent: 'Lead', by: 'owner' });
    assert.equal((after.runner?.handover as { note: string }).note, NOTE);
    // The meter drops: the new agent holds nothing yet
    assert.deepEqual(after.runner?.context, { used: 0, size: 100 });
    // The first thing it reads carries what every agent is told first, the note, and the project as it stands; then the message
    const first = await promptOf(session);
    assert.match(first, /^WHAT EVERY AGENT IS TOLD FIRST\n<fresh-start>\nYou are carrying on a conversation with the user that is already under way, from a fresh start/);
    assert.match(first, /read it back with the chat_history tool/);
    assert.ok(first.includes(`<hand-over-note>\n${NOTE}\n</hand-over-note>`));
    assert.ok(first.includes('<project-state>\nThe project as it stands now, from Relay\'s records (newer than the note where they differ):\nMilestone v1: 2 slices, 1 merged\n</project-state>\n</fresh-start>'));
    assert.ok(first.indexOf('</fresh-start>') < first.indexOf('{"steps"'), 'ahead of the owner’s message');
    // Said once: its next message is only the message
    const second = await promptOf(session);
    assert.doesNotMatch(second, /fresh-start|WHAT EVERY AGENT/);
    // (what it wrote unseen is never taken for its answer on a card)
    const board = await runtime.request('dashboard.get', {});
    assert.ok(board.ok && ![...board.value.yourTurn, ...board.value.now, ...board.value.recent].some((work) => JSON.stringify(work).includes('Decided: ship v1')));
  });

  test('the hand-over note cannot be had: the conversation it was asked in is not carried on; Relay starts it fresh from its own notes of the chat', async () => {
    world.agents = { Lead: { onMail: [{ stop: 'refusal' }] } };
    const session = await open();
    await say(session, script({ context: { used: 62, size: 100 } }, { say: 'Hello.' }));
    const old = now(session).runnerSessionId;
    const answer = await fresh(session);
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.issues.join(' '));
    assert.notEqual(now(session).runnerSessionId, old, 'a new session: the one that holds the request for a note is not carried on');
    assert.deepEqual(now(session).runner?.context, { used: 0, size: 100 });
    assert.deepEqual(items(session).at(-1)?.payload, { noticeKind: 'fresh_start', agent: 'Lead', by: 'owner', fromRecords: true, text: "Lead started fresh from Relay's notes of this chat." });
    assert.ok(!items(session).some((item) => item.payload.noticeKind === 'fresh_failed'), 'never "could not be started fresh"');
    // The note is Relay's, from what the chat shows: never the request for a note it kept unseen
    const handover = now(session).runner?.handover as { note: string; from: string };
    assert.equal(handover.from, 'records');
    assert.match(handover.note, /^Relay wrote this note from its records of the chat/);
    assert.ok(handover.note.includes('Lead: Hello.'));
    assert.ok(!handover.note.includes('[hand_over]'));
    const first = await promptOf(session);
    assert.match(first, /Relay wrote you the hand-over note below from its records of the chat/);
  });

  test('a hand-over a usage limit cut off, then a model picked, then a message: the message is answered, with nothing of the hand-over in it, by a fresh session primed from Relay\'s notes', async () => {
    world.fakeArgs = ['--options'];
    // (on its first model it is out of usage: whatever it is asked, the request for a note too)
    world.agents = { Lead: { onMail: [{ fail: "You've hit your Fable limit · resets Dec 4 at 5pm (Europe/London).", model: 'fake-smart' }, { say: NOTE, notModel: 'fake-smart' }] } };
    const session = await open();
    await say(session, script({ say: 'We ship v1 on port 8080.' }));
    const old = now(session).runnerSessionId;
    const answer = await fresh(session);
    assert.equal(answer.ok, true, answer.ok ? '' : answer.error.issues.join(' '));
    assert.notEqual(now(session).runnerSessionId, old);
    assert.equal((now(session).runner?.handover as { from: string }).from, 'records');
    // The owner picks another model, then writes: the reply is the answer to what they wrote, and nothing else
    const model = ((now(session).runner?.options ?? []) as { id: string; category: string }[]).find((option) => option.category === 'model');
    value(await runtime.sessions.setOption(session.id, model?.id ?? 'model', 'fake-fast'));
    const reply = await promptOf(session);
    assert.ok(reply.includes('{"steps"'), 'its prompt is the owner\'s message');
    assert.ok(!reply.includes('[hand_over]') && !reply.includes('Write the hand-over note'), 'nothing of the hand-over request');
    assert.match(reply, /<hand-over-note>\nRelay wrote this note from its records of the chat/);
    assert.ok(reply.includes('Lead: We ship v1 on port 8080.'));
    // The request for a note and what came of it stay unseen
    assert.ok(items(session).filter((item) => item.payload.handover === true).every((item) => item.hidden));
  });

  test('never mid-reply, and never while a question of the agent’s own is open', async () => {
    const session = await open();
    value(runtime.sessions.send(session.id, { source: 'user', text: script({ say: 'Working…' }, { wait: 600 }) }));
    await waitFor('the reply to begin', () => now(session).state === 'working');
    const busy = await fresh(session);
    assert.match(busy.ok ? '' : busy.error.issues.join(' '), /Lead is in the middle of a reply\. It can be started fresh once it has finished\./);
    await runtime.sessions.settled(session.id);
    value(runtime.sessions.askUser(session.id, { title: 'Which port?', options: [{ id: '8080', label: '8080' }] }));
    const asking = await fresh(session);
    assert.match(asking.ok ? '' : asking.error.issues.join(' '), /Lead has asked you something\. Answer it first/);
    assert.ok(!items(session).some((item) => item.payload.noticeKind === 'fresh_start' || item.hidden), 'nothing was asked of the agent, and nothing said in the chat');
  });

  test('a message sent while it is started fresh waits, and is the first thing the fresh agent reads', async () => {
    world.agents = { Lead: { onMail: [{ wait: 300 }, { say: NOTE }] } };
    const session = await open();
    await say(session, script({ say: 'Hello.' }));
    const old = now(session).runnerSessionId;
    const starting = fresh(session);
    await waitFor('the hand-over to begin', () => items(session).some((item) => item.hidden));
    value(runtime.sessions.sendWhenLive(session.id, { source: 'user', text: script({ echoPrompt: true }) }));
    assert.equal((await starting).ok, true);
    await runtime.sessions.settled(session.id);
    assert.notEqual(now(session).runnerSessionId, old);
    const reply = items(session).filter((item) => item.kind === 'assistant_message' && !item.hidden).at(-1)?.payload.text as string;
    assert.ok(reply.includes(`<hand-over-note>\n${NOTE}\n</hand-over-note>`), 'it went to the fresh agent, with the note');
    const order = shown(session).map(([kind, text]) => (kind === 'notice' ? text : kind));
    assert.ok(order.indexOf('fresh_start') > order.indexOf('user_message'), 'the line is where it happened');
  });

  test('Relay starts it fresh by itself at 80%, once its reply has ended: not below, not while its question is open, and not twice', async () => {
    const session = await open();
    const freshes = () => items(session).filter((item) => item.payload.noticeKind === 'fresh_start');
    await say(session, script({ context: { used: FRESH_PERCENT - 1, size: 100 } }, { say: 'Nearly.' }));
    assert.equal(freshes().length, 0, 'below 80%: left alone');
    // (at 85% with a question of its own open: it waits for the answer, and is not started fresh under it)
    const first = now(session).runnerSessionId;
    const question = value(runtime.sessions.askUser(session.id, { title: 'Which port?', options: [{ id: '8080', label: '8080' }] })).itemId;
    value(runtime.sessions.send(session.id, { source: 'mail', text: script({ context: { used: 85, size: 100 } }, { say: 'A helper reported.' }) }));
    await runtime.sessions.settled(session.id);
    assert.deepEqual([freshes().length, now(session).runnerSessionId], [0, first]);
    // Answered: its reply to the answer ends, and Relay starts it fresh then, by itself
    value(runtime.sessions.answer(session.id, question, { optionId: '8080' }));
    await waitFor('the fresh start', () => freshes().length === 1);
    await runtime.sessions.settled(session.id);
    assert.deepEqual(freshes()[0].payload, { noticeKind: 'fresh_start', agent: 'Lead', by: 'relay' });
    assert.notEqual(now(session).runnerSessionId, first);
    assert.deepEqual(now(session).runner?.context, { used: 0, size: 100 });
    // (the fresh one is at 0%: its next reply does not start it fresh again)
    await say(session, script({ say: 'On we go.' }));
    assert.equal(freshes().length, 1);
    // A helper on a task is never started fresh by Relay itself
    const helper = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir, parentSessionId: session.id, dispatchId: 'd-1' }));
    value(runtime.sessions.send(helper.id, { source: 'dispatch', text: script({ context: { used: 95, size: 100 } }, { say: 'Done.' }) }));
    await runtime.sessions.settled(helper.id);
    assert.ok(!runtime.journal.listItems(helper.id).some((item) => item.payload.noticeKind === 'fresh_start' || item.hidden));
  });

  test('an agent reads back its own chat: by words, or the last messages before it was started fresh; never what Relay keeps unseen', async () => {
    const session = await open();
    await say(session, `Use port 8080 for the preview. ${script({ say: 'Port 8080 it is.' })}`);
    await say(session, `And keep answers short. ${script({ say: 'Short answers from now on.' })}`);
    value(await runtime.sessions.startFresh(session.id));
    await say(session, script({ say: 'Carrying on.' }));
    const read = async (args: Record<string, unknown>) => JSON.parse((await callTool(runtime.tools, session.id, 'chat_history', args)).text) as ReturnType<typeof chatHistory>;
    // The last messages before the fresh start, oldest first: what the user wrote and what it answered
    const last = await read({});
    assert.deepEqual(last.messages.map((message) => [message.who, message.text.split(' {"steps"')[0]]), [
      ['the user', 'Use port 8080 for the preview.'],
      ['you', 'Port 8080 it is.'],
      ['the user', 'And keep answers short.'],
      ['you', 'Short answers from now on.'],
    ]);
    assert.match(last.note, /^The last 4 of 4 messages before you were started fresh, oldest first\./);
    assert.deepEqual((await read({ last: 1 })).messages.map((message) => message.text), ['Short answers from now on.']);
    // By words: every word must be in the message, whatever its case; the newest first
    const found = await read({ search: 'PORT 8080' });
    assert.deepEqual(found.messages.map((message) => message.who), ['you', 'the user']);
    assert.equal((await read({ search: 'port elephants' })).note, 'No message of this chat holds all of those words. Try fewer, or other, words.');
    // (the hand-over request and its note are not messages of the chat)
    assert.deepEqual((await read({ search: 'hand_over' })).messages, []);
    assert.deepEqual((await read({ search: 'Decided ship v1' })).messages, []);
    // It reads only its own chat: a tool call names no other
    const other = await open('Coder');
    assert.deepEqual(JSON.parse((await callTool(runtime.tools, other.id, 'chat_history', { search: 'port' })).text).messages, []);
  });

  test('stopping during startFresh aborts the hand-over cleanly without restarting or unholding queued turns', async () => {
    world.agents = { Lead: { onMail: [{ wait: 2000 }, { say: NOTE }] } };
    const session = await open();
    await say(session, script({ say: 'Hello.' }));
    const oldRunnerSession = now(session).runnerSessionId;
    const starting = runtime.sessions.startFresh(session.id);
    await waitFor('hand-over turn running', () => now(session).state === 'working');
    // Stop while the hidden hand-over turn is running
    const stopped = await runtime.sessions.stop(session.id);
    assert.equal(stopped.ok, true);
    const freshResult = await starting;
    assert.equal(freshResult.ok, false);
    assert.equal(now(session).runnerSessionId, oldRunnerSession, 'session was not restarted');
    assert.equal(items(session).some((item) => item.payload.noticeKind === 'fresh_start'), false);
  });
});
