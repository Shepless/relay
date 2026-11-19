import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import { RunTasks } from '../board/RunView';
import { rememberedSession } from '../bridge';
import { Markdown } from '../Markdown';
import { NowLine, StartForm } from './ChatView';
import { Previews, Steps, TurnView, flowOf, pagesIn, parseMail, stepTitle, type ItemActions } from './Items';
import { buildTranscript, chatStatus } from './model';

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
    assert.deepEqual(chatStatus(session('working'), turns, items), { busy: true, queued: 1, openQuestions: 0, held: false, needsResume: false });
    assert.deepEqual(chatStatus(session('idle'), [turns[0], turns[1]], items), { busy: false, queued: 1, openQuestions: 0, held: true, needsResume: false });
    assert.equal(chatStatus(session('interrupted'), [turns[1]], items).needsResume, true);
  });

  test('work passing between agents is a card that says who and what: a report back, a question, a task', () => {
    const draw = (payload: Record<string, unknown>, more: Partial<ItemActions> = {}) => {
      const [block] = buildTranscript([turn('t1', 1, 'mail', 'ended')], [item('user_message', 't1', payload), item('assistant_message', 't1', { text: 'Thanks.' })]);
      return renderToStaticMarkup(<TurnView block={block} actions={{ ...actions, agent: 'Lead', iconOf: (name) => ({ Coder: 'code', Lead: 'compass' })[name], ...more }} />);
    };
    // A report back: folded, green, with the subject in the line and the whole report one click away
    const back = draw({ text: '[worker_done] Coder finished: Add the parser\n\nIt is **done**.\n- a.ts', source: 'mail', from: 'Coder' });
    assert.match(back, /<details class="handover back"><summary><span class="agent-face" aria-hidden="true"><span class="codicon codicon-code" aria-hidden="true"><\/span><\/span><span class="handover-who"><b>Coder<\/b> reported back<\/span><span class="handover-subject">Coder finished: Add the parser<\/span><span class="codicon codicon-reply"/);
    assert.match(back, /<div class="handover-body"><div class="md"><p>It is <strong>done<\/strong>\.<\/p>/);
    assert.equal(back.includes('[worker_done]'), false);
    // Then the agent that received it speaks, under its own name
    assert.match(back, /<\/details><div class="byline"><span class="agent-face" aria-hidden="true"><span class="codicon codicon-compass" aria-hidden="true"><\/span><\/span><span class="node-agent">Lead<\/span><\/div><div class="message">/);
    assert.match(draw({ text: '[question] Question about: build it\n\nTabs or spaces?', source: 'mail', from: 'Coder' }), /<details class="handover">.*<b>Coder<\/b> has a question/);
    assert.match(draw({ text: '[escalation] Coder was interrupted: x\n\nThe window closed.', source: 'mail', from: 'Relay' }), /<details class="handover alert">.*codicon-bell.*<b>Relay<\/b> needs your attention/);
    // In the helper's own chat, the task it was given is open to read
    assert.match(draw({ text: 'Add the parser\n\nWrite a.ts', source: 'dispatch', from: 'Lead' }, { agent: 'Coder' }), /<details class="handover" open=""><summary>.*<b>Lead<\/b> gave it this task<\/span><span class="handover-subject">Add the parser<\/span>/);
    // A plain message with no kind still reads
    assert.match(draw({ text: 'Task 4 is done.', source: 'mail', from: 'Coder' }), /<b>Coder<\/b> sent a message<\/span><span class="handover-subject">Task 4 is done\.<\/span>/);
    assert.deepEqual(parseMail('[answer] Re: x\n\nSpaces.\nAlways.'), { kind: 'answer', subject: 'Re: x', body: 'Spaces.\nAlways.' });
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
    const seen: string[] = [];
    const can = { ...actions, agent: 'Lead', preview: (page: string) => void seen.push(page) };
    assert.match(renderToStaticMarkup(<Previews pages={['design/calculator/mockup.html']} actions={can} />), /<div class="previews"><button type="button" class="btn sm preview" title="Show design\/calculator\/mockup\.html as a page">.*Preview calculator\/mockup\.html<\/button><\/div>/);
    assert.equal(renderToStaticMarkup(<Previews pages={['a.html']} actions={actions} />), '');
    // Where a helper reports back: the button is on show without opening the report
    const [back] = buildTranscript([turn('t1', 1, 'mail', 'ended')], [item('user_message', 't1', { text: '[worker_done] UIDesigner finished\n\nSee `design/calculator/mockup.html`.', source: 'mail', from: 'UIDesigner' })]);
    assert.match(renderToStaticMarkup(<TurnView block={back} actions={can} />), /<\/details><div class="previews"><button type="button" class="btn sm preview"/);
    // In the reply's summary, and under the files a reply changed
    const [told] = buildTranscript([turn('t2', 2, 'user', 'ended')], [item('user_message', 't2', { text: 'go' }), item('summary', 't2', { text: 'Mock-up at design/calculator/mockup.html' }), item('edits', 't2', { files: [{ path: 'design/calculator/mockup.html', status: 'added', added: 40, removed: 0 }, { path: 'old.html', status: 'deleted', added: 0, removed: 3 }, { path: 'a.ts', status: 'modified', added: 1, removed: 1 }] })]);
    const html = renderToStaticMarkup(<TurnView block={told} actions={can} />);
    assert.equal(count(html, 'class="btn sm preview"'), 2);
    assert.equal(html.includes('Preview old.html'), false);
  });

  test('the foot of a chat says what is happening now: working, waiting on helpers, or nothing', () => {
    const line = (props: Parameters<typeof NowLine>[0]) => renderToStaticMarkup(<NowLine {...props} />);
    assert.match(line({ agent: 'Lead', busy: true, waitingOn: ['Coder'], asking: false }), /Lead is working…/);
    assert.match(line({ agent: 'Lead', busy: false, waitingOn: ['UIDesigner'], asking: false }), /Lead is waiting for UIDesigner\. Its report will arrive here, and Lead carries on then\. You do not need to do anything\./);
    assert.match(line({ agent: 'Lead', busy: false, waitingOn: ['Coder', 'Critic', 'Tester'], asking: false }), /waiting for Coder, Critic and Tester\. Their reports/);
    assert.deepEqual([line({ agent: 'Lead', busy: false, waitingOn: [], asking: false }), line({ agent: 'Lead', busy: true, waitingOn: [], asking: true })], ['', '']);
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
    assert.match(open, /<div class="question question-open" role="alert"><div class="question-head"><div class="label">Permission needed<\/div><\/div><div class="question-title">Run npm test<\/div>/);
    assert.match(open, /<button type="button" class="primary">Allow<\/button><button type="button" class="secondary">Reject<\/button>/);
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
    assert.match(free, /<textarea class="question-input" rows="2" placeholder="Type your answer" aria-label="Your answer"><\/textarea><button type="button" class="primary" disabled="">Answer<\/button><span class="hint">Or just reply in the chat below\.<\/span>/);
    const choice = draw({ questionKind: 'choice', options: [{ id: 'a', label: 'A' }] });
    assert.match(choice, /<button type="button" class="primary">A<\/button><span class="hint">Or reply in the chat below to set this aside\.<\/span>/);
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
    assert.match(html, /<div class="summary"><div class="md"><p><strong>Requested → Done<\/strong><\/p><ul><li><span>do it → done<\/span><\/li><\/ul><\/div><\/div>/);
    assert.match(html, /<div class="label">2 files changed<\/div>/);
    assert.match(html, /<span class="edit-path">src\/a\.ts<\/span><span class="edit-status"><\/span><span class="edit-counts">\+3 −1<\/span>/);
    assert.match(html, /<span class="edit-path">pic\.png<\/span><span class="edit-status">added<\/span><span class="edit-counts">binary<\/span>/);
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
    assert.match(html, /<button type="button" class="link">Open its chat<\/button>/);
    // A failed worker never reads as done
    assert.equal(html.includes('Done'), false);
    const waiting = renderToStaticMarkup(<TurnView block={block} actions={{ ...actions, workers: new Map([['d1', { ...workers.get('d1')!, dispatchState: 'ready', sessionState: 'needs_user' }]]) }} />);
    assert.match(waiting, /class="worker worker-ready worker-needs-user"/);
    assert.match(waiting, /<span class="tool-state">Needs you<\/span>/);
  });

  test('the run view shows each attempt with the state the store holds: a failed attempt reads failed', () => {
    const data = {
      run: { id: 'r1' },
      tasks: [{ id: 't1', title: 'Add the parser', role: 'build', state: 'failed' }],
      dispatches: [
        { id: 'd1', taskId: 't1', attempt: 1, agentName: 'Coder', sessionId: 's1', state: 'failed', lastError: 'no_report' },
        { id: 'd2', taskId: 't1', attempt: 2, agentName: 'Coder', sessionId: null, state: 'stop_unknown', lastError: null },
      ],
    } as unknown as Parameters<typeof RunTasks>[0]['data'];
    const html = renderToStaticMarkup(<RunTasks data={data} onOpen={() => undefined} />);
    assert.match(html, /<tr class="task-failed"><td>Add the parser<\/td><td>build<\/td><td class="state">failed<\/td>/);
    assert.match(html, /Coder: failed \(no_report\)/);
    assert.match(html, /Coder \(attempt 2\): lost track: could not be seen to stop/);
    assert.equal(/succeeded|completed/.test(html), false);
  });

  test('a new chat is one screen: say what you want, see who starts, and go; recent chats are one click away', () => {
    const draw = (more: Partial<Parameters<typeof StartForm>[0]> = {}) =>
      renderToStaticMarkup(
        <StartForm
          agents={[{ name: 'Lead', runnerKind: 'claude', description: 'Plans the work', icon: 'compass', isDefault: true, runsOn: 'Claude Code · fable · medium' }, { name: 'Coder', runnerKind: 'claude', description: 'Writes code' }, { name: 'Claude Code', runnerKind: 'claude', plain: true }]}
          folders={[{ name: 'app', path: '/work/app' }]}
          recent={[{ ...session('idle'), id: 'old', updatedAt: 0, runner: { autoTitle: 'Fix the parser' } }]}
          agent="Lead"
          folder="/work/app"
          text=""
          starting={false}
          problem={undefined}
          now={3 * 60 * 60_000}
          onAgent={() => undefined}
          onFolder={() => undefined}
          onText={() => undefined}
          onStart={() => undefined}
          onOpen={() => undefined}
          {...more}
        />,
      );
    const html = draw();
    assert.match(html, /<h1>What do you want to do\?<\/h1>/);
    assert.match(html, /placeholder="Describe the work\. Lead plans it and brings in the right agents\."/);
    assert.match(html, /<span class="hint">Starts with Lead, on Claude Code · fable · medium<\/span>.*<button type="button" class="btn primary">Start without a message<\/button>/);
    // Agents and AI tools are separate groups; an agent's card says what it runs on
    assert.match(html, /<h2>Start with an agent<\/h2>.*Lead.*<span class="start-agent-on">Claude Code · fable · medium<\/span>.*Coder.*<h2>Or chat with an AI tool directly<\/h2>.*class="start-agent plain">.*codicon-plug.*Claude Code/);
    // An agent brings its own model: nothing to pick. A plain chat with a tool lets the user pick model and effort
    assert.equal(html.includes('aria-label="Model"'), false);
    const plain = draw({ agent: 'Claude Code', offers: { models: [{ id: 'opus', label: 'Opus 5.5' }], efforts: ['low', 'high'] }, model: 'opus' });
    assert.match(plain, /<select aria-label="Model" title="Model"><option value="">Its usual model<\/option><option value="opus" selected="">Opus 5\.5<\/option><\/select><select aria-label="How hard it thinks"[^>]*><option value="" selected="">Its usual effort<\/option><option value="low">low<\/option><option value="high">high<\/option><\/select>/);
    assert.equal(plain.includes('Starts with'), false);
    assert.match(html, /<button type="button" role="radio" aria-checked="true" class="start-agent selected">.*codicon-compass.*<span class="node-agent">Lead<\/span><span class="start-agent-desc">Plans the work<\/span>/);
    assert.match(html, /<button type="button" role="radio" aria-checked="false" class="start-agent">.*codicon-person.*Coder/);
    assert.match(html, /Or carry on with a recent chat<\/h2><button type="button" class="hist-row">.*<span class="hist-title">Fix the parser<\/span><span class="hint">Lead · Idle<\/span>.*<span class="node-time">3 h ago<\/span>/);
    // One folder: nothing to choose. With a message, the button just says Start
    assert.equal(html.includes('<select'), false);
    assert.match(draw({ text: 'Add a parser', agent: 'Coder' }), /placeholder="Tell Coder what you need\."[^>]*>Add a parser<\/textarea>.*class="btn primary">Start<\/button>/);
    assert.match(draw({ folders: [], folder: '' }), /Open a folder first.*<button type="button" class="btn primary" disabled="">/);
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
});
