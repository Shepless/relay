import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../Markdown';
import { Composer, toolChoices } from './Composer';
import { problemOf } from '../feedback';
import { stepTitle } from './Items';
import { buildTranscript, exchangesOf, folderOf, shownFile, stepOf, took, withoutSummary, workCounts } from './model';
import { ExchangeView, Lightbox, routeSaid, unsaid } from './Exchange';
import { titleFrom, titleFromSummary } from '../../../src/shared/title';
import { EarlierChats, FileModal } from '../shell/Sections';
import { DECK_START, Deck, deckBack, deckGo, deckNext, deckPick, deckSent, type DeckState } from './Deck';
import { actions, count, item, turn } from './chatTestKit';

suite('A chat as signed off (the owner, 2026-11-27, docs/design/mockups/chat.html)', () => {
  // (real items from wan-editor's "front plate generations … stalled at 50%" chat, cut down)
  const t1 = { ...turn('t1', 1, 'user', 'ended'), startedAt: 1_000, endedAt: 165_000 };
  const step = (payload: Record<string, unknown>) => item('tool_call', 't1', { state: 'completed', ...payload });
  const items = [
    item('notice', null, { noticeKind: 'route', text: 'Lead runs on Antigravity · gemini-4-neon: Fable on Claude Code is used up until Fri 5 pm.' }),
    item('user_message', 't1', { text: 'why have all my current front plate generations for Muscle Russian Beast character stalled at 50%?' }),
    item('reasoning', 't1', { text: 'Initial hypothesis: the generation process is encountering a bottleneck.' }),
    step({ title: 'Run mcp_relay_knowledge_get', toolKind: 'other', rawInput: { pack: 'project-overview', toolSummary: 'Read project-overview knowledge pack' } }),
    step({ title: 'Run mcp_relay_knowledge_get', toolKind: 'other', rawInput: { pack: 'backend' } }),
    step({ title: 'ls -la; docker compose ps 2>&1 || true', toolKind: 'execute', rawInput: { toolSummary: 'Check workspace and docker containers' } }),
    step({ title: 'File backend/src/services/siray.service.ts', toolKind: 'read', locations: [{ path: '/work/project/backend/src/services/siray.service.ts' }] }),
    step({ title: 'ToolSearch', toolKind: 'other' }),
    item('assistant_message', 't1', { text: 'All 6 front plate jobs stalled because **Siray AI held them in its upstream queue**. In [siray.service.ts](file:///work/project/backend/src/services/siray.service.ts#L347-L350) the backend falls back to 50%.\n\n### Requested → Done\n- **Diagnose why front plate generations stalled:** checked the database.\n- **Files changed:** None.\n\nWatch the 20-minute timeout.' }),
  ];
  const [one] = exchangesOf(buildTranscript([t1], items), '/work/project', stepTitle);

  test('a reply is its work in one line, in plain words: the agent\'s own line for a step, files read, Relay\'s tools by what they did', () => {
    assert.deepEqual(one.steps.map((entry) => [entry.kind, entry.text, entry.path ?? '']), [
      ['think', 'Initial hypothesis: the generation process is encountering a bottleneck.', ''],
      ['know', 'Read project-overview knowledge pack', ''],
      ['know', 'Read backend knowledge', ''],
      ['run', 'Check workspace and docker containers', ''],
      ['read', 'Read', 'backend/src/services/siray.service.ts'],
    ]);
    assert.equal(workCounts(one.steps), '1 command · 1 file read · 2 knowledge');
    assert.deepEqual([took(164_000), took(50_000)], ['2m 44s', '50s']);
    assert.equal(stepOf(item('tool_call', 't1', { title: 'Run update_steps', toolKind: 'other' }), null, stepTitle), undefined, "an agent ticking its own plan is not a step");
  });

  test('the tool it moved to says why, in one line; its answer is drawn without the summary it wrote in it', () => {
    // (said once, as the engine worded it, after the agent's name)
    assert.equal(routeSaid(one.route ?? '', 'Lead'), 'runs on Antigravity · gemini-4-neon: Fable on Claude Code is used up until Fri 5 pm.');
    assert.equal(routeSaid('You moved Lead to Codex.', 'Lead'), 'You moved Lead to Codex.');
    const html = renderToStaticMarkup(<ExchangeView exchange={one} actions={actions} agent="Lead" />);
    assert.match(html, /<b>Lead<\/b><span class="k-rroute">runs on Antigravity · gemini-4-neon: Fable on Claude Code is used up until Fri 5 pm\.<\/span>/);
    assert.match(html, /class="k-you">why have all my current/);
    assert.match(html, /Worked 2m 44s · 1 command · 1 file read · 2 knowledge/);
    assert.match(html, /<a href="#" title="file:\/\/\/work\/project\/backend\/src\/services\/siray.service.ts#L347-L350" class="k-fl">siray.service.ts:347–350<\/a>/);
    assert.doesNotMatch(html, /Requested/);
    assert.match(html, /Watch the 20-minute timeout/);
    assert.match(html, /class="k-foot">Nothing changed/);
    assert.equal(withoutSummary('Done.\n\n**Requested → Done**\n- a → b\n  - more\n- Checks: none\n\nAfter.'), 'Done.\n\nAfter.');
  });

  test('a question waits at the end of the reply, its answers the only buttons; answered, the answer says which question it answers', () => {
    const t2 = turn('t2', 2, 'user', 'ended');
    const t3 = turn('t3', 3, 'user', 'ended');
    const ask = (state: string, more: Record<string, unknown> = {}) => item('question', 't2', { questionKind: 'choice', title: 'How would you like to proceed with these 5 Pose Studio fix slices?', options: [{ id: 'a', label: 'Build Slice 1 first' }, { id: 'b', label: 'Build Slice 2 first' }], state, origin: 'runtime', questionId: 'q1', ...more });
    const open = exchangesOf(buildTranscript([t2], [item('user_message', 't2', { text: 'go' }), ask('open'), item('assistant_message', 't2', { text: 'All three investigations finished.' })]), null, stepTitle);
    const html = renderToStaticMarkup(<ExchangeView exchange={open[0]} actions={actions} agent="Lead" />);
    assert.ok(html.indexOf('All three investigations') < html.indexOf('k-ask'), 'the question comes after the answer');
    assert.match(html, /<div class="k-ask-head">Lead asks<\/div>/);
    assert.equal(count(html, 'class="k-ask-opt"'), 2);
    // (its own question: under its answers, a box for the owner's own words, with Send; "Or write your own answer below." is gone)
    assert.match(html, /<\/div><div class="k-own"><input class="k-input k-ask-own" type="text" placeholder="Something else…" aria-label="Your own answer" value=""\/><button type="button" class="k-btn k-btn-sm" disabled="">Send<\/button><\/div><\/div>/);
    assert.doesNotMatch(html, /Or write your own answer below/);
    assert.equal(count(html, '<button'), 4, 'the only buttons are its answers, Send for the owner’s own, and Copy reply at the reply’s foot');
    assert.equal(count(html, 'aria-label="Copy reply"'), 1);
    // A card that guards something (a decision on a job or permission card) takes only its own buttons: no box, no 1-9 kbd hints, and formats inline backticks
    const guard = exchangesOf(buildTranscript([t2], [item('user_message', 't2', { text: 'go' }), ask('open', { gateId: 'g1', title: 'Run `npm test`?\nFolder: /tmp' })]), null, stepTitle);
    const guardHtml = renderToStaticMarkup(<ExchangeView exchange={guard[0]} actions={actions} agent="Lead" />);
    assert.doesNotMatch(guardHtml, /k-own|k-ask-own|<kbd>/);
    assert.match(guardHtml, /<div class="k-ask-q">Run <code class="k-code">npm test<\/code>\?\nFolder: \/tmp<\/div>/);
    // Answered in the chat: the card goes, and the next thing the owner says answers it
    const answered = exchangesOf(buildTranscript([t2, t3], [item('user_message', 't2', { text: 'go' }), ask('cancelled', { inChat: true }), item('user_message', 't3', { text: 'Lets build these out as a milestone' })]), null, stepTitle);
    assert.deepEqual([answered[0].questions.length, answered[1].opening?.kind === 'you' && answered[1].opening.answering], [0, 'How would you like to proceed with these 5 Pose Studio fix slices?']);
    assert.match(renderToStaticMarkup(<ExchangeView exchange={answered[1]} actions={actions} agent="Lead" />), /<span class="k-you-re" title="[^"]+">↩ Answering Lead: How would you like/);
    // Answered on the card: the agent is told "The user answered …", and the owner sees their answer and its question
    const card = exchangesOf(buildTranscript([t3], [item('user_message', 't3', { text: 'The user answered "Which approach do you want?":\n\nTest a few prompt styles first' })]), null, stepTitle);
    assert.deepEqual(card[0].opening?.kind === 'you' && [card[0].opening.text, card[0].opening.answering], ['Test a few prompt styles first', 'Which approach do you want?']);
    // (as the engine writes it: a message from Relay, in the owner's name. It is the owner's answer, never "Relay asked Lead …")
    const t4 = turn('t4', 4, 'system', 'ended');
    const real = exchangesOf(buildTranscript([t4], [item('user_message', 't4', { text: 'The user answered "Which approach do you want?":\n\nTest a few prompt styles first', source: 'system', from: 'user' })]), null, stepTitle);
    assert.deepEqual(real[0].opening?.kind === 'you' && [real[0].opening.text, real[0].opening.answering], ['Test a few prompt styles first', 'Which approach do you want?']);
    assert.match(renderToStaticMarkup(<ExchangeView exchange={real[0]} actions={actions} agent="Lead" />), /^<section class="k-ex" data-turn="t4"><div class="k-you"><span class="k-you-re" title="Which approach do you want\?">↩ Answering Lead: Which approach do you want\?<\/span>Test a few prompt styles first/);
    // (Relay's own request to a chat is still its quiet line)
    const kick = exchangesOf(buildTranscript([t4], [item('user_message', 't4', { text: 'Build the roadmap slice specified in .relay/milestones/M1/01-a.md', source: 'system' })]), null, stepTitle);
    assert.equal(kick[0].opening?.kind, 'kickoff');
    // (its line never shows Relay's own kind: "[restart] You were cut off" reads "You were cut off"; the whole of it still opens under it)
    const restart = exchangesOf(buildTranscript([t4], [item('user_message', 't4', { text: '[restart] You were cut off\n\nRelay was restarted while you worked.', source: 'system', from: 'Relay' })]), null, stepTitle);
    assert.deepEqual(restart[0].opening?.kind === 'kickoff' && restart[0].opening.text, 'You were cut off');
    const line = renderToStaticMarkup(<ExchangeView exchange={restart[0]} actions={actions} agent="Lead" />);
    assert.match(line, /<span>You were cut off<\/span> · <a href="#" aria-expanded="false">Read the request<\/a>/);
    assert.doesNotMatch(line, /\[restart\]/);
  });

  test('several questions at once are one deck: one at a time, each answer kept, Back, Skip or Next, the answers to look over, and one Send (screens B1 to B4)', () => {
    const t2 = turn('t2', 2, 'user', 'ended');
    const q = (id: string, title: string, options: string[], more: Record<string, unknown> = {}) => item('question', 't2', { questionKind: options.length ? 'choice' : 'text', title, options: options.map((label) => ({ id: label, label })), state: 'open', origin: 'runtime', questionId: id, ...more }, { itemId: id });
    const q1 = q('q1', 'Ready to restart `wan-editor-backend-dev`?', ['Yes — sync latest DB and restart now', 'No — I will restart the containers myself when ready']);
    const q2 = q('q2', 'Which characters should the rig be checked on?', ['Tammy and Amazon', 'Every character']);
    const q3 = q('q3', 'Existing T-pose characters must come out the same. Add a test that fails if one changes?', ['Yes', 'No']);
    const ids = ['q1', 'q2', 'q3'];
    // How it moves, as plain steps: a picked answer moves on by itself; what is typed is kept by Next (or Enter); an
    // empty box skips; Back keeps everything
    const picked = deckPick(DECK_START, ids, 'Yes — sync latest DB and restart now');
    assert.deepEqual(picked, { at: 1, answers: { q1: { optionId: 'Yes — sync latest DB and restart now' } } });
    const typed = deckNext(picked, ids, '  Tammy and Black Alpha: one female, one male ');
    assert.deepEqual([typed.at, typed.answers.q2], [2, { text: 'Tammy and Black Alpha: one female, one male' }]);
    const skipped = deckNext(typed, ids, '');
    assert.deepEqual([skipped.at, skipped.answers.q3], [3, undefined], 'past the last question: the answers to look over');
    assert.deepEqual(deckBack(skipped).at, 2);
    assert.deepEqual(deckBack(deckBack(deckBack(deckBack(skipped)))).at, 0, 'never before the first');
    assert.deepEqual(deckGo(skipped, 1).answers, skipped.answers, 'going back to change one keeps the others');
    // (an answer typed before, with the box emptied: taken back; an answer picked before, with an empty box: kept)
    assert.equal(deckNext(deckGo(skipped, 1), ids, '').answers.q2, undefined);
    assert.deepEqual(deckNext(deckGo(skipped, 0), ids, '').answers.q1, { optionId: 'Yes — sync latest DB and restart now' });
    assert.deepEqual(deckSent(skipped, ids), [
      { questionId: 'q1', answer: { optionId: 'Yes — sync latest DB and restart now' } },
      { questionId: 'q2', answer: { text: 'Tammy and Black Alpha: one female, one male' } },
      { questionId: 'q3', answer: { skip: true } },
    ]);

    // In the chat they are one card, not three; a card that guards something stays by itself beside it
    const exchange = exchangesOf(buildTranscript([t2], [item('user_message', 't2', { text: 'go' }), item('assistant_message', 't2', { text: 'Before I build this I need three answers.' }), q1, q2, q3]), null, stepTitle)[0];
    const inChat = renderToStaticMarkup(<ExchangeView exchange={exchange} actions={actions} agent="Lead" />);
    assert.equal(count(inChat, 'class="k-ask k-deck"'), 1);
    assert.equal(count(inChat, 'class="k-ask"'), 0);
    const deck = (initial: DeckState) => renderToStaticMarkup(<Deck questions={[q1, q2, q3]} agent="Lead" onSend={() => undefined} initial={initial} />);
    // B1: question 1 of 3, not answered: its answers numbered, the box under them, and Skip (no Back on the first)
    assert.equal(
      deck(DECK_START),
      '<div class="k-ask k-deck" role="group" aria-label="Lead asks, question 1 of 3"><div class="k-ask-head k-deck-head"><span>Lead asks</span><span class="k-deck-n">1 of 3</span></div>' +
        '<div class="k-ask-q q-full"><p>Ready to restart <code class="k-code">wan-editor-backend-dev</code>?</p></div>' +
        '<div class="k-ask-opts"><button type="button" class="k-ask-opt"><kbd>1</kbd><span>Yes — sync latest DB and restart now</span></button><button type="button" class="k-ask-opt"><kbd>2</kbd><span>No — I will restart the containers myself when ready</span></button>' +
        '<input class="k-input k-ask-own" type="text" placeholder="Something else…" aria-label="Your own answer" value=""/></div>' +
        '<div class="k-deck-nav"><span class="k-grow"></span><button type="button" class="k-btn k-btn-sm">Skip</button></div></div>',
    );
    // B2: question 2 of 3, 1 answered; typed into the box (kept by going on): Back, and Next where Skip was
    const second = deck(typed.at === 2 ? deckGo(typed, 1) : typed);
    assert.match(second, /aria-label="Lead asks, question 2 of 3">.*<span class="k-deck-n">2 of 3 · 2 answered<\/span>/);
    assert.match(second, /<input class="k-input k-ask-own" type="text" placeholder="Something else…" aria-label="Your own answer" value="Tammy and Black Alpha: one female, one male"\/><\/div><div class="k-deck-nav"><button type="button" class="k-btn k-btn-sm">Back<\/button><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-primary k-btn-sm" title="Keeps your answer and goes on \(Enter\)">Next<\/button><\/div>/);
    assert.match(deck(picked), /<span class="k-deck-n">2 of 3 · 1 answered<\/span>.*>Skip<\/button>/, 'not answered yet: Skip');
    // (a question answered by one of its own answers shows which, when it is looked at again)
    assert.match(deck(deckGo(skipped, 0)), /<button type="button" class="k-ask-opt" aria-pressed="true"><kbd>1<\/kbd><span>Yes — sync latest DB and restart now<\/span><\/button><button type="button" class="k-ask-opt"><kbd>2<\/kbd>.*>Next<\/button>/);
    // B3: your answers, each to change with a click, the skipped one said, and Send
    assert.equal(
      deck(skipped),
      '<div class="k-ask k-deck" role="group" aria-label="Lead asks, your answers"><div class="k-ask-head k-deck-head"><span>Lead asks</span><span class="k-deck-n">Your answers · 2 of 3</span></div><div class="k-rev">' +
        '<button type="button" class="k-rev-row" title="Change this answer"><span class="k-rev-n">1</span><span class="k-rev-q">Ready to restart `wan-editor-backend-dev`?</span><span class="k-rev-a">Yes — sync latest DB and restart now</span></button>' +
        '<button type="button" class="k-rev-row" title="Change this answer"><span class="k-rev-n">2</span><span class="k-rev-q">Which characters should the rig be checked on?</span><span class="k-rev-a">Tammy and Black Alpha: one female, one male</span></button>' +
        '<button type="button" class="k-rev-row" title="Change this answer"><span class="k-rev-n">3</span><span class="k-rev-q">Existing T-pose characters must come out the same. Add a test that fails if one changes?</span><span class="k-rev-a"><span class="k-chip">Skipped</span></span></button>' +
        '</div><div class="k-deck-nav"><button type="button" class="k-btn k-btn-sm">Back</button><span class="k-grow"></span><button type="button" class="k-btn k-btn-primary k-btn-sm">Send</button></div></div>',
    );
    // B4: sent, they are one message of the owner's in the chat, a line per answer
    const t5 = turn('t5', 5, 'system', 'ended');
    const sent = exchangesOf(buildTranscript([t5], [item('user_message', 't5', { text: 'The user answered your 3 questions together (2 answered, 1 skipped): …', source: 'system', from: 'user', answers: [{ question: 'Ready to restart?', answer: 'Yes' }, { question: 'Which characters?', answer: 'Tammy and Black Alpha' }, { question: 'Add a test?', answer: null }] }, { createdAt: new Date(2026, 10, 24, 23, 34).getTime() })]), null, stepTitle);
    assert.match(
      renderToStaticMarkup(<ExchangeView exchange={sent[0]} actions={actions} agent="Lead" />),
      /^<section class="k-ex" data-turn="t5"><div class="k-you"><span class="k-you-re" title="Lead’s 3 questions">↩ Answering Lead: 3 questions<\/span><span class="k-answers"><span class="k-ans"><span class="k-ans-q">Ready to restart\?<\/span><span class="k-ans-a">Yes<\/span><\/span><span class="k-ans"><span class="k-ans-q">Which characters\?<\/span><span class="k-ans-a">Tammy and Black Alpha<\/span><\/span><span class="k-ans"><span class="k-ans-q">Add a test\?<\/span><span class="k-ans-a">Skipped<\/span><\/span><\/span><span class="k-you-t">[^<]+<\/span><\/div><\/section>$/,
    );
    assert.doesNotMatch(renderToStaticMarkup(<ExchangeView exchange={sent[0]} actions={actions} agent="Lead" />), /The user answered your/, 'Relay’s wording for the agent is not shown to the owner');
  });

  test('a note from Relay stands by itself in the thread: who and when, what it says, its buttons and "Not now"; at rest, one line on what became of it', () => {
    const t2 = turn('t2', 2, 'user', 'ended');
    const at = new Date(2026, 10, 29, 18, 18).getTime();
    const note = (more: Record<string, unknown> = {}) => item('notice', null, { noticeKind: 'relay_note', noteId: 'check', text: 'Relay does not know how to test this project\'s builds. It looks like `bash scripts/dev/ship-checks.sh` does.', actions: [{ id: 'useCheck', label: 'Use bash scripts/dev/ship-checks.sh' }, { id: 'setCheck', label: 'Something else…' }], state: 'open', ...more }, { createdAt: at });
    const waiting = note();
    // (before anything was said in the chat, between two replies, or after the last one: it is where it was left)
    const alone = exchangesOf(buildTranscript([], [waiting]), null, stepTitle);
    assert.deepEqual(alone.map((exchange) => [exchange.note?.itemId, exchange.turn, exchange.opening]), [[waiting.itemId, undefined, undefined]]);
    const between = exchangesOf(buildTranscript([t2], [item('user_message', 't2', { text: 'What is left?' }), item('assistant_message', 't2', { text: 'One slice.' }), note()]), null, stepTitle);
    assert.deepEqual(between.map((exchange) => !!exchange.note), [false, true]);
    assert.equal(between[0].notes.length, 0, 'it is no line of the reply before it');
    const pressed: string[] = [];
    const html = renderToStaticMarkup(<ExchangeView exchange={alone[0]} actions={{ ...actions, note: (id, action) => void pressed.push(`${id}:${action}`) }} agent="Lead" />);
    assert.equal(
      html,
      '<section class="k-ex"><div class="k-note" role="note" aria-label="A note from Relay"><div class="k-note-head"><i aria-hidden="true"></i><b>Relay</b><span>' +
        // (the time as the chat says every time: the computer's own way of writing it)
        new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) +
        '</span></div>' +
        '<p>Relay does not know how to test this project&#x27;s builds. It looks like <code class="k-code">bash scripts/dev/ship-checks.sh</code> does.</p>' +
        '<div class="k-note-do"><button type="button" class="k-btn k-btn-sm">Use bash scripts/dev/ship-checks.sh</button><button type="button" class="k-btn k-btn-sm">Something else…</button><button type="button" class="k-btn k-btn-quiet k-btn-sm">Not now</button></div></div></section>',
    );
    // Acted on: its buttons give way to what was chosen and what Relay did
    const done = exchangesOf(buildTranscript([], [note({ noteId: 'copies', text: 'Each build works in its own copy of the project.', state: 'done', chose: 'Give copies what they need', did: 'A build\'s own copy gets backend/node_modules and .env.' })]), null, stepTitle);
    const rested = renderToStaticMarkup(<ExchangeView exchange={done[0]} actions={actions} agent="Lead" />);
    assert.match(rested, /<p>Each build works in its own copy of the project\.<\/p><div class="k-ev k-ev-done"><i aria-hidden="true"><\/i><span>You chose <b>Give copies what they need<\/b>\. A build&#x27;s own copy gets backend\/node_modules and \.env\.<\/span><\/div><\/div><\/section>$/);
    assert.doesNotMatch(rested, /<button/);
    // Put off, or no longer needed: said in a quiet line, with no button either way
    const later = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript([], [note({ state: 'not_now' })]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(later, /<div class="k-ev k-ev-quiet"><i aria-hidden="true"><\/i><span>You chose <b>Not now<\/b>\.<\/span><\/div>/);
    const gone = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript([], [note({ state: 'gone', did: 'Relay tests each build with `npm test` (from this project\'s rules).' })]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(gone, /<div class="k-ev k-ev-quiet"><i aria-hidden="true"><\/i><span>No longer needed\. Relay tests each build with <code class="k-code">npm test<\/code> \(from this project&#x27;s rules\)\.<\/span><\/div>/);
    // A note that changed is drawn again; one that did not is not
    assert.notEqual(exchangesOf(buildTranscript([], [{ ...waiting, revision: 2 }]), null, stepTitle)[0].sig, alone[0].sig);
  });

  test('a chat\'s picker offers the AI tool it is on, then the other tools set up, by name alone; a refusal the chat already says is not said again above the message box', () => {
    const team = { runners: ['Claude Code', 'Antigravity', 'Codex'], agents: [{ name: 'Lead' }] };
    assert.deepEqual(toolChoices(team, 'Lead', 'Claude Code'), {
      current: 'Claude Code',
      choices: [
        { runner: 'Claude Code', label: 'Claude Code' },
        { runner: 'Antigravity', label: 'Antigravity' },
        { runner: 'Codex', label: 'Codex' },
      ],
    });
    // Moved to Antigravity: that is the one it is on, then the rest in their order; no model on any choice (its tier says that)
    assert.deepEqual(toolChoices(team, 'Lead', 'Antigravity')?.choices.map((choice) => choice.label), ['Antigravity', 'Claude Code', 'Codex']);
    assert.equal(toolChoices(team, 'Lead', 'Antigravity')?.choices.some((choice) => choice.model !== undefined), false);
    // (nothing to offer until the chat says what it is on, or for an agent not on the team)
    assert.equal(toolChoices(team, 'Lead', undefined), undefined);
    assert.equal(toolChoices(team, 'Nobody', 'Claude Code'), undefined);
    // (one error, said once)
    assert.equal(problemOf({ ok: false, error: { code: 'said_in_chat', issues: ['Lead could not switch.'] } }), undefined);
    assert.equal(problemOf({ ok: false, error: { code: 'refused', issues: ['Lead is in the middle of a reply.'] } }), 'Lead is in the middle of a reply.');
  });

  test('a reply a usage limit cut off is one line, Relay\'s: the AI tool\'s error and its words for it are not said again', () => {
    const limit = "You've hit your Fable limit · resets Nov 27 at 5pm (Europe/London). Switch to another model, or manage usage credits at https://claude.ai/settings/usage, to continue.";
    const t4 = turn('t4', 4, 'user', 'failed');
    const of = (said: Record<string, unknown>) => exchangesOf(buildTranscript([t4], [item('user_message', 't4', { text: 'move the pose dropdown' }), item('assistant_message', 't4', { text: limit }), item('notice', 't4', { noticeKind: 'turn_failed', text: `Internal error: ${limit}` }), item('notice', 't4', { noticeKind: 'usage_limit', ...said })]), null, stepTitle)[0];
    // Relay moved it on: a quiet line saying what it did
    const moved = of({ moved: true, text: 'Fable 5.2 ran out · Lead carries on on Opus 5.5 in this chat.' });
    assert.deepEqual([moved.answer.length, moved.failure, moved.limit], [0, undefined, { text: 'Fable 5.2 ran out · Lead carries on on Opus 5.5 in this chat.', moved: true }]);
    const html = renderToStaticMarkup(<ExchangeView exchange={moved} actions={actions} agent="Lead" />);
    assert.match(html, /<div class="k-ev k-ev-quiet"><i aria-hidden="true"><\/i><span>Fable 5\.2 ran out · Lead carries on on Opus 5\.5 in this chat\.<\/span><\/div>/);
    assert.doesNotMatch(html, /This reply failed|hit your Fable limit|Nothing changed/);
    // Nothing has room: the one line says so, and what the owner can do
    const stuck = renderToStaticMarkup(<ExchangeView exchange={of({ text: 'Every option for Lead is out of usage until Dec 4 at 5pm. Pick another model below, or add one to its tier in the model tiers (Global Settings).' })} actions={actions} agent="Lead" />);
    assert.match(stuck, /<div class="k-ev k-ev-bad"><i aria-hidden="true"><\/i><span>Every option for Lead is out of usage until Dec 4 at 5pm\./);
    assert.equal(stuck.match(/k-ev-bad/g)?.length, 1);
  });

  test("a slice being built names it once; reports and Relay's own request are one line; files Relay put back are not in the chat", () => {
    const k = turn('k1', 1, 'system', 'ended');
    const m = turn('m1', 2, 'mail', 'ended');
    const title = 'Slice 03: Five-plate turnaround requests, baseline contract & per-slot versions';
    const built = exchangesOf(
      buildTranscript([k, m], [
        item('user_message', 'k1', { text: 'Build the roadmap slice specified in .relay/milestones/character-studio-3d/03-turnaround-plate-generation.md. Read the spec first.', source: 'system' }),
        item('notice', null, { noticeKind: 'loop', loopId: 'l1', title }),
        item('notice', null, { noticeKind: 'worker', dispatchId: 'd1', agent: 'Coder', title }),
        item('notice', null, { noticeKind: 'worker', dispatchId: 'd2', agent: 'Reviewer', title: `Review: ${title} (round 1)` }),
        item('notice', null, { noticeKind: 'outside_copy', files: ['a.md'] }),
        item('user_message', 'm1', { text: `[worker_done] Review loop approved: ${title}\nrun: 36b23993`, source: 'mail' }),
        item('assistant_message', 'm1', { text: 'Slice 03 is approved after one round.' }),
        item('notice', null, { noticeKind: 'slice_result', state: 'done', text: 'Done. Merged into milestone/character-studio-3d as 32059a9.', specPath: '.relay/milestones/character-studio-3d/03-turnaround-plate-generation.md' }),
      ]),
      null,
      stepTitle,
    );
    assert.deepEqual([built[0].opening?.kind, built[0].opening?.kind === 'kickoff' && built[0].opening.specPath, built[0].helpers.length, built[0].notes.length, built[1].opening?.kind, built[1].results.length], ['kickoff', '.relay/milestones/character-studio-3d/03-turnaround-plate-generation.md', 2, 0, 'report', 1]);
    assert.deepEqual([unsaid(title, [title]), unsaid(`Review: ${title} (round 1)`, [title]), unsaid(`Review loop approved: ${title}`, [title])], ['', 'Review, round 1', 'Review loop approved']);
    const first = renderToStaticMarkup(<ExchangeView exchange={built[0]} actions={actions} agent="Lead" />);
    assert.match(first, /Relay asked Lead to build 03-turnaround-plate-generation/);
    assert.equal(count(first, 'Five-plate turnaround'), 1, 'the slice is named once');
    assert.match(renderToStaticMarkup(<ExchangeView exchange={built[1]} actions={actions} agent="Lead" />), /class="k-ev k-ev-done"[^>]*><i aria-hidden="true"><\/i><span>Done\. Merged into milestone\/character-studio-3d as 32059a9\.<\/span>/);
  });

  test('a slice\'s failure that a later job cleared (built again and merged) is quiet in its chat: never red, never green', () => {
    const k = turn('k1', 1, 'mail', 'ended');
    const built = exchangesOf(
      buildTranscript([k], [
        item('user_message', 'k1', { text: '[worker_done] Review loop ended: Worker split\nrun: 050a41d4', source: 'mail' }),
        item('notice', null, { noticeKind: 'slice_result', state: 'superseded', title: 'Worker split', text: 'Failed in this job; built again later and merged as abc1234.', failed: 'Failed: its tests failed after 3 tries by Coder. Try it again, or stop it?', specPath: '.relay/milestones/v1/10-worker-split.md' }),
      ]),
      null,
      stepTitle,
    );
    const html = renderToStaticMarkup(<ExchangeView exchange={built[0]} actions={actions} agent="Lead" />);
    assert.match(html, /class="k-ev k-ev-quiet"[^>]*><i aria-hidden="true"><\/i><span>Failed in this job; built again later and merged as abc1234\.<\/span>/);
    assert.doesNotMatch(html, /k-ev-bad|k-ev-done|Try it again/);
  });

  test('a picture the owner sent is a thumbnail on their message; clicked, it opens full size over the window', () => {
    const picture = { mimeType: 'image/png', data: 'AAAA' };
    const sent = exchangesOf(buildTranscript([turn('p1', 1, 'user', 'ended')], [item('user_message', 'p1', { text: 'see attached', images: [picture, picture] })]), null, stepTitle);
    const html = renderToStaticMarkup(<ExchangeView exchange={sent[0]} actions={actions} agent="Lead" />);
    assert.equal(count(html, '<button type="button" title="See it full size"><img alt="Picture'), 2);
    const box = renderToStaticMarkup(<Lightbox images={[picture, picture]} at={1} onAt={() => undefined} />);
    assert.match(box, /<div class="k-lightbox" role="dialog" aria-label="Picture 2 of 2">/);
    assert.match(box, /<span class="k-lightbox-n">2 \/ 2<\/span>/);
  });

  test("a chat is named by the agent's own line for what was asked, from its first summary", () => {
    assert.deepEqual(
      [
        titleFromSummary('### Requested → Done\n- **Diagnose why front plate generations for Russian Muscle Beast stalled at 50%:** Checked the database.'),
        titleFromSummary('**Requested → Done**\n- Are the two active slice builds stuck? → Slice 14 no, slice 15 yes.'),
        titleFromSummary('### Requested → Done\n- **Requested**: Propose the fastest interactive 3D review setup.'),
        titleFromSummary('Nothing to list.'),
      ],
      ['Diagnose why front plate generations for Russian Muscle Beast stalled at 50%', 'Are the two active slice builds stuck?', 'Propose the fastest interactive 3D review setup', undefined],
    );
    // A helper's chat is named by the task it was given, not "Untitled chat"
    assert.equal(titleFrom('[dispatch] Four-week grid\nrun: 5a90751e\ntask: a313f5b1'), 'Four-week grid');
  });

  test('a file an agent shows is a line in its reply, named files are links, and it opens over the window with the apps that suit it', () => {
    const shownItem = item('tool_call', 'f1', { title: 'mcp__relay__show_file', toolKind: 'other', rawInput: { path: '/work/project/design/dashboard-layout/mockup.html' } });
    assert.equal(shownFile(shownItem), '/work/project/design/dashboard-layout/mockup.html');
    assert.equal(shownFile(item('tool_call', 'f1', { title: 'Read', rawInput: { path: '/work/project/a.html' } })), undefined);
    assert.deepEqual([folderOf('/work/project/design/a.html', '/work/project'), folderOf('/Users/someone/notes/a.md', '/work/project')], ['design', '~/notes']);
    const built = exchangesOf(buildTranscript([turn('f1', 1, 'user', 'ended')], [item('user_message', 'f1', { text: 'mock it up' }), shownItem, item('assistant_message', 'f1', { text: "I've shown you `design/dashboard-layout/mockup.html`." })]), null, stepTitle);
    const html = renderToStaticMarkup(<ExchangeView exchange={built[0]} actions={actions} agent="Lead" />);
    assert.match(html, /<a class="k-shown" href="#" title="Open it">.*<b>Lead showed you mockup\.html<\/b><small>design\/dashboard-layout<\/small><\/span><em>Open<\/em><\/a>/);
    assert.match(html, /I&#x27;ve shown you <a href="#" title="design\/dashboard-layout\/mockup\.html" class="k-fl">mockup\.html<\/a>\./);
    // (elsewhere, a named file is as written)
    assert.doesNotMatch(renderToStaticMarkup(<Markdown text="see design/a.html" onLink={() => undefined} />), /<a /);
    const bridge = { host: () => new Promise(() => undefined) } as unknown as Parameters<typeof FileModal>[0]['bridge'];
    const modal = renderToStaticMarkup(<FileModal bridge={bridge} path="/work/project/design/dashboard-layout/mockup.html" cwd="/work/project" onClose={() => undefined} onFile={() => undefined} />);
    assert.match(modal, /<div class="k-fmodal"><div class="k-fbox" role="dialog" aria-label="mockup\.html"><div class="k-slide-grab" aria-hidden="true"><\/div><header class="k-fbar">/);
    assert.match(modal, /<b>mockup\.html<\/b><span class="k-fpath" title="[^"]+">design\/dashboard-layout<\/span>.*title="Open it elsewhere">⋯<\/button>.*title="Close \(Esc\)">✕<\/button><\/header>/);
  });

  test('the unified Model, effort and memory panel renders model radio rows, full-width Effort segmented control, Thinking switch, agent selector, memory bar and Start fresh (desktop popover & mobile bottom sheet)', () => {
    const none = undefined as unknown as Parameters<typeof Composer>[0]['bridge'];
    const options = [
      { id: 'mode', category: 'other', label: 'Agent', current: 'default', values: [{ id: 'default', label: 'Default' }, { id: 'web-fetch', label: 'web-fetch' }] },
      { id: 'fast', category: 'other', label: 'Fast mode', current: 'off', values: [{ id: 'on', label: 'On' }, { id: 'off', label: 'Off' }] },
      { id: 'effort', category: 'effort', label: 'Effort', current: 'medium', values: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }] },
      { id: 'model', category: 'model', label: 'Model', current: 'fable', values: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }] },
    ] as Parameters<typeof Composer>[0]['options'];
    const desktop = renderToStaticMarkup(<Composer bridge={none} cwd="/work" agent="Lead" tool="Claude Code" status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }} options={options} memory={62} startOptionsOpen initialDraft="" onDraft={() => undefined} onSend={() => undefined} onStop={() => undefined} onContinue={() => undefined} onResume={() => undefined} onOption={() => undefined} onFresh={() => undefined} />);
    assert.match(desktop, /<div class="k-pop k-mpop" role="dialog" aria-label="Model, effort and memory"><div class="k-mp"><div class="k-opts-head"><span class="k-av" aria-hidden="true">L<\/span><b>Lead<\/b><span>on Claude Code<\/span><\/div>/);
    const labels = [...desktop.matchAll(/<div class="k-mp-lbl">([^<]+)<\/div>/g)].map((match) => match[1]);
    assert.deepEqual(labels, ['Model', 'Effort', 'Memory']);
    assert.match(desktop, /<button type="button" class="k-mrow" role="radio" aria-checked="true"><span class="k-rad" aria-hidden="true"><\/span><span class="k-mrow-t"><b>Fable 5\.2<\/b><\/span><\/button>/);
    assert.match(desktop, /<span class="k-seg k-seg-full" role="group" aria-label="Effort">.*<button type="button" aria-pressed="true">Medium<\/button>/);
    assert.match(desktop, /role="switch" class="k-switch" aria-checked="false" aria-label="Fast mode"/);
    assert.match(desktop, /<span class="k-opt-name">Agent<\/span>/);
    // Mobile (<900px / narrow: true): renders inside a SlideOver bottom sheet
    const mobile = renderToStaticMarkup(<Composer bridge={none} cwd="/work" agent="Lead" tool="Claude Code" status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }} options={options} memory={62} narrow startOptionsOpen initialDraft="" onDraft={() => undefined} onSend={() => undefined} onStop={() => undefined} onContinue={() => undefined} onResume={() => undefined} onOption={() => undefined} onFresh={() => undefined} />);
    assert.match(mobile, /<aside class="k-slide k-slide-auto k-sheet" role="dialog" aria-label="Model, effort and memory">/);
    assert.doesNotMatch(mobile, /class="k-pop k-mpop"/);
  });

  test('Earlier chats: newest first, a row its name and when and nothing else, whatever its chat is doing', () => {
    const now = new Date(2026, 10, 27, 15, 0).getTime();
    const row = (id: string, title: string, at: number, state: 'needs' | 'work' | 'done' | 'open') => ({ id, title, agent: 'Lead', at, slice: undefined, state });
    const html = renderToStaticMarkup(<EarlierChats rows={[row('a', 'Pose Editor Issues', now - 60_000, 'needs'), row('b', 'Are the two active slice builds stuck?', new Date(2026, 10, 22, 18, 54).getTime(), 'open'), row('c', 'Diagnose the frontend', now - 120_000, 'work')]} onPick={() => undefined} now={now} old={0} onDeleteOld={() => undefined} />);
    assert.match(html, /<b>Are the two active slice builds stuck\?<\/b><span class="k-ci-at">22 Nov<\/span><\/button>/);
    // (what a chat is doing is said in Needs you and Working now: a row has no state)
    assert.equal((html.match(/<button type="button" class="k-ci"><span class="k-ci-dot" aria-hidden="true"><\/span><b>/g) ?? []).length, 3);
    assert.doesNotMatch(html, /asks you|is working|k-ci-sub|k-cl-old/);
  });
});
