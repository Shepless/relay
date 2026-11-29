import * as assert from 'node:assert/strict';
import type { Dashboard } from '../../shared/contracts/dashboard';
import type { Item, Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });

suite('An agent’s questions are answered together (the owner, 2026-11-29)', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  /** A chat whose agent has said something and then asks these, each with the choices given (none: a question to answer in words). */
  const asking = async (...questions: [string, ...string[]][]): Promise<{ session: Session; ids: string[] }> => {
    const session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    value(runtime.sessions.send(session.id, { source: 'user', text: script({ say: 'Before I build this I need answers.' }) }));
    await runtime.sessions.settled(session.id);
    const ids = questions.map(([title, ...options]) => value(runtime.sessions.askUser(session.id, { title, questionKind: options.length ? 'choice' : 'text', options: options.map((option) => ({ id: option, label: option })) })).itemId);
    return { session, ids };
  };
  const question = (session: Session, id: string) => runtime.journal.getItem(session.id, id) as Item;
  const states = (session: Session, ids: string[]) => ids.map((id) => question(session, id).payload.state);
  const turns = (session: Session) => runtime.journal.listTurns(session.id).length;
  /** What the agent was told since the chat began, message by message (never the owner's own first message). */
  const told = (session: Session) => runtime.journal.listItems(session.id).filter((item) => item.kind === 'user_message' && item.payload.source === 'system').map((item) => String(item.payload.text));
  const settled = async (session: Session) => {
    // (an answer is told a moment after it is given: the reply it starts is waited for)
    await new Promise((resolve) => setTimeout(resolve, 60));
    await runtime.sessions.settled(session.id);
  };

  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('answering one of several does not start the agent, and never cancels the others: they are told together once the last is answered', async () => {
    const { session, ids } = await asking(['Restart the backend now?', 'Yes', 'No'], ['Which characters?', 'Tammy and Amazon', 'Every character'], ['Add a test for T-pose?', 'Yes', 'No']);
    const before = turns(session);
    value(runtime.sessions.answer(session.id, ids[0], { optionId: 'Yes' }));
    await settled(session);
    assert.deepEqual(states(session, ids), ['answered', 'open', 'open'], 'the other two are still open, each on its card');
    assert.equal(turns(session), before, 'nothing was said to the agent yet');
    assert.equal(runtime.journal.getSession(session.id)?.state, 'needs_user');
    // (typed in the owner's own words)
    value(runtime.sessions.answer(session.id, ids[1], { text: 'Tammy and Black Alpha: one female, one male' }));
    await settled(session);
    assert.equal(turns(session), before);
    value(runtime.sessions.answer(session.id, ids[2], { optionId: 'No' }));
    await settled(session);
    assert.equal(turns(session), before + 1, 'one message, one reply');
    assert.deepEqual(told(session), ['The user answered your 3 questions together:\n\n1. "Restart the backend now?"\nAnswer: Yes\n\n2. "Which characters?"\nAnswer: Tammy and Black Alpha: one female, one male\n\n3. "Add a test for T-pose?"\nAnswer: No']);
    assert.deepEqual(states(session, ids), ['answered', 'answered', 'answered']);
    assert.ok(ids.every((id) => question(session, id).payload.undelivered === false));
    // (the message carries each answer for the chat to show as a line)
    const message = runtime.journal.listItems(session.id).filter((item) => item.kind === 'user_message').at(-1) as Item;
    assert.deepEqual(message.payload.answers, [
      { question: 'Restart the backend now?', answer: 'Yes' },
      { question: 'Which characters?', answer: 'Tammy and Black Alpha: one female, one male' },
      { question: 'Add a test for T-pose?', answer: 'No' },
    ]);
    assert.equal(message.payload.from, 'user');
    assert.equal(runtime.journal.getSession(session.id)?.state, 'idle');
  });

  test('the deck’s Send: every answer in one go, one typed, one skipped; the agent is told the skipped one as skipped', async () => {
    const { session, ids } = await asking(['Restart the backend now?', 'Yes', 'No'], ['Which characters?', 'Tammy and Amazon', 'Every character'], ['Add a test for T-pose?', 'Yes', 'No']);
    const before = turns(session);
    const sent = await runtime.request('session.answers', { sessionId: session.id, answers: [{ questionId: ids[0], answer: { optionId: 'Yes' } }, { questionId: ids[1], answer: { text: 'Tammy and Black Alpha' } }, { questionId: ids[2], answer: { skip: true } }] });
    assert.deepEqual(sent.ok && sent.value, { answered: 2, skipped: 1 });
    await settled(session);
    assert.equal(turns(session), before + 1);
    assert.deepEqual(states(session, ids), ['answered', 'answered', 'cancelled']);
    assert.equal(question(session, ids[2]).payload.skipped, true);
    assert.deepEqual(told(session), [
      'The user answered your 3 questions together (2 answered, 1 skipped):\n\n1. "Restart the backend now?"\nAnswer: Yes\n\n2. "Which characters?"\nAnswer: Tammy and Black Alpha\n\n3. "Add a test for T-pose?"\nSkipped: the user gave no answer to this one. Do not take an answer for granted; ask it again only if you cannot go on without it.',
    ]);
    assert.deepEqual((runtime.journal.listItems(session.id).filter((item) => item.kind === 'user_message').at(-1) as Item).payload.answers, [
      { question: 'Restart the backend now?', answer: 'Yes' },
      { question: 'Which characters?', answer: 'Tammy and Black Alpha' },
      { question: 'Add a test for T-pose?', answer: null },
    ]);
    // Every one skipped: the agent waits to hear, so it is told that too
    const again = await asking(['Tabs or spaces?', 'Tabs', 'Spaces'], ['Which port?']);
    await runtime.request('session.answers', { sessionId: again.session.id, answers: again.ids.map((questionId) => ({ questionId, answer: { skip: true as const } })) });
    await settled(again.session);
    assert.match(told(again.session)[0], /^The user skipped all 2 of your questions, without answering them:\n\n1\. "Tabs or spaces\?"\nSkipped: /);
  });

  test('nothing is settled unless every answer can be: a card that guards something, one already answered or an option that is not offered is refused whole', async () => {
    const { session, ids } = await asking(['Tabs or spaces?', 'Tabs', 'Spaces'], ['Which port?']);
    const guard = value(runtime.sessions.askUser(session.id, { title: 'Keep the changes?', options: [{ id: 'keep', label: 'Keep' }], context: { changeReview: { files: [] } } })).itemId;
    const refused = async (answers: { questionId: string; answer: { optionId: string } | { text: string } | { skip: true } }[]) => (await runtime.request('session.answers', { sessionId: session.id, answers })).ok;
    assert.equal(await refused([{ questionId: ids[0], answer: { optionId: 'Tabs' } }, { questionId: guard, answer: { optionId: 'keep' } }]), false);
    assert.equal(await refused([{ questionId: ids[0], answer: { optionId: 'Neither' } }, { questionId: ids[1], answer: { text: '8080' } }]), false);
    assert.equal(await refused([{ questionId: ids[0], answer: { optionId: 'Tabs' } }, { questionId: 'nowhere', answer: { skip: true } }]), false);
    assert.deepEqual(states(session, [...ids, guard]), ['open', 'open', 'open']);
    assert.deepEqual(told(session), []);
  });

  test('one question alone is answered as it always was: on its card, or by what the owner writes in the chat', async () => {
    const card = await asking(['What name?', 'Relay', 'Baton']);
    value(runtime.sessions.answer(card.session.id, card.ids[0], { optionId: 'Relay' }));
    await settled(card.session);
    assert.deepEqual(told(card.session), ['The user answered "What name?":\n\nRelay']);
    // (its own words, from the box on its card)
    const words = await asking(['What name?', 'Relay', 'Baton']);
    value(runtime.sessions.answer(words.session.id, words.ids[0], { text: 'Neither: call it Courier' }));
    await settled(words.session);
    assert.deepEqual(told(words.session), ['The user answered "What name?":\n\nNeither: call it Courier']);
    // Written in the chat's own box: the message is what the agent reads, so the card is set aside and nothing more is told
    const typed = await asking(['What name?', 'Relay', 'Baton']);
    value(runtime.sessions.send(typed.session.id, { source: 'user', text: 'Call it Courier' }));
    await settled(typed.session);
    assert.deepEqual([question(typed.session, typed.ids[0]).payload.state, question(typed.session, typed.ids[0]).payload.inChat, told(typed.session)], ['cancelled', true, []]);
    // Dismissed, with nothing answered: the agent is not told (as before)
    const dismissed = await asking(['What name?', 'Relay', 'Baton']);
    const before = turns(dismissed.session);
    value(runtime.sessions.answer(dismissed.session.id, dismissed.ids[0], { cancel: true }));
    await settled(dismissed.session);
    assert.deepEqual([states(dismissed.session, dismissed.ids), turns(dismissed.session), told(dismissed.session)], [['cancelled'], before, []]);
  });

  test('a message written in the chat while several questions are open settles none of them (it used to set them all aside)', async () => {
    const { session, ids } = await asking(['Restart the backend now?', 'Yes', 'No'], ['Which characters?'], ['Add a test for T-pose?', 'Yes', 'No']);
    value(runtime.sessions.send(session.id, { source: 'user', text: 'Wait: what does restarting do to my open session?' }));
    await settled(session);
    assert.deepEqual(states(session, ids), ['open', 'open', 'open']);
    assert.ok(ids.every((id) => question(session, id).payload.inChat === undefined && question(session, id).payload.answer === undefined), 'none was "answered" with the message, and none was set aside');
    assert.equal(runtime.journal.getSession(session.id)?.state, 'needs_user');
    // Down to one open, with answers already given on the other cards: the message settles that one, and the answers kept are told
    value(runtime.sessions.answer(session.id, ids[0], { optionId: 'Yes' }));
    value(runtime.sessions.answer(session.id, ids[2], { optionId: 'No' }));
    await settled(session);
    assert.deepEqual(told(session), [], 'still kept: one is open');
    value(runtime.sessions.send(session.id, { source: 'user', text: 'Tammy and Amazon' }));
    await settled(session);
    assert.deepEqual([question(session, ids[1]).payload.state, question(session, ids[1]).payload.answer, question(session, ids[1]).payload.inChat], ['answered', 'Tammy and Amazon', true]);
    assert.deepEqual(told(session), ['The user answered your 2 questions together:\n\n1. "Restart the backend now?"\nAnswer: Yes\n\n2. "Add a test for T-pose?"\nAnswer: No']);
  });

  test('the list of what agents ask says which questions are an agent’s own, each whole, with what choosing an answer means', async () => {
    const session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    value(runtime.sessions.send(session.id, { source: 'user', text: script({ say: 'One thing.' }) }));
    await runtime.sessions.settled(session.id);
    const long = `Ready to restart the two containers to load the unified rig? ${'Restarting resets any open Pose Studio live session. '.repeat(4)}`.trim();
    value(runtime.orchestrator.askUser(session.id, { question: long, options: ['Yes', 'No'], details: ['Sync the database and restart now', ''] }) as Outcome<Record<string, unknown>>);
    value(runtime.sessions.askUser(session.id, { title: 'Keep the changes?', options: [{ id: 'keep', label: 'Keep' }], context: { changeReview: { files: [] } } }));
    const board = value((await runtime.request('dashboard.get', {})) as unknown as Outcome<Dashboard>);
    const [own, guard] = board.needsYou;
    assert.equal(own.own, true);
    assert.equal(own.question, long);
    assert.ok(own.text.length <= 140 && long.startsWith(own.text.replace(/…$/, '')), 'the short form is still there for a line');
    assert.deepEqual(own.options, [{ id: 'Yes', label: 'Yes', description: 'Sync the database and restart now' }, { id: 'No', label: 'No' }]);
    assert.equal(guard.own, undefined, 'a card that guards something is not one of the deck');
  });
});
