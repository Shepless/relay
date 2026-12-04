import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import { rememberedSession } from '../bridge';
import { Markdown, lexing, tokensOf } from '../Markdown';
import { JobStrip, NowStrip, SHOWN, StartForm, latest } from './ChatView';
import { NOT_RECALLING, recallStep } from './recall';
import { factsOf, fingerprintOf } from '../failures';
import { Composer, PASTE_FOLD_CHARS, PASTE_FOLD_LINES, shouldFoldPaste, toolChoices } from './Composer';
import { problemOf } from '../feedback';
import { droppedPaths, fileLink } from '../links';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { JobView } from '../../../src/shared/contracts/jobView';
import { Previews, QuestionCard, Steps, TurnView, flowOf, opensAsPage, pagesIn, parseMail, stepTitle, type ItemActions, shortIds } from './Items';
import { buildTranscript, builtSlice, chatStatus, exchangesOf, folderOf, keptHelping, readHelping, replyText, shownFile, stepOf, took, withOpenQuestionsLast, withoutSummary, workCounts, type Helping } from './model';
import { ExchangeView, Lightbox, noticeSaid, routeSaid, sameExchange, unsaid } from './Exchange';
import { mergeTranscript } from './transcript';
import { HelpersPillView, PILL_ROWS, helpersPill, markAllOpened, markOpened, openedHelpers, pillList, pillRows, pillSaid } from './HelpersPill';
import { slimItem } from '../../../src/shared/slim';
import { titleFrom, titleFromSummary } from '../../../src/shared/title';
import { EarlierChats, FileModal } from '../shell/Sections';
import { ProjectPage } from '../shell/Project';
import { homeActions, type HomeAction } from '../shell/Home';
import { entriesOf } from '../shell/model';
import { ChatCard, SlideOver, memoryPercent } from '../kit';
import { reconnectDelayMs, tagSendRequest } from '../webClient';
import { DECK_START, Deck, KEPT, deckBack, deckGo, deckKeptKey, deckNext, deckPick, deckSent, hasOverlay, type DeckState } from './Deck';
import { UploadTray } from './UploadTray';
import { formatBytes, safeAcceptAttr } from '../uploads';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';

/** Fixed journal fixtures: what the runtime would hand the chat. */
let ordinal = 0;
const item = (kind: Item['kind'], turnId: string | null, payload: Record<string, unknown>, more: Partial<Item> = {}): Item => ({
  sessionId: 's1',
  itemId: `i${++ordinal}`,
  turnId,
  ordinal,
  revision: 1,
  kind,
  payload,
  hidden: false,
  createdAt: 0,
  updatedAt: 0,
  ...more,
});
const turn = (id: string, n: number, source: Turn['source'], state: Turn['state']): Turn => ({
  id,
  sessionId: 's1',
  ordinal: n,
  source,
  state,
  stopReason: null,
  createdAt: 0,
  startedAt: 0,
  endedAt: null,
  treeBefore: null,
  treeAfter: null,
});
const session = (state: Session['state']): Session => ({
  id: 's1',
  agentName: 'Lead',
  runnerKind: 'generic',
  runnerSessionId: 'r1',
  worktreeId: null,
  parentSessionId: null,
  dispatchId: null,
  state,
  cwd: '/work/project',
  runner: null,
  baseTree: null,
  createdAt: 0,
  updatedAt: 0,
  doneAt: null,
});
const actions: ItemActions = { cwd: '/work/project', openLink: () => undefined, openFile: () => undefined, openDiff: () => undefined, answer: () => undefined };
const count = (html: string, piece: string) => html.split(piece).length - 1;

suite('Chat rendering from journal fixtures', () => {
  setup(() => {
    ordinal = 0;
  });

  test('items are grouped by turn; queued turns come last; hidden items are left out', () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'queued'), turn('t3', 3, 'mail', 'running')];
    const items = [
      item('user_message', 't1', { text: 'first' }),
      item('user_message', 't2', { text: 'typed while busy' }),
      item('assistant_message', 't1', { text: 'answer' }),
      item('assistant_message', 't1', { text: '' }, { hidden: true }),
      item('summary', 't1', { text: 'Requested → Done\n- first → answered' }),
      item('edits', 't1', { files: [{ path: 'a.ts', status: 'modified', added: 2, removed: 1 }] }),
      item('notice', null, { noticeKind: 'context_not_restored' }),
      item('user_message', 't3', { text: 'report', source: 'mail', from: 'Coder' }),
      item('tool_call', 't3', { callId: 'c1', title: 'Read', state: 'running' }),
    ];
    const blocks = buildTranscript(turns, items);
    assert.deepEqual(
      blocks.map((block) => [block.turn?.id ?? null, block.opening?.payload.text ?? null, block.entries.map((entry) => entry.kind), !!block.summary, block.edits.length]),
      [
        ['t1', 'first', ['assistant_message'], true, 1],
        [null, null, ['notice'], false, 0],
        ['t3', 'report', ['tool_call'], false, 0],
        ['t2', 'typed while busy', [], false, 0],
      ],
    );
    assert.deepEqual(chatStatus(session('working'), turns, items), { busy: true, queued: 1, openQuestions: 0, held: false, needsResume: false, closed: false });
    assert.deepEqual(chatStatus(session('idle'), [turns[0], turns[1]], items), { busy: false, queued: 1, openQuestions: 0, held: true, needsResume: false, closed: false });
    assert.equal(chatStatus(session('interrupted'), [turns[1]], items).needsResume, true);
    // A closed agent (the chat marked done, or idle a while) needs no Resume: a message starts it again
    assert.deepEqual([chatStatus(session('stopped'), [turns[0]], items).needsResume, chatStatus(session('stopped'), [turns[0]], items).closed], [false, true]);
  });

  test('Preview buttons for anything that can be looked at: pages, PDFs, pictures and videos, not code', () => {
    assert.deepEqual(pagesIn('Wrote [the report](file:///w/out/report.pdf), docs/shot.png, a clip at media/demo.mp4, and src/app.ts.'), ['/w/out/report.pdf', 'docs/shot.png', 'media/demo.mp4']);
  });

  test('file links are read one way everywhere: paths, file:// links, a line on the end, Windows drives; web links and anchors are not files', () => {
    assert.deepEqual(
      [fileLink('src/a.ts'), fileLink('file:///w/a%20b.md#L12'), fileLink('src/a.ts:40'), fileLink('file:///C:/w/x.md'), fileLink('docs/50%_report.html#12'), fileLink('https://x.test/a'), fileLink('#top'), fileLink('mailto:a@b.c')],
      [{ path: 'src/a.ts' }, { path: '/w/a b.md', line: 12 }, { path: 'src/a.ts', line: 40 }, { path: 'C:/w/x.md' }, { path: 'docs/50%_report.html', line: 12 }, undefined, undefined, undefined],
    );
  });

  test('a link with a bare % does not break the chat: the page it names is still found', () => {
    assert.deepEqual(pagesIn('See [the report](coverage/50%_report.html) and [this](docs/a%20b.html).'), ['coverage/50%_report.html', 'docs/a b.html']);
  });

  test('a markdown file an agent changed opens as the page it makes; code, and a deleted note, open as the diff', () => {
    assert.deepEqual(
      [opensAsPage({ path: '.relay/knowledge/maths/notes.md', status: 'modified' }), opensAsPage({ path: 'README.markdown', status: 'added' }), opensAsPage({ path: 'src/a.ts', status: 'modified' }), opensAsPage({ path: 'old.md', status: 'deleted' })],
      [true, true, false, false],
    );
  });

  test('attaching: a button on the message box, the files on the message that carried them, and paths read from a drop', () => {
    const none = undefined as unknown as Parameters<typeof Composer>[0]['bridge'];
    const html = renderToStaticMarkup(<Composer bridge={none} cwd="/work" status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }} options={[]} initialDraft="" onDraft={() => undefined} onSend={() => undefined} onStop={() => undefined} onContinue={() => undefined} onResume={() => undefined} onOption={() => undefined} />);
    assert.match(html, /<button type="button" class="k-ghost k-cp-ic" aria-label="Attach files" title="Attach files or pictures[^"]*"><svg/);
    const [block] = buildTranscript([turn('t1', 1, 'user', 'ended')], [item('user_message', 't1', { text: 'Read this', files: [{ path: '/work/brief.pdf', name: 'brief.pdf' }] })]);
    assert.match(renderToStaticMarkup(<TurnView block={block} actions={actions} />), /<div class="opening-files"><button type="button" class="composer-file" title="\/work\/brief\.pdf"><span class="codicon codicon-file" aria-hidden="true"><\/span><span class="name">brief\.pdf<\/span><\/button><\/div>/);
    assert.deepEqual(droppedPaths('file:///Users/me/a%20b.pdf\r\nhttps://example.com/x\nfile:///c:/w/x.md\n'), ['/Users/me/a b.pdf', 'c:/w/x.md']);
  });

  test('whatever is sent in sits on the right and looks the same, whoever sent it; what comes back runs down one line', () => {
    const draw = (payload: Record<string, unknown>, more: Partial<ItemActions> = {}) => {
      const [block] = buildTranscript([turn('t1', 1, 'mail', 'ended')], [item('user_message', 't1', payload), item('assistant_message', 't1', { text: 'Thanks.' })]);
      return renderToStaticMarkup(<TurnView block={block} actions={{ ...actions, agent: 'Lead', ...more }} />);
    };
    // The user's own message: their name, the time, the whole text, nothing folded
    const mine = draw({ text: 'Add a parser.\nKeep it small.' });
    assert.match(mine, /<div class="opening opening-user"><div class="in-head"><span class="in-name">You<\/span><span class="tl-time">[^<]+<\/span><\/div><div class="opening-text">Add a parser\.\nKeep it small\.<\/div><\/div>/);
    // A report back from a helper: the same message, under the helper's name, its first line shown and the rest one click away
    const back = draw({ text: '[worker_done] Coder finished: Add the parser\n\nIt is **done**.\n- a.ts', source: 'mail', from: 'Coder' });
    assert.match(back, /<div class="opening opening-mail"><div class="in-head"><span class="in-name">Coder<\/span><span class="in-what">reported back<\/span><span class="tl-time">[^<]+<\/span><\/div><div class="opening-text">Coder finished: Add the parser<\/div><details class="k-fold in-more"><summary><b>The full message<\/b><\/summary><div class="in-body"><div class="md"><p>It is <strong>done<\/strong>\.<\/p>/);
    assert.equal(back.includes('[worker_done]'), false);
    // Then the agent that received it speaks: a speech bubble, its name, and what it said, on the line
    assert.match(back, /<div class="tl"><div class="tl-row tl-say"><span class="tl-mark say" aria-hidden="true" data-i="[A-Z]"><\/span><span class="tl-name">Lead<\/span><\/div><div class="message">/);
    assert.match(draw({ text: '[question] Question about: build it\n\nTabs or spaces?', source: 'mail', from: 'Coder' }), /<span class="in-name">Coder<\/span><span class="in-what">has a question<\/span>/);
    assert.match(draw({ text: '[escalation] Coder was interrupted: x\n\nThe window closed.', source: 'mail', from: 'Relay' }), /<div class="opening opening-mail alert">.*<span class="in-name">Relay<\/span><span class="in-what">needs your attention<\/span>/);
    // In the helper's own chat, the task it was given reads the same way, from whoever gave it
    assert.match(draw({ text: 'Add the parser\n\nWrite a.ts', source: 'dispatch', from: 'Lead' }, { agent: 'Coder' }), /<span class="in-name">Lead<\/span><span class="in-what">gave it this task<\/span>.*<div class="opening-text">Add the parser<\/div><details class="k-fold in-more">.*Write a\.ts/);
    // What Relay sends on the user's behalf (a build started from the Plan tab) is a message like any other
    const relay = draw({ text: 'Build the roadmap slice specified in .relay/milestones/M1/02.md.\nRead the spec first. A run for it already exists (run: 70f3ab26-05f6-4045-979a-1b6f85a3c519).', source: 'system' });
    assert.match(relay, /<div class="opening opening-system"><div class="in-head"><span class="in-name">Relay<\/span>.*<div class="opening-text">Build the roadmap slice specified in \.relay\/milestones\/M1\/02\.md\.<\/div><details class="k-fold in-more">/);
    // A plain message with no kind still reads
    assert.match(draw({ text: 'Task 4 is done.', source: 'mail', from: 'Coder' }), /<span class="in-name">Coder<\/span><span class="tl-time">[^<]+<\/span><\/div><div class="opening-text">Task 4 is done\.<\/div><\/div>/);
    assert.deepEqual(parseMail('[answer] Re: x\n\nSpaces.\nAlways.'), { kind: 'answer', subject: 'Re: x', body: 'Spaces.\nAlways.' });
    // Long ids an agent quotes are cut short; one inside a path is left whole so the path still opens
    assert.equal(shortIds('started loop cd066b73-a5a9-41a0-bb34-c1e95085110c on run `70f3ab26-05f6-4045-979a-1b6f85a3c519`; see .relay/runs/70f3ab26-05f6-4045-979a-1b6f85a3c519/report.md'), 'started loop cd066b73… on run `70f3ab26…`; see .relay/runs/70f3ab26-05f6-4045-979a-1b6f85a3c519/report.md');
  });

  test('steps that follow each other are one quiet line, in plain words; opened, each is a row', () => {
    const steps = [
      item('tool_call', 't1', { callId: 'a', title: 'ToolSearch', state: 'completed' }),
      item('tool_call', 't1', { callId: 'b', title: 'mcp__relay__run_create', state: 'completed' }),
      item('tool_call', 't1', { callId: 'c', title: 'mcp__relay__task_create', state: 'completed', rawInput: { title: 'Mock up the UI' } }),
      item('tool_call', 't1', { callId: 'd', title: 'mcp__relay__worker_start', state: 'completed', rawInput: { agent: 'UIDesigner' } }),
    ];
    assert.deepEqual(steps.map(stepTitle), ['Looked up its tools', 'Started a job', 'Wrote up a task: Mock up the UI', 'Handed the task to UIDesigner']);
    assert.deepEqual([stepTitle(item('tool_call', 't1', { title: 'Edit src/a.ts' })), stepTitle(item('tool_call', 't1', { title: 'relay.report_done' })), stepTitle(item('tool_call', 't1', { title: 'mcp__relay__brand_new' }))], ['Edit src/a.ts', 'Reported back', 'mcp__relay__brand_new']);
    const said = item('assistant_message', 't1', { text: 'On it.' });
    const later = item('tool_call', 't1', { callId: 'e', title: 'Read a.ts', state: 'running' });
    assert.deepEqual(flowOf([...steps, said, later]).map((part) => (part.kind === 'steps' ? part.items.length : part.item.kind)), [4, 'assistant_message', 1]);
    const done = renderToStaticMarkup(<Steps items={steps} actions={actions} />);
    assert.match(done, /^<details class="steps"><summary><span class="codicon codicon-check" aria-hidden="true"><\/span><span class="steps-now">4 steps<\/span><span class="steps-last">Handed the task to UIDesigner<\/span><\/summary>/);
    assert.equal(count(done, 'class="tool '), 4);
    assert.equal(done.includes('mcp__'), false);
    // While it works, the line says what it is doing now
    const working = renderToStaticMarkup(<Steps items={[...steps, later]} actions={actions} />);
    assert.match(working, /^<details class="steps running"><summary><span class="relay-mark" aria-hidden="true">.*<span class="steps-now">Read a\.ts<\/span><\/summary>/);
    assert.match(renderToStaticMarkup(<Steps items={[item('tool_call', 't1', { title: 'Run npm test', state: 'failed' })]} actions={actions} />), /<details class="steps has-failed">.*codicon-warning.*<span class="steps-now">Run npm test<\/span><span class="steps-failed">1 did not work<\/span>/);
  });

  test('a page an agent made can be looked at from the chat: where it reports back, in the summary, and among the changed files', () => {
    assert.deepEqual(pagesIn('Wrote `design/calculator/mockup.html` and design/calculator/spec.md. See also ./a.htm, /abs/path/b.html and https://example.com/index.html. Again: design/calculator/mockup.html.'), ['design/calculator/mockup.html', './a.htm', '/abs/path/b.html']);
    assert.deepEqual(pagesIn('No pages here: html, x.htmlx, notes.md'), []);
    // A link that says where the page is: that path, not the short name it shows
    assert.deepEqual(pagesIn('Reviewed [calculator.js](file:///Users/me/proj/calculator/calculator.js), [index.html](file:///Users/me/proj/calculator/index.html) and [b](design/a%20b.html#top).'), ['/Users/me/proj/calculator/index.html', 'design/a b.html']);
    assert.deepEqual(pagesIn('See [index.html](calculator/index.html).'), ['calculator/index.html']);
    assert.deepEqual(pagesIn('Open https://example.com/page.html'), []);
    const seen: string[] = [];
    const can = { ...actions, agent: 'Lead', preview: (page: string) => void seen.push(page) };
    assert.match(renderToStaticMarkup(<Previews pages={['design/calculator/mockup.html']} actions={can} />), /<div class="previews"><button type="button" class="k-btn k-btn-quiet" title="Show design\/calculator\/mockup\.html as a page">.*Preview calculator\/mockup\.html<\/button><\/div>/);
    assert.equal(renderToStaticMarkup(<Previews pages={['a.html']} actions={actions} />), '');
    // Where a helper reports back: the button is on show without opening the report
    const [back] = buildTranscript([turn('t1', 1, 'mail', 'ended')], [item('user_message', 't1', { text: '[worker_done] UIDesigner finished\n\nSee `design/calculator/mockup.html`.', source: 'mail', from: 'UIDesigner' })]);
    assert.match(renderToStaticMarkup(<TurnView block={back} actions={can} />), /<\/details><div class="previews"><button type="button" class="k-btn k-btn-quiet"/);
    // In the reply's summary, and under the files a reply changed
    const [told] = buildTranscript([turn('t2', 2, 'user', 'ended')], [item('user_message', 't2', { text: 'go' }), item('summary', 't2', { text: 'Mock-up at design/calculator/mockup.html' }), item('edits', 't2', { files: [{ path: 'design/calculator/mockup.html', status: 'added', added: 40, removed: 0 }, { path: 'old.html', status: 'deleted', added: 0, removed: 3 }, { path: 'a.ts', status: 'modified', added: 1, removed: 1 }] })]);
    const html = renderToStaticMarkup(<TurnView block={told} actions={can} />);
    assert.equal(count(html, 'class="k-btn k-btn-quiet"'), 2);
    assert.equal(html.includes('Preview old.html'), false);
  });

  test('the strip above the message box says who is working, or which helper waits for you; a question is never there', () => {
    const helper = (agent: string, more: Partial<WorkNode> = {}): WorkNode => ({ sessionId: agent.toLowerCase(), agent, headline: 'Review it', state: 'working', activity: 'Read a.ts', since: 0, reasons: [], result: null, dispatchId: 'd', startedAt: 0, endedAt: null, verdict: null, children: [], ...more });
    const strip = (props: Partial<Parameters<typeof NowStrip>[0]>) => renderToStaticMarkup(<NowStrip agent="Lead" busy={false} working={[]} needing={[]} tries="" onOpen={() => undefined} onStop={() => undefined} now={158_000} {...props} />);
    // (a question the agent asks is not here: it is in the chat itself, the last thing in its reply)
    assert.doesNotMatch(strip({ busy: true, working: [helper('Coder')] }), /asked:|now-question/);
    // A helper that is waiting for the user, then this agent working, then its helpers working
    assert.match(strip({ needing: [helper('Coder', { state: 'waiting', activity: 'Waiting for you: Run npm test?' })] }), /<b>Coder<\/b> is waiting for you: Run npm test\?<\/span>.*Open Coder&#x27;s chat/);
    assert.match(strip({ busy: true, working: [helper('Coder')] }), /<div class="now-strip" role="status">.*<b>Lead<\/b> is working<\/span><\/div>/);
    // (busy with the message box open: who is working, and no buttons of its own: the box has Stop and Interrupt)
    assert.doesNotMatch(strip({ busy: true }), /Redirect|Stop/);
    assert.match(strip({ busy: true, onRedirect: () => undefined, onStopSelf: () => undefined }), /Redirect.*Stop/);
    assert.match(strip({ working: [helper('Reviewer')], tries: 'try 1 of 3' }), /<b>Reviewer<\/b> is working<\/span><span class="hint">try 1 of 3 · 2m 38s · Read a\.ts<\/span>.*Open Reviewer&#x27;s chat<\/button><button type="button" class="k-btn">Stop<\/button>/);
    assert.match(strip({ working: [helper('Coder'), helper('Critic')] }), /<b>Coder and Critic<\/b> are working/);
    // Nothing to say: nothing shown
    assert.equal(strip({}), '');
  });

  test('the job at a glance sits under the title: each step in order, a later try after a turn back, and what it stands at', () => {
    const step = (id: string, agent: string, more: Partial<JobView['nodes'][number]> = {}): JobView['nodes'][number] => ({ id, kind: 'agent', agent, title: 'Add the parser', role: 'build', state: 'done', word: 'Built', tone: 'done', attempt: 1, loopId: 'l1', sessionId: id, startedAt: 0, endedAt: 1, activity: '', detail: { task: '', why: [], knowledge: [], tools: [], files: [], result: null, tests: null, problem: null }, ...more });
    const view: JobView = { runId: 'r1', title: 'Ship it', edges: [], timeline: [], nodes: [step('lead', 'Lead', { kind: 'lead', role: 'lead', word: 'In charge', tone: 'working' }), step('b1', 'Coder'), step('c1', 'Tests', { kind: 'tests', word: 'Failed (2)', tone: 'failed', sessionId: null }), step('b2', 'Coder', { attempt: 2, word: 'Fixed' }), step('r2', 'Reviewer', { attempt: 2, word: 'Reviewing', tone: 'working' })] };
    const html = renderToStaticMarkup(<JobStrip view={view} tries="try 2 of 3" onPick={() => undefined} />);
    assert.match(html, /<div class="job-strip" role="group" aria-label="The job at a glance"><span class="job-step-wrap"><button type="button" class="job-step" title="Lead: In charge"><span class="tl-mark say" aria-hidden="true"><\/span>Lead<\/button>/);
    assert.match(html, /<span class="job-join codicon codicon-arrow-right" aria-hidden="true"><\/span><button type="button" class="job-step was" title="Coder: Built"><span class="tl-mark st-done" aria-hidden="true"><\/span>Coder<\/button>.*<button type="button" class="job-step was" title="Tests: Failed \(2\)"><span class="tl-mark st-failed"/);
    assert.match(html, /<span class="job-join codicon codicon-arrow-right" aria-hidden="true" title="Sent back for another try"><\/span><button type="button" class="job-step" title="Coder: Fixed \(try 2\)">.*<button type="button" class="job-step" title="Reviewer: Reviewing \(try 2\)"><span class="tl-mark st-working" aria-hidden="true"><\/span>Reviewer<\/button><\/span><span class="job-tries">try 2 of 3<\/span>/);
    // (a later try is one more step to the right, joined by the same arrow: no arrow of its own turning back)
    assert.equal(count(html, 'job-back'), 0);
    assert.equal(count(html, 'Sent back for another try'), 1);
    // Working as tabs: the step being shown is marked, and only that one
    const tabs = renderToStaticMarkup(<JobStrip view={view} tries="" onPick={() => undefined} chosen={(node) => node.id === 'r2'} extra={<button type="button">open</button>} />);
    assert.match(tabs, /<button type="button" aria-pressed="true" class="job-step chosen" title="Reviewer: Reviewing \(try 2\)">/);
    assert.equal(count(tabs, 'chosen'), 1);
    assert.match(tabs, /<span class="spacer"><\/span><button type="button">open<\/button><\/div>$/);
  });

  test('the message box says who answers, and while an agent works, a way to interrupt it; a slash starts nothing (there are no workflows)', () => {
    const none = undefined as unknown as Parameters<typeof Composer>[0]['bridge'];
    const box = (more: Partial<Parameters<typeof Composer>[0]>) => renderToStaticMarkup(<Composer bridge={none} cwd="/work" status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }} options={[]} initialDraft="" onDraft={() => undefined} onSend={() => undefined} onStop={() => undefined} onContinue={() => undefined} onResume={() => undefined} onOption={() => undefined} {...more} />);
    const idle = box({ onInterrupt: () => undefined });
    // Approach B composer: compact 32px icon-only Send button when idle; while busy, stop square + Queue|Steer split button
    assert.match(box({ agent: 'Lead', tool: 'Claude Code' }), /placeholder="Message Lead"/);
    assert.deepEqual([idle.includes('Interrupt'), /class="k-cp-send"[^>]*aria-label="Send"/.test(idle)], [false, true]);
    const busy = box({ agent: 'Lead', status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }, onInterrupt: () => undefined });
    assert.match(busy, /placeholder="Message Lead: sent when it finishes"/);
    assert.match(busy, /<button type="button" class="k-stop" aria-label="Stop Lead" title="Stop Lead \(Esc\)"><i aria-hidden="true"><\/i><\/button><span class="k-menu k-split"><button type="button" class="k-btn k-btn-primary" disabled="" title="Sent when Lead finishes">Queue<\/button><button type="button" class="k-btn k-btn-primary k-split-arrow" aria-label="Queue or steer"/);
    assert.match(busy, /<b>Queue<\/b><kbd>↵<\/kbd><span>Sent when Lead finishes<\/span>.*<b>Steer<\/b><kbd>⌘↵<\/kbd><span>Lead stops what it is doing and reads this now<\/span>/);
    assert.ok(!busy.includes('sends it now'), 'the menu says the keys: no hint beside it');
    // (an AI tool that can be steered takes the message into the reply it is on: Steer says it does not stop)
    assert.match(box({ agent: 'Lead', steers: true, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }, onInterrupt: () => undefined }), /<b>Steer<\/b><kbd>⌘↵<\/kbd><span>Lead reads this now, without stopping<\/span>/);
    // Truncating model pill keeps the effort suffix intact when narrow
    assert.match(
      box({
        agent: 'Lead',
        tool: 'Claude Code',
        options: [
          { id: 'model', category: 'model', label: 'Model', current: 'fable', values: [{ id: 'fable', label: 'Fable 5.2' }] },
          { id: 'effort', category: 'effort', label: 'Effort', current: 'high', values: [{ id: 'high', label: 'High' }] },
        ],
      }),
      /<button type="button" class="k-cp-model" aria-haspopup="dialog" aria-expanded="false" title="Model, effort and memory"><span class="k-cpm-n">Fable 5\.2<\/span><span class="k-cpm-e">· High<\/span>/,
    );
  });

  test('the agent’s memory is a 16px ring beside the model pill, and opens unified Model, effort and memory with Start fresh; none when its AI tool says nothing', () => {
    const none = undefined as unknown as Parameters<typeof Composer>[0]['bridge'];
    const box = (more: Partial<Parameters<typeof Composer>[0]>) => renderToStaticMarkup(<Composer bridge={none} cwd="/work" agent="Lead" tool="Claude Code" status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }} options={[]} initialDraft="" onDraft={() => undefined} onSend={() => undefined} onStop={() => undefined} onContinue={() => undefined} onResume={() => undefined} onOption={() => undefined} onFresh={() => undefined} {...more} />);
    // (what the AI tool reports, as a percent; one that reports nothing, or nonsense, has no figure)
    assert.deepEqual([memoryPercent({ used: 62_000, size: 100_000 }), memoryPercent({ used: 5, size: 3 }), memoryPercent({ used: 1, size: 0 }), memoryPercent(undefined), memoryPercent({})], [62, 100, undefined, undefined, undefined]);
    const quiet = box({ memory: 18 });
    assert.match(quiet, /<button type="button" class="k-cp-mem" aria-haspopup="dialog" aria-expanded="false"[^>]*><svg class="k-ring" viewBox="0 0 20 20" role="img" aria-label="Lead’s memory: 18% used">.*?<\/svg><span class="k-cp-mem-l">18%<\/span><\/button>/);
    const opened = box({ memory: 18, startOptionsOpen: true });
    assert.match(opened, /<div class="k-pop k-mpop" role="dialog" aria-label="Model, effort and memory">/);
    assert.match(opened, /aria-label="Lead’s memory: 18% used"><i style="width:18%"><\/i><\/span><span class="k-mp-pct">18%<\/span>/);
    assert.match(opened, />What happens when it fills<\/span><\/button><div class="k-mp-actions"><button type="button" class="k-btn k-btn-sm"[^>]*>Start fresh<\/button>/);
    // needsResume keeps the textarea enabled (typing restarts it), along with AI tool picker and Start fresh
    const held = box({ status: { busy: false, queued: 0, openQuestions: 0, held: false, needsResume: true, closed: true }, tools: { current: 'claude', choices: [{ runner: 'claude', label: 'claude' }, { runner: 'codex', label: 'codex' }] } });
    assert.match(held, /This chat&#x27;s agent is not running\./);
    assert.match(held, /<textarea[^>]*placeholder="Message Lead: restarts it and sends"/);
    assert.match(held, /class="k-cp-model"[^>]*title="Model, effort and memory"/);
    assert.match(held, />Start fresh<\/button>/);
    assert.match(held, />Resume<\/button>/);
    // Huge paste folding threshold: >400 lines or >40 KB folds into an attached file
    assert.deepEqual(shouldFoldPaste('short\ntext'), { fold: false, lines: 2 });
    assert.deepEqual(shouldFoldPaste(Array.from({ length: PASTE_FOLD_LINES }, (_, i) => `line ${i}`).join('\n')), { fold: false, lines: PASTE_FOLD_LINES });
    assert.deepEqual(shouldFoldPaste(Array.from({ length: PASTE_FOLD_LINES + 1 }, (_, i) => `line ${i}`).join('\n')), { fold: true, lines: PASTE_FOLD_LINES + 1 });
    assert.equal(shouldFoldPaste('x'.repeat(PASTE_FOLD_CHARS + 1)).fold, true);
    assert.match(box({ memory: 74 }), /<button type="button" class="k-cp-mem" [^>]*><svg class="k-ring"/);
    assert.match(box({ memory: 77 }), /<button type="button" class="k-cp-mem k-cp-mem-warn" [^>]*><svg class="k-ring k-ring-needs"[^>]*aria-label="Lead’s memory: 77% used">/);
    assert.match(box({ memory: 92 }), /<button type="button" class="k-cp-mem k-cp-mem-bad" [^>]*><svg class="k-ring k-ring-bad"[^>]*aria-label="Lead’s memory: 92% used">/);
    // Another agent's chat: the same ring, in its name
    assert.match(box({ agent: 'Reviewer', memory: 9 }), /aria-label="Reviewer’s memory: 9% used"/);
    // An AI tool that does not report its memory: no meter, and no Start fresh
    assert.doesNotMatch(box({}), /memory|Start fresh|k-cp-mem/);
    // Mid-reply it cannot be started fresh: the button inside the panel waits disabled
    assert.match(box({ memory: 40, startOptionsOpen: true, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }), /<button type="button" class="k-btn k-btn-sm" disabled="" title="Lead starts again[^"]*">Start fresh<\/button>/);
  });

  test('where the agent was started fresh is one quiet line of Relay’s in the thread, the earlier messages still above it; one that could not be made says why', () => {
    const t2 = turn('t2', 2, 'user', 'ended');
    const before = [item('user_message', 't2', { text: 'M5 · 02 failed. What happened?' }), item('assistant_message', 't2', { text: 'Its tests failed on its second try.' })];
    const line = item('notice', null, { noticeKind: 'fresh_start', agent: 'Lead', by: 'relay' });
    const exchanges = exchangesOf(buildTranscript([t2], [...before, line]), null, stepTitle);
    assert.deepEqual(exchanges.map((exchange) => [!!exchange.fresh, exchange.answer.length, exchange.notes.length]), [[false, 1, 0], [true, 0, 0]]);
    assert.equal(renderToStaticMarkup(<ExchangeView exchange={exchanges[1]} actions={actions} agent="Lead" />), '<div class="k-fresh" role="separator"><span class="k-in k-in-relay"><i aria-hidden="true"></i><span>Lead started fresh here. It was given a summary of this conversation and of the project.</span></span></div>');
    // (in another agent's chat it is worded with that agent's name)
    assert.match(renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript([], [item('notice', null, { noticeKind: 'fresh_start', agent: 'Reviewer', by: 'owner' })]), null, stepTitle)[0]} actions={actions} agent="Reviewer" />), /<span>Reviewer started fresh here\. It was given a summary of this conversation and of the project\.<\/span>/);
    const failed = exchangesOf(buildTranscript([], [item('notice', null, { noticeKind: 'fresh_failed', agent: 'Lead', by: 'owner', text: 'it gave no hand-over note.' })]), null, stepTitle);
    assert.equal(renderToStaticMarkup(<ExchangeView exchange={failed[0]} actions={actions} agent="Lead" />), '<section class="k-ex"><div class="k-ev k-ev-bad"><i aria-hidden="true"></i><span>Lead could not be started fresh: it gave no hand-over note. Nothing was closed, and the conversation carries on as it was.</span></div></section>');
    // What Relay keeps unseen (the request for the hand-over note, and the note) is no part of the thread
    const unseen = exchangesOf(buildTranscript([t2, turn('t3', 3, 'system', 'ended')], [...before, item('user_message', 't3', { text: '[hand_over] …', source: 'system', from: 'Relay', handover: true }, { hidden: true }), item('assistant_message', 't3', { text: 'Decided: …' }, { hidden: true }), line]), null, stepTitle);
    assert.deepEqual(unseen.map((exchange) => exchange.turn?.id ?? 'fresh'), ['t2', 'fresh']);
  });

  test('a slice the agent started from the chat (slice_build) is a card in its reply, drawn by Relay\'s window; one refused is not', () => {
    const built = (state: string, slice = '.relay/milestones/M1/04-draft.md') => item('tool_call', 'b1', { title: 'mcp__relay__slice_build', state, rawInput: { slice } });
    assert.equal(builtSlice(built('completed')), '.relay/milestones/M1/04-draft.md');
    assert.equal(builtSlice(built('failed')), undefined);
    const [exchange] = exchangesOf(buildTranscript([turn('b1', 1, 'user', 'ended')], [item('user_message', 'b1', { text: 'keep what I type' }), built('completed'), item('assistant_message', 'b1', { text: 'It is being built now.' })]), null, stepTitle);
    assert.deepEqual(exchange.built, ['.relay/milestones/M1/04-draft.md']);
    const html = renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...actions, sliceCard: (specPath) => <i className="card">{specPath}</i> }} agent="Lead" />);
    assert.match(html, /<i class="card">\.relay\/milestones\/M1\/04-draft\.md<\/i>/);
  });

  test('a message the owner steered the agent with is where they sent it: the reply goes on under it as its answer, and the part before it has ended', () => {
    const items = [
      item('user_message', 't1', { text: 'Tick for 30 seconds' }),
      item('tool_call', 't1', { callId: 'c1', title: 'Tick once a second for 30 seconds', state: 'running' }),
      item('user_message', 't1', { text: 'add 2 and 2 together' }, { createdAt: 12000 }),
      item('assistant_message', 't1', { text: '2 + 2 = 4.' }),
      item('edits', 't1', { files: [] }),
      item('user_message', 't1', { text: 'not taken' }, { hidden: true }),
    ];
    const blocks = buildTranscript([{ ...turn('t1', 1, 'user', 'running'), startedAt: 1000 }], items);
    assert.deepEqual(
      blocks.map((block) => [block.opening?.payload.text, block.entries.map((entry) => entry.kind), block.turn?.state, block.turn?.endedAt ?? null]),
      [
        ['Tick for 30 seconds', ['tool_call'], 'ended', 12000],
        ['add 2 and 2 together', ['assistant_message'], 'running', null],
      ],
    );
    // (each is its own reply in the chat, with a key of its own)
    assert.deepEqual(exchangesOf(blocks, null, () => '').map((exchange) => exchange.key), ['t1', 't1:1']);
  });

  test('a notice Relay has no wording for is shown as it was written, never by its internal name', () => {
    const [block] = buildTranscript([], [item('notice', null, { noticeKind: 'no_git', text: 'This folder is not in git, so this job works in place.' })]);
    const html = renderToStaticMarkup(<TurnView block={block} actions={actions} />);
    assert.match(html, /<div class="notice notice-no_git">This folder is not in git, so this job works in place\.<\/div>/);
    assert.equal(html.includes('no_git:'), false);
  });

  test('one tool call item is one row, with its latest state', () => {
    const [block] = buildTranscript([turn('t1', 1, 'user', 'running')], [item('user_message', 't1', { text: 'go' }), item('tool_call', 't1', { callId: 'call-7', title: 'Run npm test\nsecond line', state: 'completed' }, { revision: 6 })]);
    const html = renderToStaticMarkup(<TurnView block={block} actions={actions} />);
    assert.equal(count(html, 'class="tool '), 1);
    assert.match(html, /data-call="call-7"/);
    assert.match(html, /<span class="tool-title">Run npm test<\/span><span class="tool-state">Done<\/span>/);
  });

  test('a file inside the folder is a link to open; one outside is a plain reference', () => {
    const [block] = buildTranscript(
      [turn('t1', 1, 'user', 'ended')],
      [item('tool_call', 't1', { callId: 'c', title: 'Edit', state: 'completed', locations: [{ path: '/work/project/src/a.ts', line: 12 }, { path: '/etc/hosts' }, { path: '/work/project-other/b.ts' }] })],
    );
    const html = renderToStaticMarkup(<TurnView block={block} actions={actions} />);
    assert.match(html, /<button type="button" class="file-ref">src\/a\.ts:12<\/button>/);
    assert.match(html, /<span class="file-ref file-ref-outside" title="Outside this chat&#x27;s folder">\/etc\/hosts<\/span>/);
    assert.match(html, /<span class="file-ref file-ref-outside"[^>]*>\/work\/project-other\/b\.ts<\/span>/);
    assert.equal(count(html, '<button type="button" class="file-ref"'), 1);
  });

  test('an open question shows its options; an answered one shows the answer and no buttons', () => {
    const question = { questionId: 'q1', questionKind: 'permission', title: 'Run npm test', options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }, { id: 'reject', label: 'Reject', kind: 'reject_once' }] };
    const open = renderToStaticMarkup(<TurnView block={buildTranscript([], [item('question', null, { ...question, state: 'open' })])[0]} actions={actions} />);
    assert.match(open, /<div class="question question-open" role="alert"><div class="question-head"><div class="k-label">Permission needed<\/div><\/div><div class="question-title">Run npm test<\/div>/);
    assert.match(open, /<button type="button" class="k-btn k-btn-primary k-btn-lg">Allow<\/button><button type="button" class="k-btn k-btn-lg">Reject<\/button>/);
    // What it asks is the last thing in its reply: after what it said and after its closing summary, whatever order they were written in
    const last = renderToStaticMarkup(<TurnView block={buildTranscript([turn('t9', 1, 'user', 'ended')], [item('question', 't9', { ...question, state: 'open' }), item('assistant_message', 't9', { text: 'Here is what I found.' }), item('summary', 't9', { text: 'Requested → Done\n- look into it → done' })])[0]} actions={actions} />);
    assert.ok(last.indexOf('Here is what I found.') < last.indexOf('What you asked for, and where it stands') && last.indexOf('What you asked for, and where it stands') < last.indexOf('class="question question-open"'), 'said, then the summary, then the question');
    // A question still open when something else arrives after it is moved to the end of the chat; one that is answered stays where it was asked
    const later = withOpenQuestionsLast(buildTranscript([turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'mail', 'ended')], [item('question', 't1', { ...question, state: 'open' }), item('assistant_message', 't2', { text: 'Noted.' })]));
    assert.deepEqual(later.map((block) => block.entries.map((entry) => entry.kind)), [[], ['assistant_message', 'question']]);
    const settled = withOpenQuestionsLast(buildTranscript([turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'mail', 'ended')], [item('question', 't1', { ...question, state: 'answered', answer: 'reject' }), item('assistant_message', 't2', { text: 'Noted.' })]));
    assert.deepEqual(settled.map((block) => block.entries.map((entry) => entry.kind)), [['question'], ['assistant_message']]);
    const answered = renderToStaticMarkup(<TurnView block={buildTranscript([], [item('question', null, { ...question, state: 'answered', answer: 'reject' })])[0]} actions={actions} />);
    assert.match(answered, /<div class="question-result">Answered: Reject<\/div>/);
    assert.equal(count(answered, '<button'), 0);
    // A card that guards something has no dismiss and no "reply in the chat" hint
    assert.equal(/Dismiss|reply in the chat/.test(open), false);
  });

  test('an agent\'s own question can be answered on the card, in the chat, or dismissed; one with no choices has a box to type in', () => {
    const draw = (payload: Record<string, unknown>) => renderToStaticMarkup(<TurnView block={buildTranscript([], [item('question', null, { questionId: 'q1', questionKind: 'text', origin: 'runtime', title: 'Which port?', options: [], state: 'open', ...payload })])[0]} actions={actions} />);
    const free = draw({});
    assert.match(free, /title="Dismiss this question"/);
    assert.match(free, /<textarea class="question-input" rows="2" placeholder="Type your answer" aria-label="Your answer"><\/textarea><button type="button" class="k-btn k-btn-primary k-btn-lg" disabled="">Answer<\/button><span class="hint">Or just reply in the chat below\.<\/span>/);
    const choice = draw({ questionKind: 'choice', options: [{ id: 'a', label: 'A' }] });
    assert.match(choice, /<button type="button" class="k-btn k-btn-primary k-btn-lg">A<\/button><span class="hint">Or reply in the chat below to set this aside\.<\/span>/);
    assert.equal(choice.includes('<textarea'), false);
    // A decision on a job is not the agent's to drop: no dismiss
    assert.equal(draw({ questionKind: 'choice', gateId: 'g1', options: [{ id: 'yes', label: 'yes' }] }).includes('Dismiss'), false);
    assert.match(draw({ state: 'answered', answer: 'use 8080', inChat: true }), /<div class="question-result">Answered in the chat<\/div>/);
    assert.match(draw({ state: 'answered', answer: '8080' }), /Answered: 8080/);
    assert.match(draw({ state: 'cancelled', inChat: true }), /Set aside: you replied in the chat instead/);
  });

  test('the summary is drawn whole, outside any fold, and edits list their counts', () => {
    const [block] = buildTranscript(
      [turn('t1', 1, 'user', 'stopped')],
      [
        item('user_message', 't1', { text: 'do it' }),
        item('reasoning', 't1', { text: 'hmm' }),
        item('summary', 't1', { text: '**Requested → Done**\n\n- do it → done' }),
        item('edits', 't1', { files: [{ path: 'src/a.ts', status: 'modified', added: 3, removed: 1 }, { path: 'pic.png', status: 'added', added: null, removed: null }] }),
      ],
    );
    const html = renderToStaticMarkup(<TurnView block={block} actions={actions} />);
    assert.match(html, /<details class="reasoning"><summary>Thinking<\/summary><div class="reasoning-text">hmm<\/div><\/details><div class="summary">/);
    // ("Requested → Done" is a checklist, the summary as written one click away)
    assert.match(html, /<div class="summary"><section class="k-box k-box-tight checklist"><div class="k-label"><span>What you asked for, and where it stands<\/span><\/div><div class="cl-row"><span class="mk mk-done"[^>]*>.*?<\/span><span class="cl-text"><div class="md"><p>do it → done<\/p><\/div><\/span><\/div><details class="k-fold"><summary><b>The summary as written<\/b><\/summary>/);
    assert.match(html, /<div class="k-label">2 files changed<\/div>/);
    // (each file is the kit's own row, as on the Git screen: its name, what changed, its folder under it)
    assert.match(html, /<div class="k-files"><button type="button" class="k-file"[^>]*><span class="codicon codicon-file" aria-hidden="true"><\/span><span class="k-file-name" title="src\/a\.ts">a\.ts<\/span><span class="k-delta"[^>]*><span class="k-delta-add">\+3<\/span><span class="k-delta-del">−1<\/span><\/span><span class="k-file-dir">src<\/span><\/button>/);
    assert.match(html, /<span class="codicon codicon-file-add" aria-hidden="true"><\/span><span class="k-file-name" title="pic\.png">pic\.png<\/span><span class="k-delta k-delta-none">binary<\/span><span class="k-file-dir">in the project folder<\/span>/);
    assert.match(html, /<div class="turn-end turn-end-stopped">Stopped<\/div>/);
  });

  test('a worker is nested under the turn that started it, folded, with its state, last result and a way to open its chat', () => {
    const [block] = buildTranscript(
      [turn('t1', 1, 'user', 'ended')],
      [item('user_message', 't1', { text: 'build it' }), item('notice', 't1', { noticeKind: 'worker', dispatchId: 'd1', workerSessionId: 'w1', agent: 'Coder', title: 'Add the parser' })],
    );
    const workers = new Map([['d1', { dispatchId: 'd1', title: 'Add the parser', agent: 'Coder', sessionId: 'w1', dispatchState: 'failed', sessionState: 'idle', lastResult: 'The tests do **not** pass.' }]]);
    const html = renderToStaticMarkup(<TurnView block={block} actions={{ ...actions, workers, openChat: () => undefined }} />);
    assert.match(html, /<details class="worker worker-failed"><summary><span class="dot dot-failed" aria-hidden="true"><\/span><span class="worker-agent">Coder<\/span><span class="worker-title">Add the parser<\/span><span class="tool-state">Failed<\/span><\/summary>/);
    assert.match(html, /<p>The tests do <strong>not<\/strong> pass\.<\/p>/);
    assert.match(html, /<button type="button" class="k-btn k-btn-quiet">Open its chat<\/button>/);
    // A failed worker never reads as done
    assert.equal(html.includes('Done'), false);
    const waiting = renderToStaticMarkup(<TurnView block={block} actions={{ ...actions, workers: new Map([['d1', { ...workers.get('d1')!, dispatchState: 'ready', sessionState: 'needs_user' }]]) }} />);
    assert.match(waiting, /class="worker worker-ready worker-needs-user"/);
    assert.match(waiting, /<span class="tool-state">Needs you<\/span>/);
  });


  test('Up and Down in the message box go back through what was said before, and come back to what was being typed', () => {
    const said = ['first', 'second\nline two', 'third'];
    const at = (n: number) => ({ start: n, end: n });
    // Up from what is being typed: the newest, with the typing kept; again: the one before
    const one = recallStep('ArrowUp', NOT_RECALLING, said, 'half typed', at(4));
    assert.deepEqual(one, { state: { at: 2, draft: 'half typed' }, text: 'third' });
    const two = recallStep('ArrowUp', one!.state, said, 'third', at(5));
    assert.deepEqual(two, { state: { at: 1, draft: 'half typed' }, text: 'second\nline two' });
    // In a message of several lines the arrows move the caret first: Up only from its first line, Down only from its last
    assert.equal(recallStep('ArrowUp', two!.state, said, 'second\nline two', at(15)), undefined);
    assert.equal(recallStep('ArrowDown', two!.state, said, 'second\nline two', at(3)), undefined);
    assert.deepEqual(recallStep('ArrowUp', two!.state, said, 'second\nline two', at(3))?.text, 'first');
    // Nothing older than the oldest; Down past the newest gives back what was being typed
    assert.equal(recallStep('ArrowUp', { at: 0, draft: '' }, said, 'first', at(0)), undefined);
    assert.deepEqual(recallStep('ArrowDown', two!.state, said, 'second\nline two', at(15)), { state: { at: 2, draft: 'half typed' }, text: 'third' });
    assert.deepEqual(recallStep('ArrowDown', one!.state, said, 'third', at(5)), { state: NOT_RECALLING, text: 'half typed' });
    // Down while typing, selected text, or nothing said yet: the key is left alone
    assert.equal(recallStep('ArrowDown', NOT_RECALLING, said, 'typing', at(6)), undefined);
    assert.equal(recallStep('ArrowUp', NOT_RECALLING, said, 'typing', { start: 0, end: 3 }), undefined);
    assert.equal(recallStep('ArrowUp', NOT_RECALLING, [], '', at(0)), undefined);
  });

  test('a block of code or a command has a Copy button', () => {
    const html = renderToStaticMarkup(<Markdown text={'Run this:\n\n```sh\nopen design/mockup.html\n```\n'} />);
    assert.match(html, /<div class="md-code"><pre data-lang="sh"><code>open design\/mockup\.html<\/code><\/pre><button type="button" class="k-btn k-btn-quiet k-btn-icon md-copy" aria-label="Copy" title="Copy"><span class="codicon codicon-copy" aria-hidden="true"><\/span><\/button><\/div>/);
  });

  test('a new chat is one screen: say what you want, see who starts, and go; a large box for the message, and nothing else to read', () => {
    const draw = (more: Partial<Parameters<typeof StartForm>[0]> = {}) =>
      renderToStaticMarkup(
        <StartForm
          agents={[{ name: 'Lead', runnerKind: 'claude', description: 'Plans the work', icon: 'compass', isDefault: true, runsOn: 'Claude Code · fable · medium' }, { name: 'Coder', runnerKind: 'claude', description: 'Writes code' }, { name: 'Claude Code', runnerKind: 'claude', plain: true }]}
          tiers={{ Lead: 'deep', Coder: null }}
          folders={[{ name: 'app', path: '/work/app' }]}
          agent="Lead"
          folder="/work/app"
          text=""
          starting={false}
          problem={undefined}
          onAgent={() => undefined}
          onFolder={() => undefined}
          onText={() => undefined}
          onStart={() => undefined}
          {...more}
        />,
      );
    const html = draw();
    assert.match(html, /<h1>What do you want to do\?<\/h1>/);
    assert.match(html, /placeholder="Describe the work\. Lead plans it and brings in the right agents\."/);
    assert.match(html, /<span class="hint">Starts with Lead, on the Deep tier<\/span>.*<button type="button" class="k-btn k-btn-primary k-btn-lg">Start without a message<\/button>/);
    // Agents and AI tools are separate groups; an agent's card says its tier, never its own model
    assert.match(html, /<h2>Start with an agent<\/h2>.*Lead.*<span class="start-agent-on">Deep tier<\/span>.*Coder.*<h2>Or chat with an AI tool directly<\/h2>.*class="start-agent plain">.*codicon-plug.*Claude Code/);
    // An agent brings its own model: nothing to pick. A plain chat with a tool lets the user pick model and effort
    assert.equal(html.includes('aria-label="Model"'), false);
    const plain = draw({ agent: 'Claude Code', offers: { models: [{ id: 'opus', label: 'Opus 5.5' }], efforts: ['low', 'high'] }, model: 'opus' });
    assert.match(plain, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Model" title="Model">.*?<ul class="k-select-list" role="listbox" aria-label="Model" hidden=""><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Its usual model<\/span><\/li><li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Opus 5\.5<\/span><\/li><\/ul><\/span><span class="k-select"><button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="How hard it thinks"[^>]*>.*?<ul class="k-select-list" role="listbox" aria-label="How hard it thinks" hidden=""><li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Its usual effort<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>low<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>high<\/span><\/li><\/ul><\/span>/);
    assert.equal(plain.includes('Starts with'), false);
    assert.match(html, /<button type="button" role="radio" aria-checked="true" class="start-agent selected">.*codicon-compass.*<span class="node-agent">Lead<\/span><span class="start-agent-desc">Plans the work<\/span>/);
    assert.match(html, /<button type="button" role="radio" aria-checked="false" class="start-agent">.*codicon-person.*Coder/);
    // (no line under a heading, and no list of recent chats: those are in the Chats list)
    assert.equal(/start-hint|Or carry on|hist-row/.test(html), false);
    assert.match(html, /<textarea rows="8"/);
    // One folder: nothing to choose. With a message, the button just says Start
    assert.equal(html.includes('k-select'), false);
    assert.match(draw({ text: 'Add a parser', agent: 'Coder' }), /placeholder="Tell Coder what you need\."[^>]*>Add a parser<\/textarea>.*class="k-btn k-btn-primary k-btn-lg">Start<\/button>/);
    assert.match(draw({ folders: [], folder: '' }), /Open a folder first.*<button type="button" class="k-btn k-btn-primary k-btn-lg" disabled="">/);
  });

  test('a tab that is hidden and shown again goes back to the chat it had', () => {
    // What VS Code hands back is whatever the view last saved for the tab
    assert.equal(rememberedSession({ sessionId: 's-42' }), 's-42');
    for (const nothing of [undefined, null, {}, { sessionId: '' }, { sessionId: 7 }, 'text']) {
      assert.equal(rememberedSession(nothing), undefined);
    }
  });

  test('markdown is drawn as elements: raw HTML stays text, images are never loaded, links do not navigate', () => {
    const html = renderToStaticMarkup(<Markdown text={'Hi <img src=x onerror=alert(1)> **bold** `a<b`\n\n<script>alert(1)</script>\n\n![logo](https://example.com/x.png) [site](https://example.com)\n\n```ts\nconst a = 1 < 2;\n```'} />);
    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes('<img'), false);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /<strong>bold<\/strong> <code>a&lt;b<\/code>/);
    assert.match(html, /\[logo\]/);
    assert.match(html, /<a href="#" title="https:\/\/example\.com">site<\/a>/);
    assert.match(html, /<pre data-lang="ts"><code>const a = 1 &lt; 2;<\/code><\/pre>/);
  });
  test('a chat of 5,000 entries is grouped and drawn in under 3 s; the chat itself draws only its latest replies', () => {
    assert.deepEqual([latest([1, 2, 3, 4], 2), latest([1, 2], 5), SHOWN], [[3, 4], [1, 2], 150]);
    let ordinal = 0;
    const turns: Turn[] = [];
    const items: Item[] = [];
    for (let index = 0; index < 1000; index++) {
      const id = `t${index}`;
      turns.push(turn(id, index + 1, 'user', 'ended'));
      items.push(item('user_message', id, { text: `Please do part ${index}.` }));
      for (let step = 0; step < 3; step++) {
        items.push(item('tool_call', id, { callId: `${id}-${step}`, title: `Read src/part-${index}-${step}.ts`, state: 'completed' }));
      }
      items.push(item('assistant_message', id, { text: `Part ${index} is **done**. ${'It reads well. '.repeat(20)}` }));
      ordinal += 5;
    }
    assert.equal(items.length, 5000);
    // (the processor time of this process, not the clock's: tests running side by side share the machine)
    const from = process.cpuUsage();
    const blocks = buildTranscript(turns, items);
    const html = renderToStaticMarkup(<>{blocks.map((block) => <TurnView key={block.turn?.id} block={block} actions={{ ...actions, agent: 'Lead' }} />)}</>);
    const used = process.cpuUsage(from);
    const ms = (used.user + used.system) / 1000;
    assert.equal(blocks.length, 1000);
    assert.ok(html.length > 0 && ordinal === 5000);
    assert.ok(ms < 3000, `drawing the chat took ${Math.round(ms)} ms`);
  });
  test('a screen that breaks leaves only facts that hold no content: the kind of error, where in Relay\'s code, and a fingerprint', () => {
    const error = new TypeError('cannot read the file /Users/someone/secret-plans.md');
    error.stack = 'TypeError: cannot read the file /Users/someone/secret-plans.md\n    at TurnView (webview://abc/media/app.js:2:31337)\n    at renderWithHooks (webview://abc/media/app.js:1:900)';
    const facts = factsOf(error);
    assert.deepEqual([facts.kind, facts.where, /^[0-9a-f]{8}$/.test(facts.fingerprint)], ['TypeError', 'app.js:2', true]);
    assert.equal(JSON.stringify(facts).includes('secret'), false);
    // The same message gives the same mark, a different one another
    assert.equal(factsOf(new TypeError('cannot read the file /Users/someone/secret-plans.md')).fingerprint, facts.fingerprint);
    assert.notEqual(fingerprintOf('a'), fingerprintOf('b'));
    assert.deepEqual([factsOf('a string').kind, factsOf(undefined).where], ['Error', 'unknown']);
  });

  test('a permission Relay allowed by itself is not a card; one it refused, and one waiting on the user, are', () => {
    const permission = (more: Record<string, unknown>) => item('question', 't1', { questionId: 'perm:1', questionKind: 'permission', title: 'git status', options: [{ id: 'allow-once', label: 'Yes', kind: 'allow_once' }, { id: 'reject', label: 'No', kind: 'reject_once' }], ...more });
    assert.equal(renderToStaticMarkup(<QuestionCard item={permission({ state: 'answered', answer: 'allow-once', automatic: true })} actions={actions} />), '');
    assert.match(renderToStaticMarkup(<QuestionCard item={permission({ state: 'answered', answer: 'reject', refused: 'read_only' })} actions={actions} />), /Refused by Relay: this agent is read only/);
    assert.match(renderToStaticMarkup(<QuestionCard item={permission({ state: 'open' })} actions={actions} />), /Permission needed.*git status.*>Yes<\/button>/);
    assert.match(renderToStaticMarkup(<QuestionCard item={permission({ state: 'answered', answer: 'allow-once' })} actions={actions} />), /Permission needed/, 'answered by the user: kept');
  });
});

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
    const team = { runners: ['Claude Code', 'Antigravity', 'Codex'], agents: [{ name: 'Lead', runsOn: 'Claude Code', model: 'fable', fallbacks: ['Antigravity/gemini-4-neon', 'Claude Code/opus'] }] };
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

suite('A chat draws only what changed (docs/plans/performance.md, items 9, 10)', () => {
  setup(() => {
    ordinal = 0;
  });

  test('an exchange whose items did not change is not drawn again when another one grows', () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'running')];
    const asked = item('user_message', 't1', { text: 'first' });
    const answered = item('assistant_message', 't1', { text: 'the first answer' });
    const second = item('user_message', 't2', { text: 'second' });
    const step = item('tool_call', 't2', { title: 'Run tests', toolKind: 'execute', state: 'running' });
    const before = exchangesOf(buildTranscript(turns, [asked, answered, second, step]), '/work/project', stepTitle);
    // (the reply under way grows: its step is written again, a thought arrives)
    const grown = exchangesOf(buildTranscript(turns, [asked, answered, second, { ...step, revision: 2, payload: { ...step.payload, state: 'completed' } }, item('reasoning', 't2', { text: 'thinking' })]), '/work/project', stepTitle);
    // (what React asks before drawing a memoised ExchangeView again is this very rule)
    assert.equal((ExchangeView as unknown as { compare: unknown }).compare, sameExchange);
    const props = (exchange: (typeof before)[number], more: Partial<ItemActions> = {}) => ({ exchange, actions: { ...actions, ...more }, agent: 'Lead', loopTitles: [] as string[] });
    // How many of the two would be drawn again: only the one that grew, though every object here is a new one
    const drawn = [0, 1].filter((index) => !sameExchange(props(before[index]), props(grown[index])));
    assert.deepEqual(drawn, [1]);
    assert.equal(before[0].sig, grown[0].sig);
    assert.notEqual(before[0], grown[0]);
    // Measured (docs/plans/performance.md): in a chat of 150 exchanges, one is drawn when the last one's reply grows
    const many = Array.from({ length: 150 }, (_, index) => ({ turn: turn(`m${index}`, index + 1, 'user', index === 149 ? 'running' : 'ended'), asked: item('user_message', `m${index}`, { text: `question ${index}` }), said: item('assistant_message', `m${index}`, { text: `answer ${index}` }) }));
    const long = (last: Item) => exchangesOf(buildTranscript(many.map((one) => one.turn), many.flatMap((one, index) => [one.asked, index === 149 ? last : one.said])), '/work/project', stepTitle);
    const [was, is] = [long(many[149].said), long({ ...many[149].said, revision: 2, payload: { text: 'answer 149, growing' } })];
    assert.deepEqual([was.length, was.filter((exchange, index) => !sameExchange(props(exchange), props(is[index]))).length], [150, 1]);
    // The turn ending draws its exchange again; so does another agent's name or another folder
    const ended = exchangesOf(buildTranscript([turns[0], { ...turns[1], state: 'ended', endedAt: 5 }], [asked, answered, second, step]), '/work/project', stepTitle);
    assert.equal(sameExchange(props(before[1]), props(ended[1])), false);
    assert.equal(sameExchange(props(before[0]), { ...props(grown[0]), agent: 'Coder' }), false);
    assert.equal(sameExchange(props(before[0]), props(grown[0], { cwd: '/elsewhere' })), false);
  });

  test("an exchange is drawn again for what it shows from outside its items: helpers' standing, a question moved, a slice's card", () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'ended')];
    const items = [item('user_message', 't1', { text: 'build it' }), item('notice', 't1', { noticeKind: 'worker', dispatchId: 'd1', agent: 'Coder', title: 'Build' }), item('user_message', 't2', { text: 'and then?' }), item('assistant_message', 't2', { text: 'done' })];
    const once = exchangesOf(buildTranscript(turns, items), null, stepTitle);
    const again = exchangesOf(buildTranscript(turns, items), null, stepTitle);
    const nodes = new Map();
    const props = (exchange: (typeof once)[number], more: Partial<Parameters<typeof sameExchange>[0]['actions']> = {}) => ({ exchange, actions: { ...actions, nodes, ...more }, agent: 'Lead' });
    // (its helper moved on: only the exchange that shows a helper is drawn again)
    assert.equal(sameExchange(props(once[0]), props(again[0])), true);
    assert.equal(sameExchange(props(once[0]), props(again[0], { nodes: new Map() })), false);
    assert.equal(sameExchange(props(once[1]), props(again[1], { nodes: new Map() })), true);
    // (a card of a slice it started: drawn again when the cards change, and only where there is one)
    const card = () => null;
    assert.equal(sameExchange(props(once[1], { sliceCard: card }), props(again[1], { sliceCard: () => null })), true);
    assert.equal(sameExchange(props({ ...once[1], built: ['a.md'] }, { sliceCard: card }), props({ ...again[1], built: ['a.md'] }, { sliceCard: () => null })), false);
    // (a question still open in the first exchange is shown in the last: both say so in their line)
    const open = exchangesOf(buildTranscript(turns, [...items.slice(0, 2), item('question', 't1', { questionId: 'q', title: 'Which?', state: 'open', options: [] }), ...items.slice(2)]), null, stepTitle);
    assert.equal(open[1].questions.length, 1);
    assert.notEqual(open[1].sig, once[1].sig);
  });

  test('a text is read into tokens once, however often it is drawn', () => {
    const text = `# Read once ${Math.random()}\n\nA paragraph with **bold** and a [link](https://example.com).`;
    const before = lexing.count;
    const first = renderToStaticMarkup(<Markdown text={text} />);
    const second = renderToStaticMarkup(<Markdown text={text} />);
    assert.equal(first, second);
    assert.equal(lexing.count, before + 1);
    assert.equal(tokensOf(text), tokensOf(text));
    assert.equal(lexing.count, before + 1);
    // (another text is read; the first is still kept)
    tokensOf(`${text} more`);
    tokensOf(text);
    assert.equal(lexing.count, before + 2);
    // Streaming replies bypass inserting intermediate prefixes into the LRU cache so cached completed messages are not evicted
    const countBeforeStream = lexing.count;
    for (let i = 0; i < 220; i++) {
      renderToStaticMarkup(<Markdown streaming text={`stream prefix ${i} ${text}`} />);
    }
    assert.equal(lexing.count, countBeforeStream + 220);
    tokensOf(text);
    assert.equal(lexing.count, countBeforeStream + 220, 'completed text was not evicted by streaming prefixes');
  });

  test("who helps in a chat is read in one go: no job asked for inside Relay's window, one change of state, none when nothing is new", async () => {
    const asked: string[] = [];
    const worker = { dispatchId: 'd1', taskId: 'k1', runId: 'r1', title: 'Build', agent: 'Coder', sessionId: 's2', dispatchState: 'running', taskState: 'running', sessionState: 'working', lastResult: null };
    const work = { runId: 'r1', root: { children: [] }, loops: [], asking: [] };
    const bridge = {
      request: async (name: string) => {
        asked.push(name);
        // (a new object each time, as every answer from the engine is)
        return name === 'session.workers' ? { ok: true, value: [{ ...worker }] } : name === 'session.work' ? { ok: true, value: JSON.parse(JSON.stringify(work)) } : { ok: true, value: { runId: 'r1', nodes: [] } };
      },
    } as unknown as Parameters<typeof readHelping>[0];
    const none: Helping = { workers: [], work: undefined, job: undefined };
    // Inside Relay's own window: the helpers and the work, and never the job
    const first = (await readHelping(bridge, 's1', false))(none);
    assert.deepEqual(asked.sort(), ['session.work', 'session.workers']);
    assert.equal(first.workers.length, 1);
    assert.equal(first.job, undefined);
    // Read again with nothing new: the very same state, so React draws nothing
    const second = (await readHelping(bridge, 's1', false))(first);
    assert.equal(second, first);
    // One thing changed: only that part is new
    const moved = keptHelping(first, { ...first, workers: [{ ...worker, dispatchState: 'done' }] });
    assert.notEqual(moved, first);
    assert.equal(moved.work, first.work);
    // A chat in a tab of its own draws the job's strip, so it asks for the job
    asked.length = 0;
    const tab = (await readHelping(bridge, 's1', true))(none);
    assert.deepEqual([...asked].sort(), ['job.view', 'session.work', 'session.workers']);
    assert.ok(tab.job);
    // What could not be read is kept as it was
    const failing = { request: async () => ({ ok: false, error: { code: 'internal', issues: [] } }) } as unknown as Parameters<typeof readHelping>[0];
    assert.equal((await readHelping(failing, 's1', true))(tab), tab);
  });
});

suite('An open chat reads only what changed (docs/plans/performance.md, item 9c and 9d)', () => {
  setup(() => {
    ordinal = 0;
  });
  const total = (items: Item[]) => ({ items: items.length, revisions: items.reduce((sum, one) => sum + one.revision, 0) });

  test('what was written since is put onto what is held: a changed item is the new one, the rest stay the same objects, and so does what is made from them', () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'running')];
    const all = [item('user_message', 't1', { text: 'first' }), item('assistant_message', 't1', { text: 'the first answer' }), item('user_message', 't2', { text: 'second' }), item('assistant_message', 't2', { text: 'The' }, { updatedAt: 5 })];
    const held = mergeTranscript(undefined, { session: session('working'), turns, items: all, draft: '', total: total(all) }, true);
    assert.ok(held);
    assert.deepEqual([held.items.length, held.newest], [4, 5]);
    // The reply grows, and a step arrives: the engine answers with those two only (new objects, as every answer is)
    const grown = { ...all[3], revision: 2, updatedAt: 9, payload: { text: 'The answer' } };
    const step = item('tool_call', 't2', { title: 'Run tests', state: 'running' }, { updatedAt: 9 });
    const now = [...all.slice(0, 3), grown, step];
    const next = mergeTranscript(held, { session: session('working'), turns: turns.map((one) => ({ ...one })), items: [{ ...grown }, { ...step }], draft: '', total: total(now) }, false);
    assert.ok(next);
    assert.deepEqual(next.items.map((one) => [one.itemId, one.revision]), now.map((one) => [one.itemId, one.revision]));
    assert.equal(next.items[3].payload.text, 'The answer');
    assert.equal(next.newest, 9);
    // Unchanged items, the turns and the session are the very objects held before
    assert.deepEqual([0, 1, 2].map((index) => next.items[index] === held.items[index]), [true, true, true]);
    assert.equal(next.turns, held.turns);
    assert.equal(next.session, held.session);
    // So the exchange made from them says what it said (it is not drawn again), and the one that grew does not
    const before = exchangesOf(buildTranscript(held.turns, held.items), null, stepTitle);
    const after = exchangesOf(buildTranscript(next.turns, next.items), null, stepTitle);
    assert.deepEqual([before[0].sig === after[0].sig, before[1].sig === after[1].sig], [true, false]);
    // An answer that says nothing new (the newest item again, as "at or since" gives it) changes nothing: the same state, no drawing
    assert.equal(mergeTranscript(next, { session: session('working'), turns: turns.map((one) => ({ ...one })), items: [{ ...grown }, { ...step }], draft: '', total: total(now) }, false), next);
    // A turn that ended is a new turn object; the others are kept
    const ended = mergeTranscript(next, { session: session('idle'), turns: [{ ...turns[0] }, { ...turns[1], state: 'ended', endedAt: 12 }], items: [], draft: '', total: total(now) }, false);
    assert.ok(ended);
    assert.deepEqual([ended.turns[0] === next.turns[0], ended.turns[1] === next.turns[1], ended.items === next.items, ended.session.state], [true, false, true, 'idle']);
  });

  test('a gap or a doubt reads the whole chat: what is held must add up to what the engine has', () => {
    const turns = [turn('t1', 1, 'user', 'running')];
    const all = [item('user_message', 't1', { text: 'first' }), item('assistant_message', 't1', { text: 'The' })];
    const held = mergeTranscript(undefined, { session: session('working'), turns, items: all, draft: '', total: total(all) }, true);
    assert.ok(held);
    // An item was written that the answer did not carry (a clock set back, say): 3 items there, 2 here
    assert.equal(mergeTranscript(held, { session: session('working'), turns, items: [], draft: '', total: { items: 3, revisions: 3 } }, false), undefined);
    // An item was written again and not carried: the revisions do not add up
    assert.equal(mergeTranscript(held, { session: session('working'), turns, items: [], draft: '', total: { items: 2, revisions: 3 } }, false), undefined);
    // Nothing held, or another chat's answer: never put together
    assert.equal(mergeTranscript(undefined, { session: session('working'), turns, items: [], draft: '', total: total(all) }, false), undefined);
    assert.equal(mergeTranscript(held, { session: { ...session('working'), id: 'other' }, turns, items: [], draft: '', total: total(all) }, false), undefined);
    // The whole chat, read again: it is the chat whatever was held, and what did not change is still the same object
    const grown = { ...all[1], revision: 2, updatedAt: 4, payload: { text: 'The answer' } };
    const more = item('reasoning', 't1', { text: 'thinking' });
    const whole = mergeTranscript(held, { session: session('working'), turns, items: [{ ...all[0] }, grown, more], draft: '', total: total([all[0], grown, more]) }, true);
    assert.ok(whole);
    assert.deepEqual(whole.items.map((one) => one.itemId), [all[0].itemId, grown.itemId, more.itemId]);
    assert.equal(whole.items[0], held.items[0]);
    assert.equal(whole.items[1], grown);
    // How the chat itself reads: a part first, and the whole when the part does not add up
    const asked: (number | undefined)[] = [];
    const read = (state: typeof held | undefined, answerFor: (after: number | undefined) => Parameters<typeof mergeTranscript>[1]) => {
      asked.push(state?.newest);
      return mergeTranscript(state, answerFor(state?.newest), !state) ?? (asked.push(undefined), mergeTranscript(state, answerFor(undefined), true));
    };
    const fallen = read(held, (after) => (after === undefined ? { session: session('working'), turns, items: [all[0], grown, more], draft: '', total: total([all[0], grown, more]) } : { session: session('working'), turns, items: [], draft: '', total: total([all[0], grown, more]) }));
    assert.deepEqual(asked, [0, undefined]);
    assert.equal(fallen?.items.length, 3);
  });

  test("steps asked for slim draw the same chat: the app's chat needs a step's one line, never what the tool was given in full or gave back", () => {
    const turns = [turn('t1', 1, 'user', 'ended')];
    const items = [
      item('user_message', 't1', { text: 'do it' }),
      item('tool_call', 't1', { title: 'Bash', toolKind: 'execute', state: 'completed', rawInput: { command: 'npm test', description: 'Run the tests' }, rawOutput: 'x'.repeat(5000), content: [{ type: 'text', text: 'y'.repeat(5000) }] }),
      item('tool_call', 't1', { title: 'File /work/project/src/a.ts', toolKind: 'edit', state: 'completed', locations: [{ path: '/work/project/src/a.ts' }], rawInput: { file_path: '/work/project/src/a.ts', old_string: 'a'.repeat(3000), new_string: 'b'.repeat(3000) } }),
      item('tool_call', 't1', { title: 'mcp__relay__knowledge_get', toolKind: 'other', state: 'completed', rawInput: { pack: 'backend' }, rawOutput: 'z'.repeat(5000) }),
      item('tool_call', 't1', { title: 'mcp__relay__show_file', toolKind: 'other', state: 'completed', rawInput: { path: '/work/project/design/mockup.html' } }),
      item('tool_call', 't1', { title: 'mcp__relay__slice_build', toolKind: 'other', state: 'completed', rawInput: { slice: '.relay/milestones/m/01-a.md' } }),
      item('tool_call', 't1', { title: 'mcp__relay__worker_start', toolKind: 'other', state: 'completed', rawInput: { agent: 'Coder', spec: 's'.repeat(3000) } }),
      item('tool_call', 't1', { title: 'mcp__relay__task_create', toolKind: 'other', state: 'running', rawInput: { title: 'Four-week grid', spec: 's'.repeat(3000) } }),
      item('reasoning', 't1', { text: 'thinking it over' }),
      item('assistant_message', 't1', { text: 'Done.' }),
    ];
    const slim = items.map(slimItem);
    const drawn = (list: Item[]) => exchangesOf(buildTranscript(turns, list), '/work/project', stepTitle).map((exchange) => ({ steps: exchange.steps, shown: exchange.shown, built: exchange.built, sig: exchange.sig, answer: exchange.answer.map((one) => one.payload.text) }));
    assert.deepEqual(drawn(slim), drawn(items));
    assert.equal(drawn(slim)[0].steps.length, 8);
    const html = (list: Item[]) => renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, list), '/work/project', stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.equal(html(slim), html(items));
    // (anything that is not a step is as it was: the very same object)
    assert.equal(slimItem(items[0]), items[0]);
    assert.ok(JSON.stringify(slim).length < JSON.stringify(items).length / 10);
  });
});

suite("The owner's message shows at once (docs/plans/performance.md, item 8)", () => {
  setup(() => {
    ordinal = 0;
  });

  test('a message waiting for its chat to start is in the chat, said to be waiting; it is not held for the owner to continue', () => {
    const turns = [turn('t1', 1, 'user', 'queued')];
    const items = [item('user_message', 't1', { text: 'build the grid' })];
    const html = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, items), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(html, /<div class="k-you k-you-queued">build the grid<span class="k-you-t k-you-wait"><span class="codicon codicon-clock" aria-hidden="true"><\/span>Waiting to send · sends when Lead finishes<\/span><\/div>/);
    assert.doesNotMatch(html, /k-reply|k-ev/);
    // With somewhere to take it back to: Edit and Cancel on the same line; Edit gives its text back to the box, Cancel only takes it back
    const taken: string[] = [];
    const withBack = { ...(actions as object), takeBack: (turnId: string, edit: boolean) => void taken.push(`${turnId}:${edit}`) } as never;
    const waiting = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, items), null, stepTitle)[0]} actions={withBack} agent="Lead" />);
    assert.match(waiting, /<span class="k-you-t k-you-wait"><span class="codicon codicon-clock" aria-hidden="true"><\/span>Waiting to send · sends when Lead finishes<button type="button" class="k-btn k-btn-quiet k-btn-sm">Edit<\/button><button type="button" class="k-btn k-btn-quiet k-btn-sm">Cancel<\/button><\/span><\/div>/);
    // Sent, it is the usual bubble in place, its time where the line was, and nothing to take back
    const sent = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript([turn('t1', 1, 'user', 'running')], items), null, stepTitle)[0]} actions={withBack} agent="Lead" />);
    assert.match(sent, /<div class="k-you">build the grid<span class="k-you-t">[^<]+<\/span><\/div>/);
    assert.doesNotMatch(sent, /k-you-queued|Edit<|Cancel<|Waiting to send/);
    // (starting: the message goes by itself when the agent is live; nothing asks the owner to continue)
    assert.deepEqual([chatStatus(session('starting'), turns, items).held, chatStatus(session('starting'), turns, items).queued], [false, 1]);
    // (an agent that is live with a message held, after a stop: that one is the owner's to continue, as before)
    assert.equal(chatStatus(session('idle'), turns, items).held, true);
  });

  test('a start that failed is said on the waiting message, with what was tried and that the message is kept; signing in is offered there', () => {
    const turns = [turn('t1', 1, 'user', 'queued')];
    const asked = item('user_message', 't1', { text: 'build the grid' });
    const failed = item('notice', 't1', { noticeKind: 'runner_start_failed', text: 'spawn claude-code-acp ENOENT.', unsent: true, tried: 2 });
    const html = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, [asked, failed]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(html, /Waiting to send · sends when Lead finishes<\/span><\/div><div class="k-ev k-ev-bad"><i aria-hidden="true"><\/i><span>Relay tried twice to start this chat&#x27;s AI tool and it did not start: spawn claude-code-acp ENOENT\. Your message is kept: it is sent when the chat&#x27;s agent is started again\.<\/span><\/div>/);
    assert.doesNotMatch(html, /Retry|Try again/);
    assert.equal(noticeSaid(item('notice', 't1', { noticeKind: 'resume_busy', unsent: true, tried: 1 })), "Relay tried once to start this chat's AI tool and it did not start: its earlier conversation is still in use by its AI tool. Your message is kept: it is sent when the chat's agent is started again.");
    // (the same notice with no message waiting is said as it always was)
    assert.equal(noticeSaid(item('notice', null, { noticeKind: 'runner_start_failed', text: 'no such tool' })), "The agent's AI tool could not be started: no such tool");
    // Its AI tool needs a sign-in first: the ways to sign in, under the message
    const signIn = item('notice', 't1', { noticeKind: 'sign_in_needed', methods: [{ id: 'login', name: 'Log in with your account' }], unsent: true });
    const asks = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, [asked, signIn]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(asks, /Waiting to send · sends when Lead finishes<\/span><\/div><div class="k-ask" role="group" aria-label="Sign in needed">.*<span>Log in with your account<\/span>/);
    // A notice that is not about this message's start is not drawn under a waiting message (as before)
    const other = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, [asked, item('notice', 't1', { noticeKind: 'runner_exited' })]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.doesNotMatch(other, /k-ev|k-ask/);
  });
});

suite('The foot of a reply: the links Relay adds, and Copy reply (question-cards.html, C)', () => {
  const t1 = turn('t1', 1, 'user', 'ended');
  const actions = { cwd: null, openLink: () => undefined, openFile: () => undefined, openDiff: () => undefined, answer: () => undefined } as never;
  const two = [
    item('user_message', 't1', { text: 'go' }),
    item('assistant_message', 't1', { text: 'Slice 19 is building now.\n\n```ts\nconst x = 1;\n```' }),
    item('tool_call', 't1', { title: 'mcp__relay__slice_build', state: 'completed', rawInput: { slice: '.relay/milestones/M1/19-presence.md' } }),
    item('assistant_message', 't1', { text: '## Next\n\n- Release Safety fixes' }),
    item('notice', 't1', { noticeKind: 'touched', touched: [{ kind: 'slice', specPath: '.relay/milestones/M1/19-presence.md' }] }),
  ];

  test('the text Copy reply copies is every part of the agent\'s message in the turn, as written, in order: never its steps, links or the line on what changed', () => {
    const [exchange] = exchangesOf(buildTranscript([t1], two), null, stepTitle);
    assert.equal(replyText(exchange), 'Slice 19 is building now.\n\n```ts\nconst x = 1;\n```\n\n## Next\n\n- Release Safety fixes');
    assert.deepEqual(exchange.touched, [{ kind: 'slice', specPath: '.relay/milestones/M1/19-presence.md' }]);
  });

  test('a slice started: its tag and its live word, then Board, on one row with Copy reply at its end; nothing for the notice itself', () => {
    const [exchange] = exchangesOf(buildTranscript([t1], two), null, stepTitle);
    let word = 'Building';
    const linkOf = (link: { to: string }) => (link.to === 'slice' ? { label: 'M1 · 19', word, tone: 'work' as const, open: () => undefined } : { label: 'Board', open: () => undefined });
    const html = () => renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...(actions as object), linkOf } as never} agent="Lead" />);
    assert.match(
      html(),
      /<div class="c-foot"><div class="c-links" aria-label="Where this is in Relay"><a href="#" class="k-ev c-chip c-work"><i aria-hidden="true"><\/i><span>M1 · 19<\/span><span class="c-st">Building<\/span><\/a><a href="#" class="k-ev c-chip c-go"><span>Board<\/span><span class="c-arrow" aria-hidden="true">→<\/span><\/a><\/div><span class="k-foot">Nothing changed<\/span><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-quiet k-btn-icon k-btn-sm c-copy" aria-label="Copy reply" title="Copy reply"><span class="codicon codicon-copy" aria-hidden="true"><\/span><\/button><\/div>/,
    );
    // (the word is read again from the one rule: drawn again, "Building" is "Done")
    word = 'Done';
    assert.match(html(), /<span>M1 · 19<\/span><span class="c-st">Done<\/span>/);
    // (a link to something that no longer exists is not shown)
    const gone = renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...(actions as object), linkOf: (link: { to: string }) => (link.to === 'slice' ? undefined : { label: 'Board', open: () => undefined }) } as never} agent="Lead" />);
    assert.doesNotMatch(gone, /M1 · 19/);
    assert.equal((html().match(/Copy reply/g) ?? []).length, 2, 'one button (its label and its title)');
  });

  test('more than three links: three, then "+N", on the one row; a reply with no Relay call has no links; the owner\'s message and notices have no Copy reply', () => {
    const items = ['01', '02', '03', '04', '05'].map((n) => ({ kind: 'item', specPath: `M1/${n}.md` }));
    const [many] = exchangesOf(buildTranscript([t1], [item('user_message', 't1', { text: 'where are we?' }), item('assistant_message', 't1', { text: 'Here.' }), item('notice', 't1', { noticeKind: 'touched', touched: items })]), null, stepTitle);
    const linkOf = (link: { specPath: string }) => ({ label: link.specPath, word: 'Planned', tone: 'quiet' as const, open: () => undefined });
    const html = renderToStaticMarkup(<ExchangeView exchange={many} actions={{ ...(actions as object), linkOf } as never} agent="Lead" />);
    assert.equal((html.match(/class="k-ev c-chip c-quiet"/g) ?? []).length, 3);
    assert.match(html, /<span class="k-ev c-chip c-more">\+2<\/span><\/div>/);
    const [plain] = exchangesOf(buildTranscript([t1], [item('user_message', 't1', { text: 'thanks' }), item('assistant_message', 't1', { text: 'You are welcome.' })]), null, stepTitle);
    const bare = renderToStaticMarkup(<ExchangeView exchange={plain} actions={{ ...(actions as object), linkOf } as never} agent="Lead" />);
    assert.doesNotMatch(bare, /c-links/);
    // (the button is on the agent's reply only: once, after the reply's text, never in the owner's message)
    assert.equal((bare.match(/aria-label="Copy reply"/g) ?? []).length, 1);
    assert.ok(bare.indexOf('aria-label="Copy reply"') > bare.indexOf('You are welcome.'));
    assert.ok(bare.indexOf('k-you') < bare.indexOf('You are welcome.'));
    const note = exchangesOf(buildTranscript([], [item('notice', null, { noticeKind: 'fresh_start', agent: 'Lead', by: 'owner' })]), null, stepTitle);
    assert.doesNotMatch(renderToStaticMarkup(<ExchangeView exchange={note[0]} actions={actions} agent="Lead" />), /Copy reply/);
  });
});

suite('The helpers pill in the chat head (the owner, 2026-11-30)', () => {
  const helper = (agent: string, more: Partial<WorkNode> = {}): WorkNode => ({ sessionId: `pill-${agent.toLowerCase()}`, agent, headline: `${agent} looks at the login form and its error states`, state: 'working', activity: 'Editing src/login.ts', since: 0, reasons: [], result: null, dispatchId: `d-${agent}`, startedAt: 0, endedAt: null, verdict: null, children: [], ...more });
  const chat = { sessionId: 'lead-chat' };
  const draw = (helpers: WorkNode[], opened: ReadonlySet<string>, startOpen = false, startUnfolded = false) => renderToStaticMarkup(<HelpersPillView pill={helpersPill(chat, helpers, opened)} onOpen={() => undefined} startOpen={startOpen} startUnfolded={startUnfolded} />);
  const names = (nodes: readonly WorkNode[]) => nodes.map((node) => node.agent);

  test('shown with two at work: the blue dot and "2 working", and no live text', () => {
    const helpers = [helper('Builder'), helper('Reviewer', { state: 'starting' })];
    const pill = helpersPill(chat, helpers, new Set())!;
    assert.deepEqual([names(pill.atWork), names(pill.fresh), pill.shown], [['Builder', 'Reviewer'], [], true]);
    const html = draw(helpers, new Set());
    assert.match(html, /<button type="button" class="k-hpill k-hpill-work" aria-haspopup="menu" aria-expanded="false"><span class="k-map-dot k-map-dot-work" aria-hidden="true"><\/span>2 working<\/button>/);
    // (what they are doing now is never in it)
    assert.doesNotMatch(html, /Editing src\/login\.ts/);
  });

  test('the pill\'s words: "2 working · 6 new", a part dropped when its count is 0', () => {
    const working = [helper('A'), helper('B', { state: 'waiting' })];
    const done = ['C', 'D', 'E', 'F', 'G', 'H'].map((name) => helper(name, { state: 'done' }));
    assert.equal(pillSaid(helpersPill(chat, [...working, ...done], new Set())!), '2 working · 6 new');
    assert.equal(pillSaid(helpersPill(chat, done, new Set())!), '6 new');
    assert.equal(pillSaid(helpersPill(chat, [...working, ...done], new Set(done.map((node) => node.sessionId)))!), '2 working');
  });

  test('all finished and some not opened: "N new", the dot quiet; opened ones leave the list', () => {
    const helpers = [helper('Builder', { state: 'done' }), helper('Reviewer', { state: 'failed' })];
    const pill = helpersPill(chat, helpers, new Set(['pill-builder']))!;
    assert.deepEqual([names(pill.atWork), names(pill.fresh), pill.shown], [[], ['Reviewer'], true]);
    assert.equal(pillSaid(pill), '1 new');
    assert.match(draw(helpers, new Set()), /<button type="button" class="k-hpill" aria-haspopup="menu" aria-expanded="false"><span class="k-map-dot" aria-hidden="true"><\/span>2 new<\/button>/);
    // (the opened Builder is in no row, folded or not)
    assert.doesNotMatch(draw(helpers, new Set(['pill-builder']), true, true), /<b>Builder<\/b>/);
  });

  test('hidden once all are opened, and when there are none', () => {
    const helpers = [helper('Builder', { state: 'done' }), helper('Reviewer', { state: 'idle' })];
    assert.equal(helpersPill(chat, helpers, new Set(['pill-builder', 'pill-reviewer']))?.shown, false);
    assert.equal(draw(helpers, new Set(['pill-builder', 'pill-reviewer'])), '');
    assert.equal(helpersPill(chat, [], new Set()), null);
    assert.equal(draw([], new Set()), '');
    // (the chat itself is never its own helper)
    assert.equal(helpersPill(chat, [helper('Lead', { sessionId: 'lead-chat' })], new Set()), null);
    // One at work keeps it up, opened or not
    assert.equal(helpersPill(chat, [helper('Builder')], new Set(['pill-builder']))?.shown, true);
  });

  test("opened, its list is the card's rows, working first; the new ones fold into one line that unfolds in place; a row asks to open that helper's chat and marks it opened", () => {
    const helpers = [helper('Reviewer', { state: 'done' }), helper('Builder')];
    const html = draw(helpers, new Set(), true);
    assert.match(html, /aria-expanded="true"/);
    const row = (agent: string, tone: string, word: string) => `<a href="#" role="menuitem" class="k-helper k-helper-${tone}" title="Open ${agent} chat"><i aria-hidden="true"></i><b>${agent}</b><span>${agent} looks at the login form and its error states</span><em>${word}</em></a>`;
    const markAll = '<button type="button" role="menuitem" class="k-menu-item">Mark all seen</button>';
    assert.ok(html.includes(`<span class="k-menu-list k-hpill-list" role="menu">${row('Builder', 'working', 'Working')}<button type="button" role="menuitem" class="k-menu-item" aria-expanded="false">1 done · new ›</button>${markAll}</span>`));
    // Unfolded, the line is the rows it held, in place
    assert.ok(draw(helpers, new Set(), true, true).includes(`role="menu">${row('Builder', 'working', 'Working')}${row('Reviewer', 'done', 'Done')}${markAll}</span>`));
    // No new ones: no fold and no "Mark all seen"
    assert.doesNotMatch(draw([helper('Builder')], new Set(), true), /done · new|Mark all seen/);
    // Closed, the list is there but hidden
    assert.match(draw(helpers, new Set()), /<span class="k-menu-list k-hpill-list" role="menu" hidden="">/);
    const asked: string[] = [];
    const rows = pillRows(helpers, (id) => asked.push(id));
    rows[0].onOpen();
    assert.deepEqual(asked, ['pill-reviewer']);
    // (opened, a finished helper no longer keeps the pill up)
    markOpened('pill-reviewer');
    assert.ok(openedHelpers().has('pill-reviewer'));
    assert.equal(helpersPill(chat, [helpers[0]], openedHelpers())?.shown, false);
  });

  test('at most 6 rows, then "+N more in Earlier chats"', () => {
    const working = ['A', 'B', 'C', 'D'].map((name) => helper(name));
    const done = ['E', 'F', 'G', 'H', 'I'].map((name) => helper(name, { state: 'done' }));
    const pill = helpersPill(chat, [...done, ...working], new Set())!;
    assert.deepEqual(pillList(pill, false), { rows: working, fold: '5 done · new ›', more: 0 });
    const unfolded = pillList(pill, true);
    assert.equal(PILL_ROWS, 6);
    assert.deepEqual([names(unfolded.rows), unfolded.fold, unfolded.more], [['A', 'B', 'C', 'D', 'E', 'F'], null, 3]);
    const html = draw([...done, ...working], new Set(), true, true);
    assert.equal((html.match(/class="k-helper /g) ?? []).length, 6);
    assert.match(html, /<span class="k-menu-item k-hpill-more">\+3 more in Earlier chats<\/span><button type="button" role="menuitem" class="k-menu-item">Mark all seen<\/button><\/span>/);
    // Eight at work, folded: six rows, "+2 more"
    assert.equal(pillList(helpersPill(chat, ['1', '2', '3', '4', '5', '6', '7', '8'].map((name) => helper(name)), new Set())!, false).more, 2);
  });

  test('"Mark all seen" marks every finished one opened, in the one store; the working ones stay', () => {
    const helpers = [helper('Seen1', { state: 'done' }), helper('Seen2', { state: 'failed' }), helper('Busy')];
    markAllOpened(helpersPill(chat, helpers, openedHelpers())!.fresh.map((node) => node.sessionId));
    assert.ok(openedHelpers().has('pill-seen1') && openedHelpers().has('pill-seen2'));
    const after = helpersPill(chat, helpers, openedHelpers())!;
    assert.deepEqual([names(after.atWork), after.fresh.length, pillSaid(after)], [['Busy'], 0, '1 working']);
    assert.equal(helpersPill(chat, helpers.slice(0, 2), openedHelpers())?.shown, false);
  });
});

suite('A deck kept while the owner looks elsewhere', () => {
  test('is kept by the set of its questions: the same questions in any order are one deck; a question more or less is another', () => {
    assert.equal(deckKeptKey(['q1', 'q2', 'q3']), deckKeptKey(['q3', 'q1', 'q2']));
    assert.notEqual(deckKeptKey(['q1', 'q2', 'q3']), deckKeptKey(['q1', 'q2']));
    assert.notEqual(deckKeptKey(['q1', 'q2']), deckKeptKey(['q1', 'q4']));
  });
});

suite('Web client reconnect & request idempotency helpers', () => {
  test('computes bounded exponential reconnect backoff and tags session.send with clientRequestId', () => {
    assert.equal(reconnectDelayMs(0, 0), 500);
    assert.equal(reconnectDelayMs(0, 1), 625);
    assert.equal(reconnectDelayMs(1, 0), 1000);
    assert.equal(reconnectDelayMs(10, 0), 10_000);
    assert.equal(reconnectDelayMs(10, 1), 12_500);

    const req = { type: 'request', id: 7, name: 'session.send', params: { sessionId: 's1', text: 'hi' } };
    const tagged = tagSendRequest(req, () => 'req-42') as { params: { clientRequestId?: string } };
    assert.equal(tagged.params.clientRequestId, 'req-42');
    // Existing clientRequestId is preserved
    const again = tagSendRequest(tagged, () => 'req-99') as { params: { clientRequestId?: string } };
    assert.equal(again.params.clientRequestId, 'req-42');
    // Non-session.send messages untouched
    const other = { type: 'watch', view: 'plan' };
    assert.strictEqual(tagSendRequest(other, () => 'req-1'), other);
  });
});

suite('Question-card & chat file uploads UI', () => {
  test('safeAcceptAttr preserves standard MIME/ext and omits dotfiles or custom binary extensions', () => {
    assert.equal(safeAcceptAttr(undefined), undefined);
    assert.equal(safeAcceptAttr('   '), undefined);
    assert.equal(safeAcceptAttr('image/*,.pdf,.json'), 'image/*,.pdf,.json');
    assert.equal(safeAcceptAttr('.env'), undefined);
    assert.equal(safeAcceptAttr('.apk,.so'), undefined);
    assert.equal(safeAcceptAttr('image/*,.env'), undefined);
  });

  test('formatBytes formats byte sizes cleanly', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(12 * 1024 * 1024), '12.0 MB');
    assert.equal(formatBytes(1.25 * 1024 * 1024 * 1024), '1.25 GB');
  });

  test('UploadTray renders dropzone with macOS dotfile tip, progress Bar, Retry, and compact attach mode', () => {
    const noop = () => undefined;
    const dropHtml = renderToStaticMarkup(
      <UploadTray
        mode="dropzone"
        upload={{ label: 'Upload TikTok files', hint: 'APK, .so libs, and routing suffix', multiple: true }}
        entries={[
          { localId: 'u1', name: 'tiktok.apk', size: 100 * 1024 * 1024, loaded: 50 * 1024 * 1024, status: 'uploading' },
          { localId: 'u2', name: '.env', size: 120, loaded: 0, status: 'error', error: 'Network error' },
        ]}
        onAddFiles={noop}
        onRetry={noop}
        onRemove={noop}
      />,
    );
    assert.match(dropHtml, /Upload TikTok files/);
    assert.match(dropHtml, /APK, \.so libs, and routing suffix/);
    assert.match(dropHtml, /⌘⇧\./);
    assert.match(dropHtml, /50%/);
    assert.match(dropHtml, /Retry/);
    assert.match(dropHtml, /Network error/);

    const compactHtml = renderToStaticMarkup(
      <UploadTray mode="compact" entries={[]} onAddFiles={noop} onRetry={noop} onRemove={noop} />,
    );
    assert.match(compactHtml, /Attach files/);
    assert.doesNotMatch(compactHtml, /⌘⇧\./);
  });

  test('Deck preserves uploaded files across deckPick and deckNext and renders UploadTray when projectId is set', () => {
    const file = { uploadId: 'u-1', path: '/relay/uploads/u-1/tiktok.apk', name: 'tiktok.apk', size: 1024, sha256: 'abc' };
    const picked = deckPick(DECK_START, ['q1', 'q2'], 'yes', [file]);
    assert.deepEqual(picked.answers.q1, { optionId: 'yes', files: [file] });
    const advanced = deckNext(DECK_START, ['q1', 'q2'], 'Here it is', [file]);
    assert.equal(advanced.at, 1);
    assert.deepEqual(advanced.answers.q1, { text: 'Here it is', files: [file] });

    KEPT.clear();
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    try {
      const deckHtml = renderToStaticMarkup(
        <Deck
          agent="Lead"
          initial={DECK_START}
          questions={[
            item('question', 't1', {
              questionId: 'q1',
              questionKind: 'choice',
              title: 'Provide TikTok artifacts?',
              options: [{ id: 'have', label: 'Use uploaded files' }],
              upload: { label: 'Upload artifacts', hint: 'Select APK and .env' },
              state: 'pending',
              ownQuestion: true,
            }),
            item('question', 't1', {
              questionId: 'q2',
              questionKind: 'choice',
              title: 'Start worker now?',
              options: [{ id: 'go', label: 'Start' }],
              state: 'pending',
              ownQuestion: true,
            }),
          ]}
          projectId="proj-1"
          onSend={async () => true}
        />,
      );
      assert.match(deckHtml, /Upload artifacts/);
      assert.match(deckHtml, /Select APK and \.env/);
    } finally {
      KEPT.clear();
      registerHostAdapter(null);
    }
  });

  test('ExchangeView renders non-previewable binary uploads as metadata chips instead of clickable Viewer links', () => {
    const turns = [turn('t1', 1, 'user', 'ended')];
    const items = [
      item('user_message', 't1', {
        text: 'Here are the files.',
        files: [
          { uploadId: 'u1', path: '/relay/uploads/u1/tiktok.apk', name: 'tiktok.apk', size: 200 * 1024 * 1024, sha256: 'abc' },
          { uploadId: 'u2', path: '/relay/uploads/u2/.env', name: '.env', size: 256, sha256: 'def' },
        ],
      }),
    ];
    const ex = exchangesOf(buildTranscript(turns, items), '/work/project', stepTitle);
    const html = renderToStaticMarkup(<ExchangeView exchange={ex[0]} actions={{ ...actions, projectId: 'proj-1' }} agent="Lead" loopTitles={[]} />);
    // Binary .apk is a span chip with size, NOT a clickable link button
    assert.match(html, /<span[^>]*>.*tiktok\.apk.*200\.0 MB.*<\/span>/);
    // Text .env IS a clickable button opening in Viewer
    assert.match(html, /<button[^>]*>.*\.env.*256 B.*<\/button>/);
  });
});

suite('Approach B Spatial Focus: Lead page, context strip, 390px Composer, and chat parity', () => {
  const root = path.resolve(__dirname, '..', '..', '..', '..', '..');
  const kitCss = fs.readFileSync(path.join(root, 'webview', 'app', 'kit', 'kit.css'), 'utf8');
  const appCss = fs.readFileSync(path.join(root, 'webview', 'app', 'app.css'), 'utf8');
  const noop = () => undefined;

  const rec = (state: 'building' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({
    id: `rec-${state}`,
    project: '/tmp/relay',
    specPath: 'x',
    state,
    reason: state === 'failed' ? 'timed out' : null,
    runId: `run-${state}`,
    mergeCommit: null,
    mergedInto: null,
    mergedAt: state === 'done' ? 1000 : null,
    createdAt: 1000,
    updatedAt: 2000,
    detail: '',
    tries: null,
    retry: null,
    ...extra,
  });
  const mkSlice = (specFile: string, title: string, line: string, record: unknown = null) => ({
    specPath: `.relay/milestones/M7/${specFile}`,
    specFile,
    title,
    hasSpec: true,
    status: 'agreed' as const,
    checked: false,
    step: 1,
    needs: [],
    unlocks: [],
    blockedOn: [],
    acceptance: { total: 2 },
    report: null,
    landing: null,
    noTests: false,
    runId: null,
    queued: false,
    sessionId: null,
    line,
    record,
    checkSize: 'small' as const,
    follows: null,
    reverts: null,
  });
  const m7Slices = [
    mkSlice('01-shell.md', 'App shell', 'Merged', rec('done', { delivered: { doesNow: 'Slim rail and header', seen: true } })),
    mkSlice('02-lead.md', 'Lead context strip', 'Building · try 1', rec('building')),
    mkSlice('03-board.md', 'Backup schedule', 'Failed · timed out', rec('failed')),
  ];
  const samplePlan = {
    title: 'Roadmap',
    hasRoadmap: true,
    hasProject: true,
    planning: null,
    total: 3,
    done: 1,
    parallel: true,
    limit: 3,
    check: 'npm test',
    news: [],
    recent: [],
    problems: [],
    milestones: [
      {
        id: 'M7',
        title: 'Spatial Focus',
        status: 'In progress',
        tone: 'working' as const,
        hint: '',
        summary: [],
        roadmapPath: 'M7.md',
        total: 3,
        done: 1,
        canPlan: false,
        serial: false,
        next: null,
        planning: null,
        ready: ['.relay/milestones/M7/03-board.md'],
        slices: m7Slices,
      },
    ],
  } as unknown as NonNullable<Parameters<typeof entriesOf>[0]>;

  test('desktop Lead page centers a 720px chat column beside a toggleable 296px right context strip with Needs you, Building now, and Open more…', () => {
    const entries = entriesOf(samplePlan);
    const acts = homeActions(entries, [], { retry: noop, open: noop });
    const html = renderToStaticMarkup(
      <ProjectPage
        project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
        milestones={samplePlan.milestones}
        entries={entries}
        actions={acts}
        chats={[]}
        lead="Lead"
        conversation={<div className="rl-chat">chat</div>}
        now={3000}
        onEarlier={noop}
        onSlice={noop}
        onChat={noop}
        onMilestone={noop}
        onRoadmap={noop}
        onBoard={noop}
        onRun={noop}
      />,
    );
    assert.match(html, /class="k-side" aria-label="Where the project is"/);
    assert.match(html, /Needs you<span class="k-st-n k-st-needs">1<\/span>/);
    assert.match(html, /Building now<span class="k-st-n">1<\/span>/);
    assert.match(html, /<span class="k-st-pl" aria-hidden="true"><i style="width:50%"><\/i><\/span>/);
    assert.match(html, /<button type="button" class="k-disc" aria-expanded="false">.*<span>Open more…<\/span><\/button>/);
    assert.doesNotMatch(html, /Done this week|Open earlier chats/);
    assert.match(kitCss, /\.k-chat-col\s*\{[\s\S]*?max-width:\s*720px;/);
    assert.match(kitCss, /\.k-cbox\s*\{[\s\S]*?max-width:\s*720px;/);
    assert.match(kitCss, /\.k-side\s*\{[\s\S]*?width:\s*296px;/);
    assert.match(appCss, /\.sf-strip-hidden \.k-side\s*\{\s*display:\s*none;\s*\}/);
  });

  test('mobile Lead page uses a single vertical scroller with 40px status bar trigger and keeps the strip hidden', () => {
    const entries = entriesOf(samplePlan);
    const acts = homeActions(entries, [], { retry: noop, open: noop });
    const html = renderToStaticMarkup(
      <ProjectPage
        project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
        milestones={samplePlan.milestones}
        entries={entries}
        actions={acts}
        chats={[]}
        lead="Lead"
        conversation={<div className="rl-chat">chat</div>}
        now={3000}
        narrow
        onEarlier={noop}
        onSlice={noop}
        onChat={noop}
        onMilestone={noop}
        onRoadmap={noop}
        onBoard={noop}
        onRun={noop}
      />,
    );
    assert.match(html, /^<div class="k-proj k-proj-narrow">/);
    assert.match(html, /<button type="button" class="k-ctx-line"[^>]*><b>1 need you<\/b><span class="k-ctx-sep" aria-hidden="true">·<\/span><span class="k-spin" aria-hidden="true"><\/span><span>1 being built<\/span>/);
    assert.match(kitCss, /\.k-ctx-line\s*\{[\s\S]*?height:\s*40px;/);
    assert.match(kitCss, /\.k-proj-narrow\s*\{\s*overflow:\s*hidden;\s*\}/);
    assert.match(kitCss, /\.k-proj-narrow \.k-side\s*\{\s*display:\s*none;\s*\}/);
    assert.match(appCss, /\.sf-mobile \.k-proj-narrow \.k-conv\s*\{[\s\S]*?flex:\s*1;[\s\S]*?min-height:\s*0;/);
  });

  test('Composer mobile styles prevent 390px overflow and hide desktop-only memory percentages, while chat slice cards and question rows match Approach B', () => {
    assert.match(kitCss, /\.k-cp-ic\s*\{[\s\S]*?width:\s*30px;[\s\S]*?height:\s*30px;/);
    assert.match(kitCss, /\.k-ghost\.k-cp-ic\s*\{[\s\S]*?height:\s*30px;[\s\S]*?padding:\s*0;/);
    assert.ok(kitCss.indexOf('.k-ghost {') < kitCss.indexOf('.k-cp-ic {'), '.k-cp-ic appears after .k-ghost');
    assert.match(kitCss, /\.k-cp-model\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?flex:\s*0 1 auto;[\s\S]*?overflow:\s*hidden;/);
    assert.match(kitCss, /\.k-cpm-n\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;/);
    assert.match(kitCss, /\.k-cpm-e\s*\{[\s\S]*?flex:\s*none;/);
    assert.match(kitCss, /\.k-cp-send\s*\{[\s\S]*?width:\s*32px;[\s\S]*?height:\s*32px;/);
    assert.match(kitCss, /\.k-stop\s*\{[\s\S]*?flex:\s*none;/);
    assert.match(kitCss, /\.k-cbox-row > \.k-split[\s\S]*?flex:\s*none;/);
    assert.match(kitCss, /\.k-cbox \.composer-images\s*\{[\s\S]*?flex-wrap:\s*wrap;[\s\S]*?min-width:\s*0;/);
    assert.match(kitCss, /\.k-cbox-held\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
    assert.match(kitCss, /\.k-bar-work > i\s*\{\s*background:\s*var\(--k-work\);\s*\}/);
    assert.match(kitCss, /\.k-bar-quiet > i\s*\{\s*background:\s*var\(--k-faint\);\s*\}/);
    assert.match(kitCss, /\.k-mp-mem \.k-bar:not\(\.k-bar-needs\):not\(\.k-bar-bad\) > i\s*\{\s*background:\s*var\(--accent\);\s*\}/);
    assert.match(kitCss, /\.sf-mobile \.k-cp-mem-l\s*\{\s*display:\s*none;\s*\}/);
    assert.match(kitCss, /\.sf-mobile \.k-ccard-strip\s*\{\s*display:\s*none;\s*\}/);
    assert.match(kitCss, /\.k-conv-head\s*\{[\s\S]*?position:\s*relative;/);
    assert.match(kitCss, /\.sf-mobile \.k-conv-head \.k-hpill-wrap\s*\{\s*position:\s*static;\s*\}/);
    assert.match(kitCss, /\.sf-mobile \.k-conv-head \.k-hpill-list\s*\{[\s\S]*?left:\s*var\(--k-s-3\);[\s\S]*?right:\s*var\(--k-s-3\);[\s\S]*?width:\s*auto;/);
    assert.match(kitCss, /\.sf-mobile \.k-mp \.k-mrow\s*\{\s*min-height:\s*44px;\s*\}/);
    assert.match(kitCss, /\.rl \.chat:has\(>\s*\.k-chat\),\s*\.k-conv \.chat\s*\{\s*max-width:\s*none;\s*\}/);
    assert.match(kitCss, /\.k-ask-opt\s*\{[\s\S]*?width:\s*100%;[\s\S]*?min-height:\s*44px;/);
    const strippedKitCss = kitCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(strippedKitCss, /(^|[,}\s])\.k-steps\s*\{/m, 'chat ol.k-steps and timeline div.k-steps stay separate');
    assert.match(strippedKitCss, /ol\.k-steps\s*\{[\s\S]*?border:\s*0;[\s\S]*?border-left:\s*1px solid var\(--k-line\);[\s\S]*?background:\s*none;/);
    assert.match(strippedKitCss, /div\.k-steps\s*\{[\s\S]*?border:\s*1px solid var\(--k-line\);[\s\S]*?background:\s*var\(--k-raised\);/);
    const cardHtml = renderToStaticMarkup(
      <ChatCard label="Lead context strip" chip={<span className="k-chip k-chip-work">Build</span>} where="M7 · 02" title="Lead context strip" strip={<span>pips</span>} onOpen={noop} />,
    );
    assert.match(cardHtml, /^<section class="k-ccard" aria-label="Lead context strip">.*<div class="k-ccard-strip"><span>pips<\/span><\/div>/);
  });

  function createInteractiveDom() {
    class FakeNode {
      nodeType: number;
      nodeName: string;
      tagName: string;
      parentNode: FakeNode | null = null;
      childNodes: FakeNode[] = [];
      ownerDocument: FakeDocument;
      style: Record<string, string> = {};
      dataset: Record<string, string> = {};
      attrs = new Map<string, string>();
      listeners = new Map<string, { fn: (event: any) => void; capture: boolean }[]>();
      disabled = false;
      open = false;
      hidden = false;
      type = '';
      rows = 1;
      scrollHeight = 40;
      scrollTop = 0;
      clientHeight = 200;
      selectionStart = 0;
      selectionEnd = 0;
      private _text = '';
      private _value = '';

      constructor(tag: string, doc: FakeDocument, nodeType = 1) {
        this.nodeType = nodeType;
        this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : nodeType === 11 ? '#document-fragment' : tag.toUpperCase();
        this.tagName = this.nodeName;
        this.ownerDocument = doc;
      }

      get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
      }
      get lastChild(): FakeNode | null {
        return this.childNodes[this.childNodes.length - 1] ?? null;
      }
      get nextSibling(): FakeNode | null {
        if (!this.parentNode) {
          return null;
        }
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      get previousSibling(): FakeNode | null {
        if (!this.parentNode) {
          return null;
        }
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
      }
      get namespaceURI(): string {
        return 'http://www.w3.org/1999/xhtml';
      }
      get nodeValue(): string {
        return this._text;
      }
      set nodeValue(next: string) {
        this._text = next ?? '';
      }
      get data(): string {
        return this._text;
      }
      set data(next: string) {
        this._text = next ?? '';
      }
      get textContent(): string {
        if (this.nodeType === 3 || this.nodeType === 8) {
          return this._text;
        }
        return this.childNodes.map((child) => child.textContent).join('');
      }
      set textContent(next: string) {
        if (this.nodeType === 3 || this.nodeType === 8) {
          this._text = String(next ?? '');
          return;
        }
        for (const child of this.childNodes) {
          child.parentNode = null;
        }
        this.childNodes = [];
        if (next) {
          this.appendChild(this.ownerDocument.createTextNode(String(next)));
        }
      }
      get value(): string {
        return this._value;
      }
      set value(next: string) {
        this._value = String(next ?? '');
      }
      get className(): string {
        return this.attrs.get('class') ?? '';
      }
      set className(next: string) {
        if (next) {
          this.attrs.set('class', next);
        } else {
          this.attrs.delete('class');
        }
      }
      appendChild(child: FakeNode): FakeNode {
        return this.insertBefore(child, null);
      }
      insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
        if (child.nodeType === 11) {
          for (const piece of [...child.childNodes]) {
            this.insertBefore(piece, ref);
          }
          return child;
        }
        if (child.parentNode) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) {
          this.childNodes.splice(idx, 0, child);
        } else {
          this.childNodes.push(child);
        }
        return child;
      }
      removeChild(child: FakeNode): FakeNode {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      remove(): void {
        this.parentNode?.removeChild(this);
      }
      setAttribute(name: string, value: string): void {
        const val = String(value);
        this.attrs.set(name, val);
        if (name === 'disabled') {
          this.disabled = true;
        }
        if (name === 'hidden') {
          this.hidden = true;
        }
        if (name === 'open') {
          this.open = true;
        }
      }
      removeAttribute(name: string): void {
        this.attrs.delete(name);
        if (name === 'disabled') {
          this.disabled = false;
        }
        if (name === 'hidden') {
          this.hidden = false;
        }
        if (name === 'open') {
          this.open = false;
        }
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      hasAttribute(name: string): boolean {
        return this.attrs.has(name);
      }
      contains(other: FakeNode | null): boolean {
        let cur = other;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
      matches(selectorList: string): boolean {
        if (this.nodeType !== 1) {
          return false;
        }
        const matchSingle = (sel: string): boolean => {
          const s = sel.trim();
          if (!s) {
            return false;
          }
          if (s.endsWith(':not([hidden])')) {
            if (this.hidden || this.hasAttribute('hidden')) {
              return false;
            }
            return matchSingle(s.slice(0, -':not([hidden])'.length));
          }
          if (s.startsWith('[') && s.endsWith(']')) {
            const eq = s.indexOf('=');
            if (eq < 0) {
              return this.hasAttribute(s.slice(1, -1));
            }
            const attr = s.slice(1, eq);
            const expected = s.slice(eq + 1, -1).replace(/^"|"$/g, '');
            return this.getAttribute(attr) === expected;
          }
          if (s.startsWith('.')) {
            const classes = s.slice(1).split('.');
            const own = this.className.split(/\s+/);
            return classes.every((c) => own.includes(c));
          }
          return this.tagName.toLowerCase() === s.toLowerCase();
        };
        return selectorList.split(',').some(matchSingle);
      }
      closest(selector: string): FakeNode | null {
        if (this.matches(selector)) {
          return this;
        }
        for (let cur = this.parentNode; cur; cur = cur.parentNode) {
          if (cur.matches(selector)) {
            return cur;
          }
        }
        return null;
      }
      findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
        const out: FakeNode[] = [];
        const walk = (node: FakeNode) => {
          for (const child of node.childNodes) {
            if (child.nodeType === 1 && predicate(child)) {
              out.push(child);
            }
            walk(child);
          }
        };
        walk(this);
        return out;
      }
      querySelectorAll(selector: string): FakeNode[] {
        return this.findAll((node) => node.matches(selector));
      }
      querySelector(selector: string): FakeNode | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }
      focus(): void {
        this.ownerDocument.activeElement = this;
      }
      blur(): void {
        if (this.ownerDocument.activeElement === this) {
          this.ownerDocument.activeElement = null;
        }
      }
      setSelectionRange(start: number, end: number): void {
        this.selectionStart = start;
        this.selectionEnd = end;
      }
      addEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }): void {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }): void {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.listeners.get(type);
        if (list) {
          this.listeners.set(type, list.filter((entry) => entry.fn !== fn || entry.capture !== capture));
        }
      }
      dispatchEvent(event: Record<string, any>): boolean {
        const chain: FakeNode[] = [this];
        let cur: FakeNode | null = this.parentNode;
        while (cur) {
          chain.unshift(cur);
          cur = cur.parentNode;
        }
        let stopped = false;
        const evt: Record<string, any> = {
          ...event,
          target: this,
          currentTarget: this,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
        };
        const callWin = (capture: boolean) => {
          for (const entry of [...winListeners].filter((item) => item.type === String(evt.type) && item.capture === capture)) {
            evt.currentTarget = fakeWindow;
            entry.fn(evt);
            if (stopped) {
              break;
            }
          }
        };
        const callPhase = (node: FakeNode, capture: boolean) => {
          for (const entry of [...(node.listeners.get(String(evt.type)) ?? [])].filter((item) => item.capture === capture)) {
            evt.currentTarget = node;
            entry.fn(evt);
            if (stopped) {
              break;
            }
          }
        };
        callWin(true);
        for (const node of chain) {
          if (stopped) {
            break;
          }
          callPhase(node, true);
        }
        if (evt.bubbles !== false) {
          for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
            callPhase(chain[i], false);
          }
          if (!stopped) {
            callWin(false);
          }
        }
        return !evt.defaultPrevented;
      }
    }

    class FakeDocument extends FakeNode {
      body: FakeNode;
      documentElement: FakeNode;
      activeElement: FakeNode | null = null;
      defaultView: any = null;
      oninput: any = null;
      onchange: any = null;
      constructor() {
        super('#document', null as unknown as FakeDocument, 9);
        this.ownerDocument = this;
        this.documentElement = new FakeNode('html', this);
        this.body = new FakeNode('body', this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(tag: string): FakeNode {
        return new FakeNode(tag, this, 1);
      }
      createElementNS(_ns: string, tag: string): FakeNode {
        return new FakeNode(tag, this, 1);
      }
      createTextNode(text: string): FakeNode {
        const n = new FakeNode('#text', this, 3);
        n.nodeValue = text;
        return n;
      }
      createComment(text: string): FakeNode {
        const n = new FakeNode('#comment', this, 8);
        n.nodeValue = text;
        return n;
      }
      createDocumentFragment(): FakeNode {
        return new FakeNode('#document-fragment', this, 11);
      }
    }

    const saved = {
      window: (globalThis as any).window,
      document: (globalThis as any).document,
      Node: (globalThis as any).Node,
      Element: (globalThis as any).Element,
      HTMLElement: (globalThis as any).HTMLElement,
      HTMLTextAreaElement: (globalThis as any).HTMLTextAreaElement,
      HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
      requestAnimationFrame: (globalThis as any).requestAnimationFrame,
      cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
    };
    const doc = new FakeDocument();
    const FakeIFrame = class {};
    const winListeners: { type: string; fn: (event: any) => void; capture: boolean }[] = [];
    let rafId = 1;
    const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const fakeWindow: any = {
      document: doc,
      innerWidth: 1200,
      innerHeight: 900,
      Node: FakeNode,
      Element: FakeNode,
      HTMLElement: FakeNode,
      HTMLTextAreaElement: FakeNode,
      HTMLIFrameElement: FakeIFrame,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }) {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        winListeners.push({ type, fn, capture });
      },
      removeEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }) {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const idx = winListeners.findIndex((entry) => entry.type === type && entry.fn === fn && entry.capture === capture);
        if (idx >= 0) {
          winListeners.splice(idx, 1);
        }
      },
      dispatchEvent(event: Record<string, any>) {
        return doc.body.dispatchEvent(event);
      },
      matchMedia: () => ({ matches: false }),
      getSelection: () => null,
      requestAnimationFrame(cb: (t: number) => void) {
        const id = rafId++;
        const timer = setTimeout(() => {
          rafTimers.delete(id);
          cb(Date.now());
        }, 0);
        rafTimers.set(id, timer);
        return id;
      },
      cancelAnimationFrame(id: number) {
        const timer = rafTimers.get(id);
        if (timer) {
          clearTimeout(timer);
          rafTimers.delete(id);
        }
      },
    };
    doc.defaultView = fakeWindow;
    (globalThis as any).window = fakeWindow;
    (globalThis as any).document = doc;
    (globalThis as any).Node = FakeNode;
    (globalThis as any).Element = FakeNode;
    (globalThis as any).HTMLElement = FakeNode;
    (globalThis as any).HTMLTextAreaElement = FakeNode;
    (globalThis as any).HTMLIFrameElement = FakeIFrame;
    (globalThis as any).requestAnimationFrame = fakeWindow.requestAnimationFrame;
    (globalThis as any).cancelAnimationFrame = fakeWindow.cancelAnimationFrame;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

    return {
      doc,
      win: fakeWindow,
      restore() {
        for (const timer of rafTimers.values()) {
          clearTimeout(timer);
        }
        rafTimers.clear();
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) {
            delete (globalThis as any)[k];
          } else {
            (globalThis as any)[k] = v;
          }
        }
      },
    };
  }

  test('interactive Lead strip opens milestone failure drawers cleanly, expands Open more… to unfinished milestones only, and drives the mobile bottom sheet', async () => {
    const dom = createInteractiveDom();
    const { createRoot } = (await import('react-dom/client')) as { createRoot: typeof CreateRootFn };
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    const root: Root = createRoot(container as unknown as HTMLElement);
    try {
      const doneMs = {
        ...samplePlan.milestones[0],
        id: 'M6',
        title: 'Foundation',
        status: 'Merged',
        tone: 'done' as const,
        total: 1,
        done: 1,
        ready: [],
        slices: [{ ...m7Slices[0], specPath: '.relay/milestones/M6/01-init.md', specFile: '01-init.md', title: 'Init' }],
      };
      const plannedMs = {
        ...samplePlan.milestones[0],
        id: 'M8',
        title: 'Later polish',
        status: 'Planned',
        tone: 'quiet' as const,
        total: 2,
        done: 0,
        ready: [],
        slices: [
          { ...m7Slices[1], specPath: '.relay/milestones/M8/01-p.md', specFile: '01-p.md', title: 'Polish A', line: 'Planned', record: null },
          { ...m7Slices[1], specPath: '.relay/milestones/M8/02-p.md', specFile: '02-p.md', title: 'Polish B', line: 'Planned', record: null },
        ],
      };
      const fullPlan = { ...samplePlan, milestones: [doneMs, samplePlan.milestones[0], plannedMs] } as unknown as NonNullable<Parameters<typeof entriesOf>[0]>;
      const entries = entriesOf(fullPlan);
      let mutatingCalls = 0;
      const openedNeeds: string[] = [];
      let earlierCalls = 0;
      const pickedMilestones: string[] = [];
      const failNeed: HomeAction = {
        key: 'milestone:M7',
        kind: 'failed',
        where: 'M7',
        title: 'Tests failed on M7',
        why: 'M7 failed',
        buttons: [{ label: 'Fix M7', run: () => { mutatingCalls += 1; } }],
      };

      await act(async () => {
        root.render(
          <ProjectPage
            project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
            milestones={fullPlan.milestones}
            entries={entries}
            actions={[failNeed]}
            chats={[]}
            lead="Lead"
            conversation={<div className="rl-chat">chat</div>}
            now={3000}
            onOpenNeed={(key) => {
              if (key) {
                openedNeeds.push(key);
              }
            }}
            onEarlier={() => { earlierCalls += 1; }}
            onSlice={noop}
            onChat={noop}
            onMilestone={(id) => pickedMilestones.push(id)}
            onRoadmap={noop}
            onBoard={noop}
            onRun={noop}
          />,
        );
      });

      // Clicking a non-question milestone failure row opens its Need drawer without running mutating actions
      const needBtn = container.querySelectorAll('button').find((n) => n.className.includes('k-st-row') && n.textContent.includes('Tests failed on M7'));
      assert.ok(needBtn, 'milestone failure row rendered');
      await act(async () => {
        needBtn.dispatchEvent({ type: 'click', bubbles: true });
      });
      assert.deepEqual(openedNeeds, ['milestone:M7']);
      assert.equal(mutatingCalls, 0);

      // Expanding Open more… reveals Done this week, ONLY unfinished Milestones with status-toned bars, and Earlier chats
      const disc = container.querySelector('.k-disc')!;
      assert.equal(disc.getAttribute('aria-expanded'), 'false');
      await act(async () => {
        disc.dispatchEvent({ type: 'click', bubbles: true });
      });
      assert.equal(disc.getAttribute('aria-expanded'), 'true');
      assert.ok(container.textContent.includes('Done this week'));
      assert.ok(container.textContent.includes('Spatial Focus'));
      assert.ok(container.textContent.includes('Later polish'));
      assert.ok(!container.textContent.includes('Foundation'), 'finished milestone filtered out of strip');
      assert.ok(container.querySelector('.k-bar-work'), 'active milestone bar has k-bar-work');
      assert.ok(container.querySelector('.k-bar-quiet'), 'planned milestone bar has k-bar-quiet');
      const m7Btn = container.querySelectorAll('.k-st-ms').find((n) => n.textContent.includes('Spatial Focus'))!;
      await act(async () => { m7Btn.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.deepEqual(pickedMilestones, ['M7']);
      const earlierBtn = container.querySelectorAll('button').find((n) => n.textContent.includes('Open earlier chats'))!;
      await act(async () => { earlierBtn.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.equal(earlierCalls, 1);

      // Mobile narrow=true: clicking .k-ctx-line opens bottom sheet and picking an item closes it
      await act(async () => {
        root.render(
          <ProjectPage
            key="mobile"
            project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
            milestones={[]}
            entries={[]}
            actions={[failNeed]}
            chats={[]}
            lead="Lead"
            conversation={<div className="rl-chat">chat</div>}
            now={3000}
            narrow
            onOpenNeed={(key) => {
              if (key) {
                openedNeeds.push(key);
              }
            }}
            onEarlier={() => { earlierCalls += 1; }}
            onSlice={noop}
            onChat={noop}
            onMilestone={noop}
            onRoadmap={noop}
            onBoard={noop}
            onRun={noop}
          />,
        );
      });
      assert.equal(container.querySelector('.k-sheet'), null);
      const ctxBar = container.querySelector('.k-ctx-line')!;
      await act(async () => { ctxBar.dispatchEvent({ type: 'click', bubbles: true }); });
      const sheet = container.querySelector('.k-sheet')!;
      assert.ok(sheet, 'mobile status sheet opened');
      // Even with no milestones, Open more… and Earlier chats are available inside the sheet
      const sheetDisc = sheet.querySelector('.k-disc')!;
      await act(async () => { sheetDisc.dispatchEvent({ type: 'click', bubbles: true }); });
      const sheetEarlier = sheet.querySelectorAll('button').find((n) => n.textContent.includes('Open earlier chats'))!;
      await act(async () => { sheetEarlier.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.equal(earlierCalls, 2);
      assert.equal(container.querySelector('.k-sheet'), null, 'picking an item closes mobile sheet');

      // Widening back to desktop clears sheetOpen so narrowing again does not reopen stale sheet, and switching project.id resets transient state
      const renderMob = (id: string, narrow: boolean) =>
        root.render(
          <ProjectPage
            key="mobile"
            project={{ id, name: id, root: `/tmp/${id}` }}
            milestones={[]}
            entries={[]}
            actions={[failNeed]}
            chats={[]}
            lead="Lead"
            conversation={<div className="rl-chat">chat</div>}
            now={3000}
            narrow={narrow}
            onEarlier={noop}
            onSlice={noop}
            onChat={noop}
            onMilestone={noop}
            onRoadmap={noop}
            onBoard={noop}
            onRun={noop}
          />,
        );
      await act(async () => { renderMob('p1', true); });
      await act(async () => { container.querySelector('.k-ctx-line')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'), 'mobile sheet opened before resize');
      await act(async () => { renderMob('p1', false); });
      await act(async () => { renderMob('p1', true); });
      assert.equal(container.querySelector('.k-sheet'), null, 'sheet stays closed after desktop transition');

      await act(async () => { container.querySelector('.k-ctx-line')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'), 'sheet opened on p1');
      assert.equal(container.querySelector('.k-sheet')!.querySelector('.k-disc')!.getAttribute('aria-expanded'), 'true');
      await act(async () => { renderMob('p2', true); });
      assert.equal(container.querySelector('.k-sheet'), null, 'switching project closes sheet');
      await act(async () => { container.querySelector('.k-ctx-line')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.equal(container.querySelector('.k-sheet')!.querySelector('.k-disc')!.getAttribute('aria-expanded'), 'false', 'switching project resets Open more…');
    } finally {
      await act(async () => root.unmount());
      dom.restore();
    }
  });

  test('interactive Composer unified options popover & mobile sheet respect Escape layer order, busy stop guard, onOption/onFresh, and draftKey reset', async () => {
    const dom = createInteractiveDom();
    const { createRoot } = (await import('react-dom/client')) as { createRoot: typeof CreateRootFn };
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    const root: Root = createRoot(container as unknown as HTMLElement);
    try {
      const bridge = {
        request: async () => ({ ok: false, error: { code: 'mock', issues: [] } }),
        host: async () => ({ ok: false, error: { code: 'mock', issues: [] } }),
        wantModels: () => undefined,
      } as unknown as Parameters<typeof Composer>[0]['bridge'];
      const options = [
        { id: 'effort', category: 'effort', label: 'Effort', current: 'medium', values: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }] },
        { id: 'thinking', category: 'thought_level', label: 'Thinking', current: 'on', values: [{ id: 'on', label: 'On' }, { id: 'off', label: 'Off' }] },
        { id: 'model', category: 'model', label: 'Model', current: 'fable', values: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }] },
      ] as Parameters<typeof Composer>[0]['options'];
      const optionCalls: [string, string][] = [];
      let freshCalls = 0;
      let stopCalls = 0;
      let drawerClosed = 0;

      const renderDesk = (extra: Partial<Parameters<typeof Composer>[0]> & { withDrawer?: boolean } = {}) =>
        root.render(
          <div>
            {extra.withDrawer ? (
              <SlideOver label="Slice details" onClose={() => { drawerClosed += 1; }}>
                {() => <div>drawer body</div>}
              </SlideOver>
            ) : null}
            <Composer
              bridge={bridge}
              cwd="/work"
              draftKey={extra.draftKey ?? 's1'}
              agent="Lead"
              tool="Claude Code"
              status={extra.status ?? { busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
              options={extra.options ?? options}
              memory={extra.memory ?? 40}
              narrow={extra.narrow}
              initialDraft=""
              onDraft={noop}
              onSend={noop}
              onInterrupt={extra.onInterrupt}
              onStop={() => { stopCalls += 1; }}
              onContinue={noop}
              onResume={noop}
              onOption={(id, val) => optionCalls.push([id, val])}
              onFresh={() => { freshCalls += 1; }}
            />
          </div>,
        );

      await act(async () => { renderDesk(); });
      assert.equal(container.querySelector('.k-mpop'), null);
      assert.equal(hasOverlay(), false);

      // Click model pill -> opens .k-mpop, sets hasOverlay() true, drives model radio, Effort SegControl, Thinking switch, and onFresh
      await act(async () => { container.querySelector('.k-cp-model')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-mpop'));
      assert.equal(hasOverlay(), true);
      const opusRow = container.querySelectorAll('.k-mrow').find((n) => n.textContent.includes('Opus 5.5'))!;
      await act(async () => { opusRow.dispatchEvent({ type: 'click', bubbles: true }); });
      const highEffort = container.querySelector('.k-seg')!.querySelectorAll('button').find((n) => n.textContent === 'High')!;
      await act(async () => { highEffort.dispatchEvent({ type: 'click', bubbles: true }); });
      const thinkSwitch = container.querySelector('[role="switch"]')!;
      assert.equal(thinkSwitch.getAttribute('aria-checked'), 'true');
      await act(async () => { thinkSwitch.dispatchEvent({ type: 'click', bubbles: true }); });
      const freshBtn = container.querySelectorAll('button').find((n) => n.textContent === 'Start fresh')!;
      await act(async () => { freshBtn.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.deepEqual(optionCalls, [['model', 'opus'], ['effort', 'high'], ['thinking', 'off']]);
      assert.equal(freshCalls, 1);

      // Switching draftKey closes whoOpen cleanly
      await act(async () => { renderDesk({ draftKey: 's2' }); });
      assert.equal(container.querySelector('.k-mpop'), null);

      // While busy + underlying SlideOver open: opening via memory ring and pressing Escape on focused textarea closes ONLY .k-mpop
      await act(async () => { renderDesk({ withDrawer: true, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }); });
      await act(async () => { container.querySelector('.k-cp-mem')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-mpop'));
      const box = container.querySelector('[aria-label="Message"]')!;
      box.focus();
      await act(async () => { box.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(container.querySelector('.k-mpop'), null, 'Escape closed .k-mpop');
      assert.equal(drawerClosed, 0, 'underlying SlideOver stayed open');
      assert.equal(stopCalls, 0, 'Escape did not abort busy turn while .k-mpop was open');

      // Pressing Escape when only SlideOver drawer is open closes the drawer, still without aborting busy turn from textarea when overlay exists
      await act(async () => { box.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(drawerClosed, 1);
      assert.equal(stopCalls, 0);

      // Pressing Escape with no overlay open while busy calls onStop
      await act(async () => { renderDesk({ withDrawer: false, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }); });
      const box2 = container.querySelector('[aria-label="Message"]')!;
      box2.focus();
      await act(async () => { box2.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(stopCalls, 1);

      // Busy + onInterrupt renders Stop + Queue|Steer split button cleanly
      await act(async () => { renderDesk({ onInterrupt: noop, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }); });
      assert.ok(container.querySelector('.k-stop'));
      const splitArrow = container.querySelector('.k-split-arrow')!;
      assert.ok(splitArrow);
      await act(async () => { splitArrow.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-ways')!.querySelector('[role="menuitem"]'));

      // Mobile sheet: Escape leaves sheet open while an open .k-select-list exists, then closes sheet once listbox closes
      await act(async () => { renderDesk({ narrow: true }); });
      await act(async () => { container.querySelector('.k-cp-model')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'));
      const list = dom.doc.createElement('ul');
      list.className = 'k-select-list';
      dom.doc.body.appendChild(list);
      await act(async () => { dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'), 'Escape did not close sheet while select list open');
      list.setAttribute('hidden', '');
      await act(async () => { dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(container.querySelector('.k-sheet'), null, 'Escape closed mobile options sheet');
    } finally {
      await act(async () => root.unmount());
      dom.restore();
    }
  });
});
