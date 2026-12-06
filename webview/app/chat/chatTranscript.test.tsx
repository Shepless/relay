import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Turn } from '../../../src/shared/contracts/journal';
import { rememberedSession } from '../bridge';
import { Markdown } from '../Markdown';
import { JobStrip, NowStrip, SHOWN, StartForm, latest } from './ChatView';
import { NOT_RECALLING, recallStep } from './recall';
import { factsOf, fingerprintOf } from '../failures';
import { Composer, PASTE_FOLD_CHARS, PASTE_FOLD_LINES, shouldFoldPaste } from './Composer';
import { droppedPaths, fileLink } from '../links';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import type { JobView } from '../../../src/shared/contracts/jobView';
import { Previews, QuestionCard, Steps, TurnView, flowOf, opensAsPage, pagesIn, parseMail, stepTitle, type ItemActions, shortIds } from './Items';
import { buildTranscript, builtSlice, chatStatus, exchangesOf, withOpenQuestionsLast } from './model';
import { ExchangeView } from './Exchange';
import { memoryPercent } from '../kit';
import { actions, count, item, resetOrdinal, session, turn } from './chatTestKit';

suite('Chat rendering from journal fixtures', () => {
  setup(() => {
    resetOrdinal();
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
          tiers={{ Lead: 'deep' }}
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
