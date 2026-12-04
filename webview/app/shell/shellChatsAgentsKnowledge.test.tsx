import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import { agentsAsking, asksOf, chatsAsking, chatsAtWork, needKindOf, needKinds, needsOf } from '../../../src/shared/needs';
import { feedOf } from './acts';
import { chatNeeds } from '../next/Needs';
import { ActionCards, homeActions, questionOf, sentKeyOf } from './Home';
import { QuestionDrawer } from './Questions';
import { AgentList, AgentSide, EarlierChats, ReadyRow, TopicList, topicStanding } from './Sections';
import { SHOWS_MODELS } from './Shell';
import { connect } from '../bridge';
import { webviewToHostSchema } from '../../../src/shared/contracts/webviewProtocol';
import { SliceList } from './Slices';
import { listedKeys, chatRows, deletedSaid, entriesOf, oldChats, withQuestions, worksOn } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, entries } from './shellTestKit';

suite('The full layout: chats, agents and knowledge', () => {
  const session = (id: string, more: Record<string, unknown> = {}) => ({ id, agentName: 'Lead', parentSessionId: null, state: 'idle', doneAt: null, updatedAt: NOW - 30 * MIN, runner: { title: `Chat ${id}` }, ...more }) as never;
  const dashboard = (more: Partial<Dashboard> = {}): Dashboard => ({ needsYou: [], yourTurn: [], now: [], recent: [], usage: [], ...more });
  const work = (sessionId: string, agent: string, state: string, children: unknown[] = []) => ({ sessionId, title: `Work in ${sessionId}`, root: { agent, state, children }, asks: false }) as never;

  test('Earlier chats is every conversation the owner started, newest first, one line each with no state; never the project’s own chat', () => {
    const asking = dashboard({ needsYou: [{ chatId: 'asks' } as never] });
    const rows = chatRows([session('chat-2', { updatedAt: NOW - 2 * MIN }), session('free', { updatedAt: NOW - MIN }), session('helper', { parentSessionId: 'free' }), session('asks', { updatedAt: NOW - 9 * 24 * 60 * MIN }), session('old', { doneAt: 1, updatedAt: NOW - 8 * 24 * 60 * MIN }), session('busy', { state: 'working', updatedAt: NOW - 10 * 24 * 60 * MIN })], entries, asking, needsOf(undefined, asking));
    assert.deepEqual(rows.map((row) => [row.id, row.slice?.n ?? null, row.state]), [['free', null, 'open'], ['chat-2', '02', 'open'], ['old', null, 'done'], ['asks', null, 'needs'], ['busy', null, 'work']]);
    assert.deepEqual(oldChats(rows, NOW), ['old'], 'older than a week, with no agent at work and nothing asked');
    // (Approach B: newest first under Today, Yesterday and Earlier; a row is a dot, its name and when; "is working" and
    // "asks you" are in Needs you and Working now, never on a row; there is no New chat)
    const html = renderToStaticMarkup(<EarlierChats rows={rows} onPick={noop} now={NOW} old={1} onDeleteOld={noop} />);
    const row = (title: string, at: string) => `<button type="button" class="k-ci"><span class="k-ci-dot" aria-hidden="true"></span><b>${title}</b><span class="k-ci-at">${at}</span></button>`;
    assert.match(html, new RegExp(`^<div class="k-chatlist"><section class="k-cl-day" aria-label="Today"><div class="k-label"><span>Today</span></div><div class="k-cl-rows">${row('Chat free', '[^<]+')}${row('Chat chat-2', '[^<]+')}</div></section><section class="k-cl-day" aria-label="Earlier">`));
    assert.match(html, new RegExp(row('Chat asks', '11 Nov')));
    assert.deepEqual([...html.matchAll(/<b>(.*?)<\/b>/g)].map((m) => m[1]), ['Chat free', 'Chat chat-2', 'Chat old', 'Chat asks', 'Chat busy'], 'newest first, every chat once');
    assert.doesNotMatch(html, /aria-label="Yesterday"/, 'a day with no chat has no heading');
    assert.doesNotMatch(html, /k-ci-sub|k-ci-work|k-ci-needs|asks you|is working|New chat|k-clhead|aria-current/);
    assert.match(html, /<button type="button" class="k-ghost k-cl-old">Delete chats older than a week · 1<\/button>$/);
    // The project's own chat with Lead is the conversation on the Project page: it is in no list of chats, so never among those to delete
    const withOwn = chatRows([session('mine'), session('project', { project: true, updatedAt: NOW - 30 * 24 * 60 * MIN })], entries, asking, needsOf(undefined, asking));
    assert.deepEqual(withOwn.map((row) => row.id), ['mine']);
    assert.deepEqual(oldChats(withOwn, NOW), []);
    // A chat Relay began (a slice's build, knowledge upkeep) is not the owner's: it opens from its slice or topic
    assert.deepEqual(chatRows([session('mine'), session('relays', { runner: { title: 'Chat relays', byOwner: false } })], entries, asking, needsOf(undefined, asking)).map((row) => row.id), ['mine']);
    // A chat with nothing to show in it (the engine says which) is not listed: the chat Relay opened for a slice's job, before anything is said in it
    assert.deepEqual(chatRows([session('mine', { shows: true }), session('blank', { shows: false }), session('older-engine')], entries, asking, needsOf(undefined, asking)).map((row) => row.id).sort(), ['mine', 'older-engine']);
    assert.equal(renderToStaticMarkup(<EarlierChats rows={[]} onPick={noop} now={NOW} old={0} onDeleteOld={noop} />), '<div class="k-chatlist"><p class="k-empty">No earlier chats.</p></div>');
    assert.deepEqual(deletedSaid({ deleted: 3, kept: [], problem: null }), { text: 'Deleted 3 chats.', bad: false });
    assert.deepEqual(deletedSaid({ deleted: 1, kept: ['PDF: Writer is still working in this chat. Stop it first.'], problem: null }), { text: 'Deleted 1 chat. Not deleted: PDF: Writer is still working in this chat. Stop it first.', bad: true });
    assert.equal(deletedSaid({ deleted: 0, kept: [], problem: null }), undefined, 'cancelled: nothing to say');
  });

  test('one list of what needs the owner: Home draws exactly it, and the counts, the chat list and the agent list are read from it', () => {
    const ask = (kind: 'answer' | 'decision' | 'cut_off' | 'failed', agent: string, sessionId: string, chatId: string, runId: string | null) => ({ kind, text: 'Which?', agent, sessionId, chatId, runId, questionId: kind === 'answer' ? `q-${sessionId}` : null, gateId: kind === 'decision' ? `g-${sessionId}` : null, options: [] });
    // A slice that failed whose builder asks; another that simply failed; a plan nobody agreed; a slice and a milestone
    // that an older store says wait for the owner's review; work an earlier version left that could not be merged; a
    // usage limit that stopped work; a free chat that asks, one with a decision, and one that was cut off
    const asked = slice('03-grid.md', 'Scrapbook grid', 'Failed · x', { record: record('failed', { runId: 'run-3' }) as never, chatId: 'chat-3' });
    const failed = slice('10-fonts.md', 'Fonts', 'Failed · the tests still fail', { record: record('failed', { runId: 'run-10', reason: 'the tests still fail' }) as never, chatId: 'chat-10' });
    const yours = slice('09-own.md', 'Own review', 'Merging', { record: record('awaiting') as never, chatId: 'chat-9' });
    const rest8 = slices.filter((candidate) => candidate.specFile !== '03-grid.md');
    const waits = milestone({ id: 'v0', title: 'Waiting', slices: [yours], record: { branch: 'milestone/v0', baseBranch: 'main', state: 'awaiting', reason: null, mergeCommit: null } as never });
    const stuck = milestone({ slices: [...rest8, asked, failed], record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'it clashes with main', mergeCommit: null } as never });
    const withAll = { ...plan(stuck), milestones: [waits, stuck] };
    const limit = { runnerKind: 'claude', tool: 'Claude Code', agents: ['Lead'], sessions: ['limited'], resetsAt: null };
    const board = { ...dashboard({ needsYou: [ask('answer', 'Coder', 'coder-3', 'chat-3', 'run-3'), ask('answer', 'Lead', 'free', 'free', null), ask('decision', 'Critic', 'crit', 'free-2', null), ask('cut_off', 'Docs', 'cut', 'cut', null)] }), limits: [limit] };
    const needs = needsOf(withAll, board);
    // It is exactly: a question, a failure Relay could not settle, a usage limit that stopped work. Never a plan to
    // agree, a review, a merge to start or a commit to make first
    assert.deepEqual(needs.map((need) => [need.key, need.why]), [
      ['slice:.relay/milestones/v1/03-grid.md', 'answer'],
      ['slice:.relay/milestones/v1/10-fonts.md', 'failed'],
      ['milestone:v1', 'failed'],
      ['limit:claude', 'limit'],
      ['need:free:q-free', 'answer'],
      ['need:crit:g-crit', 'decision'],
      ['need:cut:cut_off', 'cut_off'],
    ]);
    // (a chat that was cut off is a failure, red, never a question: its count, its card and the dots agree)
    assert.deepEqual(needKinds(needs), { failed: 3, question: 3, limit: 1, release: 0 });
    // The Project page, drawn the way the screen draws it, is that list thing for thing: nothing more, nothing missing
    const act = new Proxy({}, { get: () => noop }) as never;
    const { entries: drawn, others } = feedOf(withAll, board, act, act);
    assert.deepEqual(listedKeys(drawn, others).sort(), needs.map((need) => need.key).sort());
    assert.deepEqual(homeActions(drawn, others, { retry: noop, open: noop }).map((card) => card.key).sort(), needs.map((need) => need.key).sort());
    const cards = homeActions(drawn, others, { retry: noop, open: noop });
    assert.deepEqual(cards.map((card) => [card.key, card.kind]).sort(), needs.map((need) => [need.key, needKindOf(need)]).sort(), 'each card is of the kind the one rule says');
    assert.equal(cards.find((card) => card.key === 'need:cut:cut_off')?.kind, 'failed');
    // The chat list and the agent list say "needs you" for exactly the chats and agents in the list
    assert.deepEqual([[...chatsAsking(needs)].sort(), [...agentsAsking(needs)].sort()], [['chat-3', 'cut', 'free', 'free-2'], ['Coder', 'Critic', 'Docs', 'Lead']]);
    const rows = chatRows(['chat-3', 'free', 'free-2', 'cut', 'quiet'].map((id) => session(id, {})), drawn, board, needs);
    assert.deepEqual(rows.filter((row) => row.state === 'needs').map((row) => row.id).sort(), [...chatsAsking(needs)].sort());
    // With nothing asked and nothing waiting, the list is empty: a chat's own state never makes it "need you" by itself
    assert.deepEqual(needsOf(plan(milestone({ slices: [slices[0], slices[3]] })), dashboard()), []);
    assert.equal(chatRows([session('odd', { state: 'needs_user' })], [], dashboard(), [])[0].state, 'open');
  });

  test('what needs the owner besides slices: what agents ask, problems first', () => {
    const calls: string[] = [];
    const act = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => calls.push(`${String(name)}:${args.map((a) => (typeof a === 'string' ? a : (a as { runId?: string })?.runId ?? '…')).join(',')}`) }) as never;
    const rows = chatNeeds(
      {
        dashboard: dashboard({ needsYou: [{ kind: 'answer', text: 'Which angle mode by default?', agent: 'Coder', sessionId: 's2', chatId: 's1', runId: null, questionId: 'q1', gateId: null, options: [{ id: 'deg', label: 'Degrees' }, { id: 'rad', label: 'Radians' }] }, { kind: 'cut_off', text: 'Cut off when the window closed', agent: 'Lead', sessionId: 's3', chatId: 's3', runId: null, questionId: null, gateId: null, options: [] }], yourTurn: [work('s1', 'Lead', 'idle'), { ...(work('s4', 'Lead', 'idle') as object), asks: false } as never] }),
      },
      act,
    );
    assert.deepEqual(rows.map((row) => [row.key, row.status, row.title, row.actions.map((a) => a.label)]), [
      ['need:s3:cut_off', 'prob', 'Lead was cut off', ['Carry on', 'Dismiss']],
      ['need:s2:q1', 'needs', 'Coder asks', ['Degrees', 'Radians']],
    ]);
    assert.deepEqual(rows[1].chat, { sessionId: 's2', questionId: 'q1', chatId: 's1', runId: null, asks: true });
    rows[1].actions[0].run();
    rows[1].open?.();
    assert.deepEqual(calls, ['answer:…,deg', 'openChat:s1']);
  });

  test('every card can be dismissed: a quiet Dismiss, never the main button, worded in one place (DISMISS)', () => {
    const calls: string[] = [];
    const act = { openChat: noop, answer: noop, say: noop, decide: noop, carryOn: noop, dismiss: (need: { sessionId: string; kind: string }) => void calls.push(`dismiss:${need.sessionId}:${need.kind}`) } as never;
    const needsYou = [
      { kind: 'answer' as const, text: 'Which angle mode by default?', own: true, agent: 'Coder', sessionId: 's2', chatId: 's2', runId: null, questionId: 'q1', gateId: null, options: [{ id: 'deg', label: 'Degrees' }] },
      { kind: 'failed' as const, text: 'Stopped with a problem.', agent: 'Coder', sessionId: 's3', chatId: 's3', runId: null, questionId: null, gateId: null, options: [] },
    ];
    const rows = chatNeeds({ dashboard: dashboard({ needsYou }) }, act);
    const cards = homeActions([], rows, { retry: noop, open: noop });
    // (a problem: Carry on is the main button; Dismiss quiet beside it, saying what it does)
    const problem = cards.find((card) => card.key === 'need:s3:failed');
    assert.deepEqual(problem?.buttons.map((button) => [button.label, !!button.primary, !!button.quiet, button.title]), [['Carry on', true, false, undefined], ['Dismiss', false, true, 'Dismiss: the chat is left as it is']]);
    const drawn = renderToStaticMarkup(<ActionCards actions={cards} now={NOW} />);
    assert.match(drawn, /class="k-btn k-btn-quiet k-btn-sm"[^>]*title="Dismiss: the chat is left as it is"[^>]*>Dismiss</);
    // (a question: Dismiss sits beside its card, outside the card's own button, and the agent is told the owner won't answer)
    assert.match(drawn, /<div class="q-wrap"><button type="button" class="k-acard k-act k-act-question q-card"[\s\S]*?<\/button><button type="button" class="k-btn k-btn-quiet k-btn-sm q-dismiss"[^>]*title="Dismiss: the agent is told you won&#x27;t answer"/);
    problem?.buttons[1].run();
    cards.find((card) => card.key === 'need:s2:q1')?.ask?.dismiss?.();
    assert.deepEqual(calls, ['dismiss:s3:failed', 'dismiss:s2:answer']);
  });

  test('a question is a small card of one height in Needs you, with no answers on it; the whole of it opens in the side drawer, answered there (question-cards.html, A1 and A2)', () => {
    const calls: string[] = [];
    const act = { openChat: (id: string) => void calls.push(`open:${id}`), answer: (_need: unknown, optionId: string) => void calls.push(`answer:${optionId}`), say: (_need: unknown, text: string) => void calls.push(`say:${text}`), decide: (_need: unknown, option: string) => void calls.push(`decide:${option}`), carryOn: noop } as never;
    const long = 'Slice "Move collector tests to PostgreSQL and split favourites modules" stopped: its builder did nearly all the work, then ended without a report while waiting for my answer. Nothing is lost; the work is in the slice\'s own folder.\n\nI rewrote its plan to match what the build found. What changed in the plan:\n- 8 more files in scope\n- New check 4: Alembic has exactly one head.\n\nTo continue, press "Agree the plan".';
    const one = { kind: 'answer' as const, text: `${long.slice(0, 139)}…`, question: long, own: true, agent: 'Lead', sessionId: 'chat-3', chatId: 'chat-3', runId: 'run-3', questionId: 'q1', gateId: null, at: NOW - 11 * 60 * MIN, options: [{ id: 'again', label: 'I\'ve agreed the plan: try it again' }, { id: 'keep', label: 'Keep the original scope: tell me what would have to give', description: 'Nothing is built meanwhile' }] };
    const asked = slice('03-grid.md', 'Scrapbook grid', 'Build', { record: record('building', { runId: 'run-3' }) as never, chatId: 'chat-3' });
    const withAsked = plan(milestone({ slices: [asked] }));
    const { entries: drawn, rest } = withQuestions(entriesOf(withAsked), chatNeeds({ dashboard: dashboard({ needsYou: [one] }) }, act));
    assert.deepEqual(rest, []);
    const [card] = homeActions(drawn, rest, { retry: noop, open: () => void calls.push('open the slice') });
    assert.deepEqual([card.kind, card.where, card.title, card.why, card.buttons, card.ask?.who, card.ask?.text, card.ask?.at], ['question', 'v1 · 03', 'Scrapbook grid', '', [], 'Lead', long, NOW - 11 * 60 * MIN]);
    const html = renderToStaticMarkup(
      <ActionCards actions={[card]} now={NOW} />,
    );
    assert.equal(
      html,
      '<div class="k-acards"><button type="button" class="k-acard k-act k-act-question q-card" aria-expanded="false" aria-label="Question from Lead: Scrapbook grid. Open the whole question."><span class="k-acard-head"><span class="k-actpill k-act-question">Question</span><span class="k-acard-where">v1 · 03 · 11h ago</span></span>' +
        '<b class="k-acard-title q-title">Scrapbook grid</b>' +
        `<span class="k-acard-q"><span class="k-acard-who">Lead asks</span> ${long.replace(/"/g, '&quot;').replace(/'/g, '&#x27;')}</span></button></div>`,
    );
    // (no answers, no box, no buttons on the card: it opens the drawer)
    assert.doesNotMatch(html, /k-ask-opt|k-own|k-acard-do|<input|<textarea/);
    // The drawer: where it was asked, the whole question as written (paragraphs, a list), the answers full width, the owner's own words
    const question = questionOf(card);
    assert.deepEqual([question?.from, question?.where], ['slice', 'v1 · 03']);
    const drawer = renderToStaticMarkup(
      <QuestionDrawer question={question as never} now={NOW} onClose={noop} onSent={() => void calls.push('sent')} />,
    );
    assert.match(drawer, /<div class="q-from"><span class="k-actpill k-act-question">Question<\/span><span class="q-where">v1 · 03<\/span><b>Scrapbook grid<\/b><span>asked 11h ago<\/span><\/div>/);
    assert.match(drawer, /<div class="k-ask-q q-full"><p>Slice &quot;Move collector tests.*folder\.<\/p><p>I rewrote its plan to match what the build found\. What changed in the plan:<\/p><ul><li>8 more files in scope<\/li><li>New check 4: Alembic has exactly one head\.<\/li><\/ul><p>To continue, press &quot;Agree the plan&quot;\.<\/p><\/div>/);
    assert.match(drawer, /<div class="k-ask-opts" role="radiogroup" aria-label="Lead asks"><button type="button" role="radio" aria-checked="false" class="k-ask-opt"><span class="k-ask-rad" aria-hidden="true"><\/span><span>I&#x27;ve agreed the plan: try it again<\/span><\/button><button type="button" role="radio" aria-checked="false" class="k-ask-opt"><span class="k-ask-rad" aria-hidden="true"><\/span><span>Keep the original scope: tell me what would have to give<small>Nothing is built meanwhile<\/small><\/span><\/button><\/div>/);
    assert.match(drawer, /<label class="q-own-l" for="q-own">Or write your own answer<\/label><div class="k-own q-own"><textarea class="k-input k-ask-own" id="q-own" rows="2" placeholder="Something else…"><\/textarea><button type="button" class="k-btn k-btn-primary" disabled="">Send<\/button><\/div>/);
    assert.match(drawer, /<p class="q-hint">Choosing an answer sends it to Lead straight away\.<\/p>/);
    assert.doesNotMatch(drawer, /k-deck-nav/);
    card.ask?.pick('again');
    card.ask?.say?.('Show me the diff first');
    question?.open?.();
    assert.deepEqual(calls, ['answer:again', 'say:Show me the diff first', 'open the slice']);
    // Answered, the card is kept hidden by its question, not by its slice: the same slice asking again later shows
    const again = homeActions(withQuestions(entriesOf(withAsked), chatNeeds({ dashboard: dashboard({ needsYou: [{ ...one, questionId: 'q2', at: NOW }] }) }, act)).entries, [], { retry: noop, open: noop })[0];
    assert.equal(again.key, card.key);
    assert.notEqual(sentKeyOf(again), sentKeyOf(card));
    assert.equal(sentKeyOf(card), ':slice:.relay/milestones/v1/03-grid.md#q1');
    // A question of a chat that builds no slice is filed under "Chat", opens the chat; a decision on a job has no box
    const free = dashboard({ needsYou: [{ ...one, sessionId: 'free', chatId: 'free', runId: null }, { ...one, kind: 'decision', own: undefined, agent: 'Critic', sessionId: 'crit', chatId: 'free', questionId: null, gateId: 'g1', question: undefined, text: 'Release now?', options: [{ id: 'yes', label: 'yes' }] }], yourTurn: [{ ...(work('free', 'Lead', 'idle') as object), title: 'Pose Editor Issues' } as never] });
    const cards = homeActions([], chatNeeds({ dashboard: free }, act), { retry: noop, open: noop });
    assert.deepEqual(cards.map((each) => [each.where, each.title, questionOf(each)?.from, each.ask?.who, !!each.ask?.say]), [['Chat', 'Pose Editor Issues', 'chat', 'Lead', true], ['Chat', 'Pose Editor Issues', 'chat', 'Critic', false]]);
    assert.doesNotMatch(renderToStaticMarkup(<QuestionDrawer question={questionOf(cards[1]) as never} onClose={noop} onSent={noop} />), /textarea/);
    questionOf(cards[0])?.open?.();
    cards[1].ask?.pick('yes');
    assert.deepEqual(calls.slice(-2), ['open:free', 'decide:yes']);
  });

  test('a question asked in a chat that builds a slice is that slice\'s, whatever job or chat it names: decided in one place, from what the chat belongs to', () => {
    const act = { openChat: noop, answer: noop, say: noop, decide: noop, carryOn: noop } as never;
    const asked = slice('03-grid.md', 'Scrapbook grid', 'Build', { record: record('building', { runId: 'run-3' }) as never, chatId: 'chat-3' });
    // (a helper's question in the build chat: another job's id, another chat; the chat it belongs to builds this slice)
    const need = { kind: 'answer' as const, text: 'Which file?', question: 'Which file?', own: true, agent: 'Coder', sessionId: 'helper', chatId: 'build-chat', runId: 'run-old', questionId: 'q9', gateId: null, options: [], specPath: '.relay/milestones/v1/03-grid.md' };
    const board = dashboard({ needsYou: [need] });
    assert.deepEqual(needsOf(plan(milestone({ slices: [asked] })), board).map((one) => one.key), ['slice:.relay/milestones/v1/03-grid.md']);
    const { entries: drawn, rest } = withQuestions(entriesOf(plan(milestone({ slices: [asked] }))), chatNeeds({ dashboard: board }, act));
    assert.deepEqual(rest, []);
    assert.equal(questionOf(homeActions(drawn, rest, { retry: noop, open: noop })[0])?.from, 'slice');
    // (the same question from a chat that builds nothing is the chat's)
    const plain = dashboard({ needsYou: [{ ...need, specPath: undefined }] });
    assert.deepEqual(needsOf(plan(milestone({ slices: [asked] })), plain).map((one) => one.key), ['need:helper:q9']);
  });

  test('several questions one agent asks at once are one thing in the list and one card, "3 questions"; the drawer is a deck, each answer kept, sent together with Send (question-cards.html, A2b)', () => {
    const calls: string[] = [];
    const act = { openChat: (id: string) => void calls.push(`open:${id}`), answer: noop, say: noop, decide: noop, carryOn: noop, answerAll: (sessionId: string, answers: unknown) => void calls.push(`all:${sessionId}:${JSON.stringify(answers)}`) } as never;
    const q = (id: string, sessionId: string, more: Record<string, unknown> = {}) => ({ kind: 'answer' as const, text: `Question ${id}?`, question: `Question ${id}?`, own: true, agent: 'Lead', sessionId, chatId: sessionId, runId: sessionId === 'chat-3' ? 'run-3' : null, questionId: id, gateId: null, options: [{ id: 'a', label: 'A' }], at: NOW - 14 * 60 * MIN, ...more });
    const asked = slice('03-grid.md', 'Scrapbook grid', 'Build', { record: record('building', { runId: 'run-3' }) as never, chatId: 'chat-3' });
    const withAsked = plan(milestone({ slices: [asked] }));
    // (three from the slice's agent; two from a free chat; one alone from another; and a card that guards something, asked beside the three)
    const board = dashboard({ needsYou: [q('q1', 'chat-3'), q('q2', 'chat-3'), q('keep', 'chat-3', { own: undefined, text: 'Keep the changes?' }), q('q3', 'chat-3'), q('f1', 'free'), q('f2', 'free'), q('s1', 'solo')] });
    assert.deepEqual(asksOf(board).map((one) => [one.key, one.deck?.map((ask) => ask.questionId)]), [['need:chat-3:questions', ['q1', 'q2', 'q3']], ['need:chat-3:keep', undefined], ['need:free:questions', ['f1', 'f2']], ['need:solo:s1', undefined]]);
    const needs = needsOf(withAsked, board);
    assert.deepEqual(needs.map((need) => [need.key, need.deck?.length]), [['slice:.relay/milestones/v1/03-grid.md', 3], ['need:chat-3:keep', undefined], ['need:free:questions', 2], ['need:solo:s1', undefined]]);
    // Drawn, it is that list thing for thing
    const { entries: drawn, rest } = withQuestions(entriesOf(withAsked), chatNeeds({ dashboard: board }, act));
    assert.deepEqual(listedKeys(drawn, rest).sort(), needs.map((need) => need.key).sort());
    const cards = homeActions(drawn, rest, { retry: noop, open: () => void calls.push('open the slice') });
    assert.deepEqual(cards.map((card) => [card.title, card.buttons.length, card.deck?.questions.length ?? 0, !!card.ask]), [['Scrapbook grid', 0, 3, false], ['Lead asks', 0, 0, true], ['Lead asks', 0, 2, false], ['Lead asks', 0, 0, true]]);
    const html = renderToStaticMarkup(
      <ActionCards actions={[cards[0]]} now={NOW} />,
    );
    assert.match(html, /<span class="k-actpill k-act-question">Question<\/span><span class="q-n">3 questions<\/span><span class="k-acard-where">v1 · 03 · 14h ago<\/span><\/span><b class="k-acard-title q-title">Scrapbook grid<\/b><span class="k-acard-q"><span class="k-acard-who">Lead asks<\/span> Question q1\?<\/span><\/button>/);
    // The deck: one question at a time, "1 of 3", Skip until an answer is picked or written; nothing is sent before Send
    const deck = renderToStaticMarkup(<QuestionDrawer question={questionOf(cards[0]) as never} onClose={noop} onSent={noop} />);
    assert.match(deck, /<span class="k-deck-n">1 of 3<\/span>.*<div class="k-ask-q q-full"><p>Question q1\?<\/p><\/div>.*<div class="k-deck-nav"><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-sm">Skip<\/button><\/div>/);
    assert.match(deck, /<p class="q-hint">Your answers are held and sent together at the end\.<\/p>/);
    assert.deepEqual(calls, []);
    // Send gives every answer at once, as the chat's own deck does
    cards[0].deck?.send([{ questionId: 'q1', answer: { optionId: 'a' } }, { questionId: 'q2', answer: { skip: true } }, { questionId: 'q3', answer: { text: 'mine' } }]);
    questionOf(cards[0])?.open?.();
    assert.deepEqual(calls, ['all:chat-3:[{"questionId":"q1","answer":{"optionId":"a"}},{"questionId":"q2","answer":{"skip":true}},{"questionId":"q3","answer":{"text":"mine"}}]', 'open the slice']);
  });

  test('a plain chat is in the workflow: at work it is under Home\'s Active; work in a job\'s copy is never something to add (the \'add\' need is gone: work goes in only as a slice)', () => {
    const copy = { runId: 'job-1', worktreeId: 'w1', chatId: 'free', title: 'Tidy the parser', agent: 'Lead', branch: 'relay/lead-1', files: 3, working: false, at: NOW };
    const working = (id: string, slice: boolean) => ({ sessionId: id, title: `Work ${id}`, slice, startedAt: NOW - 5 * MIN, root: { agent: 'Lead', state: 'working', activity: 'Thinking', children: [{ agent: 'Coder', state: 'working', activity: 'Editing src/a.ts', children: [] }] } }) as never;
    // (a dashboard as an older engine sent it, with the copies of chats' jobs: they are read as nothing)
    const board = dashboard({ now: [working('free', false), working('build', true)], ...({ copies: [copy, { ...copy, runId: 'job-2', working: true }] } as object) });
    // Active: the chat at work, not the slice's own chat (that is its slice)
    assert.deepEqual(chatsAtWork(board).map((work) => work.sessionId), ['free']);
    const home = renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} chats={chatsAtWork(board)} chat="free" onChat={noop} now={NOW} />);
    const shut = renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} chats={chatsAtWork(board)} closed={new Set(['home:active'])} onToggle={noop} now={NOW} />);
    assert.match(shut, /aria-label="Working" data-open="false">.*<span class="k-ph-hint">1 at work<\/span>/);
    assert.match(home, /<button type="button" class="rl-item rl-item-slice rl-is-work" aria-current="true"><span class="k-spin rl-dot" aria-hidden="true"><\/span><b>Work free<\/b><span class="rl-ago">5m ago<\/span><span class="rl-sub">Chat · Coder: Editing src\/a\.ts<\/span><\/button>/);
    // Nothing in a job's copy needs the owner: no row, no count, and its chat does not say "Needs you"
    const needs = needsOf(undefined, board);
    assert.deepEqual(needs, []);
    assert.deepEqual([...chatsAsking(needs)], []);
    assert.deepEqual(listedKeys([], chatNeeds({ dashboard: board }, new Proxy({}, { get: () => noop }) as never)), []);
  });

  test('Agents are listed by what they are doing; Knowledge lists topics, with what agents suggested first', () => {
    const agents = [{ name: 'Lead', description: 'Plans the work', tier: 'deep' }, { name: 'Coder', description: null, tier: 'standard' }, { name: 'Critic', description: 'Reviews', tier: null }] as never;
    const catalog = { 'Claude Code': { models: [{ id: 'fable', label: 'Fable 5.2' }], efforts: [], modes: [] }, Antigravity: { models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }], efforts: [], modes: [] } };
    const live = dashboard({ now: [work('s1', 'Lead', 'working', [{ agent: 'Coder', state: 'working', children: [] }])] });
    const html = renderToStaticMarkup(<AgentList agents={agents} catalog={catalog} dashboard={live} asking={new Set()} selected="Coder" onPick={noop} onNew={noop} onMap={noop} />);
    // (Approach B: one full-bleed hairline list; a row is a dot, its name over one line of what it is for, and its tier; those at work first)
    assert.match(html, /<div class="ag-list"><button type="button" class="ag-row" title="Working: Plans the work"><span class="k-spin rl-dot" aria-hidden="true"><\/span><span class="ag-row-t"><b>Lead<\/b><span>Plans the work<\/span><\/span><span class="k-chip">Deep tier<\/span><\/button><button type="button" class="ag-row" aria-current="true" title="Working"><span class="k-spin rl-dot" aria-hidden="true"><\/span><span class="ag-row-t"><b>Coder<\/b><\/span><span class="k-chip">Standard tier<\/span><\/button><button type="button" class="ag-row" title="Reviews"><span class="rl-dot rl-dot-idle" aria-hidden="true"><\/span><span class="ag-row-t"><b>Critic<\/b><span>Reviews<\/span><\/span><\/button><\/div>$/);
    // (no agent's own model or AI tool is named: the tiers alone decide what it runs on; no boxed list items, no letter badges)
    assert.doesNotMatch(html, /Gemini 4 Neon|Fable 5\.2|Antigravity|Claude Code/);
    assert.doesNotMatch(html, /rl-ico|rl-item|rl-sub|Asks you/);
    // One Team map button, in the list's bar beside New agent
    assert.match(html, /^<header class="k-pagebar"><h2>Agents<\/h2><button[^>]*>Team map<\/button><button[^>]*>New agent<\/button><\/header>/);
    assert.equal(html.split('Team map').length - 1, 1);
    const asks = renderToStaticMarkup(<AgentList agents={agents} catalog={catalog} dashboard={live} asking={new Set(['Critic'])} selected={undefined} onPick={noop} onNew={noop} onMap={noop} />);
    assert.match(asks, /^.*?title="Asks you something: Reviews"><span class="rl-dot rl-dot-needs" aria-hidden="true"><\/span><span class="ag-row-t"><b>Critic<\/b>.*<b>Lead<\/b>/, 'one that asks the owner comes first');
    assert.deepEqual([worksOn(live, 'Coder'), worksOn(live, 'Critic')], [['Work in s1'], []]);
    const topics = [{ name: 'queue', title: 'Queue and jobs', toCheck: [], upkeep: { state: 'none' }, verified: '2026-11-20' }, { name: 'prompts', title: 'Prompt blocks', toCheck: [{ kind: 'changed-ref', text: 'prompts.ts changed.', file: null }], upkeep: { state: 'none' }, verified: null }] as never;
    const list = renderToStaticMarkup(<TopicList topics={topics} selected="queue" onPick={noop} onNew={noop} suggestions={2} />);
    // (one line each: a dot for how it stands, its name, and since when, or what is out of date: the owner, 2026-11-29)
    assert.match(list, /<span class="rl-ico">2<\/span><b>Suggested by agents<\/b>.*aria-current="true" title="Up to date · \d+d ago"><span class="rl-dot rl-dot-done"[^>]*><\/span><b>Queue and jobs<\/b><span class="rl-ago">\d+d ago<\/span>.*<span class="rl-dot rl-dot-needs"[^>]*><\/span><b>Prompt blocks<\/b><span class="rl-ago rl-needs-text">Out of date<\/span>/);
    assert.doesNotMatch(renderToStaticMarkup(<TopicList topics={topics} selected={undefined} onPick={noop} onNew={noop} suggestions={0} />), /Suggested by agents/);
    // (before the team or the knowledge has been read, never "none": the engine may still be starting)
    const reading = renderToStaticMarkup(<AgentList agents={undefined} catalog={catalog} dashboard={live} asking={new Set()} selected={undefined} onPick={noop} onNew={noop} onMap={noop} />);
    assert.match(reading, /<p class="k-empty">Reading the team…<\/p>/);
    assert.doesNotMatch(reading, /No agents yet/);
    assert.match(renderToStaticMarkup(<AgentList agents={[]} catalog={catalog} dashboard={live} asking={new Set()} selected={undefined} onPick={noop} onNew={noop} onMap={noop} />), /No agents yet\. New agent makes one\./);
    const unread = renderToStaticMarkup(<TopicList topics={undefined} selected={undefined} onPick={noop} onNew={noop} suggestions={0} />);
    assert.match(unread, /<p class="k-empty">Reading the knowledge…<\/p>/);
    assert.doesNotMatch(unread, /No knowledge yet/);
    assert.match(renderToStaticMarkup(<TopicList topics={[]} selected={undefined} onPick={noop} onNew={noop} suggestions={0} />), /No knowledge yet\./);
    // Their context is beside them, on the right: what an agent is working on and hands work to; who a topic is given to
    // (an agent's own page is the same page read and edited: see the team's tests, AgentRead)
    // (beside them is only what the middle does not say: what an agent is doing now; how much a topic is used and where it is kept)
    const agentSide = renderToStaticMarkup(<AgentSide working={['Work in s1']} />);
    assert.match(agentSide, /^<section class="ag-side"><div class="k-label"><span>Working on<\/span><b>1<\/b><\/div><div class="ag-side-rows"><div class="ag-side-row"><span>Work in s1<\/span><\/div><\/div><\/section>$/);
    assert.match(renderToStaticMarkup(<AgentSide working={[]} />), /<p class="k-empty">Nothing right now\.<\/p>/);
    assert.doesNotMatch(agentSide, /Hands work to|Knows/);
    // (a topic has nothing beside it: how much it is used is in its page's sentences, the owner 2026-11-29)
    assert.deepEqual(topicStanding({ upkeep: { state: 'none' }, toCheck: [], verified: null } as never), { word: 'Up to date', tone: 'done' });
    assert.deepEqual(topicStanding({ upkeep: { state: 'none' }, toCheck: [{ text: 'prompts.ts changed.' }], verified: null } as never), { word: 'Out of date', tone: 'needs', why: 'prompts.ts changed.' });
  });
});

suite('Settings › General: Ready to build (docs/plans/relay-core.md, rule 4)', () => {
  const base = { running: false, recipe: null, at: NOW - 120 * MIN, tookMs: 23_000, commit: 'b194f10', tail: null, missing: [] as string[], hooks: [] };
  const need = (working: boolean, missing: string[] = []) => ({ kind: 'set-up' as const, text: '', missing, output: null, working });
  const row = (core: Parameters<typeof ReadyRow>[0]['core']) => renderToStaticMarkup(<ReadyRow core={core} now={NOW} onDo={noop} />);

  test('ready: one line with when it was checked and how long it took, and Check again', () => {
    const html = row({ on: true, main: 'main', baseline: { ...base, state: 'passed' }, need: null, outside: [] });
    assert.match(html, /<b>Ready to build<\/b><span>Checked 2h ago · installs and its tests pass in 23 s<\/span>/);
    assert.deepEqual([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((found) => found[1]), ['Check again']);
    assert.doesNotMatch(html, /k-spin/);
  });

  test('being checked: a spinner and no buttons; not ready: what is missing in plain words, "Ask Lead to fix it" and "Check again"', () => {
    const checking = row({ on: true, main: 'main', baseline: null, need: need(true), outside: [] });
    assert.match(checking, /<b>Checking it can be built…<\/b>/);
    assert.match(checking, /class="k-spin"/);
    assert.doesNotMatch(checking, /<button/);
    const missing = 'It could not be installed in a fresh copy: `npm ci` ended with exit code 1.';
    const failed = row({ on: true, main: 'main', baseline: { ...base, state: 'failed', missing: [missing] }, need: need(false, [missing]), outside: [] });
    assert.match(failed, /<b>Not ready<\/b><span>It could not be installed in a fresh copy: `npm ci` ended with exit code 1\.<\/span>/);
    assert.deepEqual([...failed.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((found) => found[1]), ['Ask Lead to fix it', 'Check again']);
    // (while it is checked again the buttons give way to the spinner)
    assert.doesNotMatch(row({ on: true, main: 'main', baseline: { ...base, state: 'failed', missing: [missing] }, need: need(true, [missing]), outside: [] }), /<button/);
  });

  test('with the new core off there is no row', () => {
    assert.equal(row(undefined), '');
  });
});

suite('The AI tools\' models are read only where they are shown (the owner\'s night, 2026-11-30)', () => {
  test('only Agents and Subscriptions ask for them, never the project page that watches Subscriptions for its counts; the ask is a message of its own', () => {
    assert.deepEqual(SHOWS_MODELS, ['agents', 'usage']);
    assert.ok(!SHOWS_MODELS.includes('slices'));
    const posted: unknown[] = [];
    const bridge = connect({ postMessage: (message) => void posted.push(message), onMessage: () => undefined, getState: () => undefined, setState: () => undefined });
    const unwatch = bridge.watchView('subs', () => undefined);
    bridge.watchView('team', () => undefined);
    assert.deepEqual(posted.slice(1), [{ type: 'watch', view: 'subs' }, { type: 'watch', view: 'team' }], 'watching says nothing of the models');
    bridge.wantModels?.();
    assert.deepEqual(posted.at(-1), { type: 'wantModels' });
    assert.equal(webviewToHostSchema.safeParse(posted.at(-1)).success, true);
    unwatch();
  });
});
