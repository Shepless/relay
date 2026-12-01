import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LoopStory, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item } from '../../../src/shared/contracts/journal';
import { TurnView, type ItemActions } from '../chat/Items';
import { chatTitle, titleFrom } from '../../../src/shared/title';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import type { TopicEdit } from '../../../src/shared/contracts/knowledge';
import { TopicForm, TopicRead, TopicText, linkActions } from './TopicEditor';
import { linksIn } from '../Markdown';
import { VersionBlock, tightest } from './Subscriptions';
import type { JobNode, JobView } from '../../../src/shared/contracts/jobView';
import { Inspector, JobGraph } from '../board/JobGraph';
import { fitTo, layoutGraph, zoomAt } from '../graph/layout';


const node = (agent: string, more: Partial<WorkNode> = {}): WorkNode => ({ sessionId: agent.toLowerCase(), agent, headline: null, state: 'idle', activity: 'Ready', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [], ...more });
const story = (more: Partial<LoopStory> = {}): LoopStory => ({ loopId: 'l1', runId: 'r1', title: 'Add the parser', state: 'running', tries: 2, maxTries: 3, lines: [{ attempt: 1, text: 'Coder built it · tests failed (2) → sent back' }, { attempt: 2, text: 'Coder is fixing' }], dispatchIds: ['d1', 'd2'], endedReason: null, reportPath: null, startedAt: 0, endedAt: null, ...more });

suite('Cockpit and agent cards', () => {
  test('the limit closest to running out is the one a subscription leads with', () => {
    const row = (label: string, usedPercent: number) => ({ runnerKind: 'claude', label, usedPercent, resetsAt: null, status: null, updatedAt: 0 });
    assert.deepEqual([tightest([row('Current session', 12), row('Current week (all models)', 91.4)])?.label, tightest([])], ['Current week (all models)', undefined]);
  });

  test('a subscription\'s version is said plainly, with the one thing to do about it', () => {
    const base = { name: 'Claude Code', kind: 'claude', account: null, command: 'npx x', working: 0, usageSupported: true, limits: [], models: [], modelsState: 'read' as const, agents: [] };
    const none = { update: () => undefined, refresh: () => undefined, readModels: () => undefined, signIn: () => undefined, edit: () => undefined, remove: () => undefined };
    const draw = (version: Partial<Subscription['version']>) => renderToStaticMarkup(<VersionBlock sub={{ ...base, version: { kind: 'fixed', current: '0.108.1', available: null, trying: null, note: null, ...version } }} actions={none} />);
    // Up to date: nothing to do
    const current = draw({});
    assert.match(current, /<div class="version-line good">.*Version <b>0\.108\.1<\/b>\. Up to date\. It stays on this version until you choose to update\./);
    assert.equal(/Update available|Update to/.test(current), false);
    // A newer tested version: one button
    const newer = draw({ available: '0.109.0' });
    assert.match(newer, /You are on <b>0\.108\.1<\/b>\. Version <b>0\.109\.0<\/b> is available\..*<button type="button" class="k-btn k-btn-primary">.*Update to 0\.109\.0<\/button>.*only switches if it starts/);
    // While it is tried, nothing else is offered
    const trying = draw({ available: '0.109.0', trying: '0.109.0', note: { text: 'old', bad: false, undo: null } });
    assert.match(trying, /Trying 0\.109\.0….*keeps working on its current version meanwhile/);
    assert.equal(/Update to|old/.test(trying), false);
    // What the update did, and a way back when it worked
    assert.match(draw({ current: '0.109.0', note: { text: 'Claude Code is now on 0.109.0. It was tried first and it started.', bad: false, undo: '0.108.1' } }), /<div class="version-note" role="status">.*now on 0\.109\.0.*<button type="button" class="k-btn k-btn-quiet">Go back to 0\.108\.1<\/button>/);
    assert.match(draw({ available: '0.109.0', note: { text: '0.109.0 did not start, so Claude Code stays on 0.108.1. Nothing was changed.', bad: true, undo: null } }), /<div class="version-note bad" role="status">.*Nothing was changed\./);
    // Taking every release: the risk is said, and the safe choice is one button
    const floating = draw({ kind: 'newest', current: null, available: '0.108.1' });
    assert.match(floating, /<div class="version-line warn">.*Always the newest version.*stops working until it is fixed.*Stay on 0\.108\.1, the tested version<\/button>/);
    assert.match(draw({ kind: 'own', current: null }), /Claude Code looks after its own updates\. There is nothing to do here\./);
  });

  test('a topic\'s page says what it is, when agents get it, how it is kept right, and lists its files to open', () => {
    const topic: TopicEdit = { name: 'payments', scope: 'project', settings: { title: 'Payments', description: 'How cards are taken', covers: ['src/pay'], everyone: false, reviewEvery: '90d', minEffort: '', reviewers: ['Security', 'Gone'] }, files: [{ rel: 'overview.md', heading: 'How it works', tokens: 1500 }], owners: ['Coder'], agents: ['Coder', 'Security'], upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null } };
    const none = () => undefined;
    const html = renderToStaticMarkup(<TopicForm topic={topic} settings={topic.settings} onChange={none} onOpenFile={none} onAddFile={none} onOpenAgent={none} />);
    assert.match(html, /<span class="k-field-name">Name<\/span><input type="text" value="Payments"\/>/);
    assert.match(html, /<input type="text" aria-label="Path 1" placeholder="src\/payments" value="src\/pay"\/>.*Add a path<\/button>/);
    assert.match(html, /An agent whose task names a file under one of these starts with this topic\./);
    assert.match(html, /<button type="button" class="k-chip k-chip-go" title="Open Coder">Coder<\/button>/);
    assert.match(html, /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Every 90 days<\/span><\/li>/);
    // Reviewers are ticked from the team; one that is gone can still be unticked
    assert.match(html, /<input type="checkbox"\/>Coder<\/label><label class="check"><input type="checkbox" checked=""\/>Security<\/label><label class="check"><input type="checkbox" checked=""\/>Gone \(not found\)<\/label>/);
    assert.match(html, /<button type="button" class="topic-file" title="Open this file">.*<span class="file-ref">overview\.md<\/span><span class="topic-file-heading">How it works<\/span><span class="node-time">about 1\.5k tokens<\/span><\/button>.*Add a file<\/button>/);
    assert.match(renderToStaticMarkup(<TopicForm topic={{ ...topic, files: [], owners: [] }} settings={{ ...topic.settings, covers: [] }} onChange={none} onOpenFile={none} onAddFile={none} onOpenAgent={none} />), /No files yet\./);
    // Read (the owner, 2026-11-29): a few sentences of what is set beyond the usual, then what agents are told, a file at a time; nothing to change
    const read = renderToStaticMarkup(<TopicRead topic={topic} settings={topic.settings} used={11} onOpenFile={none} />);
    assert.doesNotMatch(read, /<input|k-select-btn|<textarea|Add a path|Add a file|k-panel/);
    assert.match(read, /<p class="topic-says">Given for work on src\/pay · Coder has it as their own · checked again every 90 days · Security and Gone must review changes to what it covers · used 11 times\.<\/p>/);
    assert.match(read, /overview\.md · about 1\.5k tokens.*>Open<\/button>/);
    assert.match(renderToStaticMarkup(<TopicRead topic={{ ...topic, owners: [], files: [] }} settings={{ ...topic.settings, covers: [], reviewEvery: '', reviewers: [] }} onOpenFile={none} />), /Given when a task or an agent names it · checked again when something it points to changes\.<\/p><p class="k-hint">No files yet\. Edit adds one\.<\/p>/);
  });

  test('a topic of many files (the owner, 2026-11-30): a list at the left, a row a file by its label, never tabs and never a file\'s first line; its size once, on its row; the open file at its right', () => {
    const upkeep = { state: 'none' as const, kind: null, why: '', since: null, sessionId: null };
    // As tiktok's "Project" topic: role files that all open with the same sentence, and are named by the host's one rule (`fileLabels`)
    const roles = ['architect', 'backend', 'frontend', 'security', 'qa', 'devops', 'designer', 'data', 'mobile', 'docs', 'release'];
    const opening = 'Read [AGENTS.md](../../AGENTS.md), [specification](../../docs/SPECIFICATION.md),';
    const files = [{ rel: 'current-state.md', heading: 'Where the project is', label: 'Current state', tokens: 1200 }, ...roles.map((role, index) => ({ rel: `role-${role}.md`, heading: opening, label: `Role: ${role}`, tokens: 254 + index }))];
    const topic: TopicEdit = { name: 'project', scope: 'project', settings: { title: 'Project', description: '', covers: [], everyone: true, reviewEvery: '', minEffort: '', reviewers: [] }, files, owners: [], agents: [], upkeep };
    const html = renderToStaticMarkup(<TopicRead topic={topic} settings={topic.settings} onOpenFile={() => undefined} />);
    assert.doesNotMatch(html, /role="tab"|k-tabs|k-tab\b|Read \[AGENTS|\]\(|AGENTS\.md/, 'no tabs, and no file\'s first line or markdown anywhere');
    const rows = [...html.matchAll(/<button type="button" class="k-fitem"( aria-current="true")? title="([^"]+)"><span class="k-fitem-name">([^<]+)<\/span><span class="k-fitem-n" title="about ([^"]+) tokens">([^<]+)<\/span><\/button>/g)].map((m) => [m[3], m[2], m[5], !!m[1]]);
    assert.deepEqual(rows.slice(0, 4), [['Current state', 'current-state.md', '1.2k', true], ['Role: architect', 'role-architect.md', '254', false], ['Role: backend', 'role-backend.md', '255', false], ['Role: frontend', 'role-frontend.md', '256', false]]);
    assert.equal(rows.length, 12);
    assert.equal(new Set(rows.map((row) => row[0])).size, 12, 'no two rows read the same');
    // One list, then the open file: its path and Open, with its size not said a second time
    assert.match(html, /<div class="k-tfiles"><nav class="k-flist" aria-label="Its files"><div class="k-label"><span>Its files<\/span><span>tokens<\/span><\/div><button.*<\/nav><div class="k-fpage"><div class="k-line topic-file-line"><span class="k-hint">current-state\.md<\/span><button[^>]*>Open<\/button><\/div><\/div><\/div>$/);
    assert.equal((html.match(/about 1\.2k tokens/g) ?? []).length, 1);
    // A file with no label from the host (an older one) is its path, not its first line
    assert.match(renderToStaticMarkup(<TopicRead topic={{ ...topic, files: files.map(({ label: _label, ...file }) => file) }} settings={topic.settings} onOpenFile={() => undefined} />), /<span class="k-fitem-name">role-qa\.md<\/span>/);
  });

  test('the links in a knowledge file work: another file of the topic is shown in place, a file of the project opens in the viewer, the web in the browser; one that is not there is its words with "missing"; the page itself never goes anywhere', () => {
    const links = [
      { href: '../../AGENTS.md', to: 'file' as const, path: '/p/AGENTS.md' },
      { href: 'domain/guide.md', to: 'topic' as const, rel: 'domain/guide.md' },
      { href: 'https://example.com/x', to: 'web' as const },
      { href: '../../docs/IMPLEMENTATION_PLAN.md', to: 'missing' as const },
      { href: '#how', to: 'none' as const },
    ];
    const done: string[] = [];
    const act = { show: (rel: string) => void done.push(`show ${rel}`), openPath: (file: string) => void done.push(`open ${file}`), openWeb: (url: string) => void done.push(`web ${url}`) };
    const { plain, follow } = linkActions(links, act);
    for (const href of ['../../AGENTS.md', 'domain/guide.md', 'https://example.com/x', '../../docs/IMPLEMENTATION_PLAN.md', '#how', 'not/looked/up.md']) {
      follow(href);
    }
    assert.deepEqual(done, ['open /p/AGENTS.md', 'show domain/guide.md', 'web https://example.com/x'], 'a missing one, a place in the page and one not looked up do nothing');
    assert.deepEqual([...plain], [['../../docs/IMPLEMENTATION_PLAN.md', 'missing'], ['#how', 'text']]);
    const text = 'Read [AGENTS.md](../../AGENTS.md), the [implementation plan](../../docs/IMPLEMENTATION_PLAN.md), the [domain guide](domain/guide.md), [how](#how) and <https://example.com/x>.\n\n- in a list: [again](../../AGENTS.md)\n';
    assert.deepEqual(linksIn(text), ['../../AGENTS.md', '../../docs/IMPLEMENTATION_PLAN.md', 'domain/guide.md', '#how', 'https://example.com/x']);
    const html = renderToStaticMarkup(<TopicText text={text} links={links} act={act} />);
    // A link that goes somewhere is Relay's to open: its address is never the page's to follow
    assert.equal((html.match(/<a href="#" title="[^"]+">/g) ?? []).length, 4);
    assert.doesNotMatch(html, /href="(?!#")/, 'no address the window itself could go to');
    assert.match(html, /<a href="#" title="\.\.\/\.\.\/AGENTS\.md">AGENTS\.md<\/a>/);
    // Not there: its words, and a small mark; not a link
    assert.match(html, /<span class="md-nolink" title="\.\.\/\.\.\/docs\/IMPLEMENTATION_PLAN\.md is not there">implementation plan<span class="k-missing">missing<\/span><\/span>/);
    assert.match(html, /<span title="#how">how<\/span>/);
  });

  test('a chat is listed by its title: the name the user gave it, else what was first asked', () => {
    assert.deepEqual([chatTitle({ runner: null }), chatTitle({ runner: { autoTitle: 'Add a parser' } }), chatTitle({ runner: { autoTitle: 'Add a parser', title: ' Parser work ' } }), chatTitle({ runner: { autoTitle: 'Add a parser', title: '' } })], [undefined, 'Add a parser', 'Parser work', 'Add a parser']);
    assert.deepEqual([titleFrom('\n  Add a parser \nwith tests'), titleFrom('x'.repeat(100)).length, titleFrom('  \n')], ['Add a parser', 80, '']);
  });

  test('in a chat, a helper is drawn live from the work tree, and helpers of a build, check and review are inside its one card', () => {
    let ordinal = 0;
    const notice = (payload: Record<string, unknown>): Item => ({ sessionId: 's1', itemId: `n${++ordinal}`, turnId: 't1', ordinal, revision: 1, kind: 'notice', payload, hidden: false, createdAt: 0, updatedAt: 0 });
    const coder = node('Coder', { headline: 'Add the parser', state: 'working', activity: 'Run npm test', since: 0, dispatchId: 'd2' });
    const scout = node('Scout', { headline: 'Find the grammar', state: 'done', dispatchId: 'd9' });
    const chat: ItemActions = {
      cwd: '/work',
      openLink: () => undefined,
      openFile: () => undefined,
      openDiff: () => undefined,
      answer: () => undefined,
      agent: 'Lead',
      nodes: new Map([['d2', coder], ['d9', scout]]),
      loops: new Map([['l1', story()]]),
      inLoop: new Set(['d1', 'd2']),
      openJob: () => undefined,
    };
    const block = { turn: undefined, opening: undefined, summary: undefined, edits: [], entries: [notice({ noticeKind: 'loop', loopId: 'l1' }), notice({ noticeKind: 'worker', dispatchId: 'd1' }), notice({ noticeKind: 'worker', dispatchId: 'd2' }), notice({ noticeKind: 'worker', dispatchId: 'd9' })] };
    const html = renderToStaticMarkup(<TurnView block={block as unknown as Parameters<typeof TurnView>[0]['block']} actions={chat} />);
    // The build's first try, which did not pass, is one red line; the try under way has its own small heading
    assert.match(html, /<div class="tl-row ev tone-failed loop-try"><span class="tl-mark st-failed" aria-hidden="true"><\/span><span class="ev-who">Try 1<\/span><span class="ev-what">Coder built it · tests failed \(2\) → sent back<\/span><\/div><div class="tl-sep"><span>Add the parser · try 2 of 3<\/span><span class="tl-sep-note">Coder is fixing<\/span><\/div>/);
    // The builder appears once, as one line that opens; the helper outside the build has a line of its own
    assert.equal(html.split('Lead → Coder').length - 1, 1);
    assert.match(html, /<details class="tl-row ev handover-line tone-working"><summary><span class="tl-mark st-working" aria-hidden="true"><\/span><span class="ev-who">Lead → Coder<\/span><span class="ev-what">Add the parser<\/span><span class="k-chip tone-working">Working<\/span>.*Right now: Run npm test/);
    assert.match(html, /<details class="tl-row ev handover-line tone-done"><summary><span class="tl-mark st-done" aria-hidden="true"><\/span><span class="ev-who">Lead → Scout<\/span><span class="ev-what">Find the grammar<\/span><span class="k-chip tone-done">Done<\/span>/);
    // While it runs there is no closing line; once approved, one line says so, with the report and the job
    assert.equal(html.includes('loop-end'), false);
    const ended = renderToStaticMarkup(<TurnView block={block as unknown as Parameters<typeof TurnView>[0]['block']} actions={{ ...chat, loops: new Map([['l1', story({ state: 'approved', reportPath: '/r.md', endedAt: 5 })]]) }} />);
    assert.match(ended, /<div class="tl-row ev tone-done loop-end"><span class="tl-mark st-done" aria-hidden="true"><\/span><span class="ev-who">Approved<\/span><span class="ev-what">on try 2<\/span><button type="button" class="k-btn k-btn-quiet">Report<\/button><button type="button" class="k-btn k-btn-quiet">Open the job<\/button><\/div>/);
  });
  const jobNode = (id: string, more: Partial<JobNode> = {}): JobNode => ({ id, kind: 'agent', agent: 'Coder', title: 'Add the parser', role: 'build', state: 'done', word: 'Built', tone: 'done', attempt: 1, loopId: 'l1', sessionId: `s-${id}`, startedAt: 0, endedAt: 65_000, activity: '', detail: { task: 'Write **a.txt**', why: ['opus · high'], knowledge: [], tools: [], files: [], result: null, tests: null, problem: null }, ...more });
  const job = (): JobView => ({
    runId: 'r1',
    title: 'Ship the parser',
    nodes: [
      jobNode('lead', { kind: 'lead', role: 'lead', agent: 'Lead', title: 'Ship the parser', word: 'In charge', tone: 'working', state: 'working', endedAt: null, loopId: null }),
      jobNode('b1'),
      jobNode('c1', { kind: 'tests', role: 'check', agent: 'Tests', title: 'npm test', word: 'Failed (2)', tone: 'failed', state: 'failed', sessionId: null, detail: { task: 'Runs the project\'s tests: npm test', why: [], knowledge: [], tools: [], files: [], result: null, tests: { command: 'npm test', passed: 3, failed: 2 }, problem: null } }),
      jobNode('b2', { word: 'Fixing', tone: 'working', state: 'working', attempt: 2, endedAt: null, activity: 'Edit src/parser.ts', detail: { task: 'Fix the failing check', why: ['opus · high', 'read only'], knowledge: [{ name: 'ingest', reason: 'covers src/parser.ts' }], tools: [{ name: 'Read files', count: 4 }, { name: 'Edited files', count: 2 }], files: ['src/parser.ts'], result: 'Fixed the **empty input** case', tests: null, problem: null } }),
    ],
    edges: [{ from: 'lead', to: 'b1', kind: 'gave' }, { from: 'b1', to: 'c1', kind: 'then' }, { from: 'c1', to: 'b2', kind: 'back' }],
    timeline: [{ at: 0, text: 'Lead gave "Add the parser" to Coder', nodeId: 'b1', tone: 'working' }, { at: 70_000, text: 'Tests failed: 2 failing', nodeId: 'c1', tone: 'failed' }, { at: 90_000, text: '"Add the parser" was approved', nodeId: null, tone: 'done' }],
  });

  test('a graph is laid out by itself: every box has its own place, in the order the arrows run, and every arrow a line', () => {
    const view = job();
    const down = layoutGraph({ nodes: view.nodes.map((entry) => ({ id: entry.id, data: entry })), edges: view.edges }, { direction: 'TB', width: 220, height: 78 });
    const y = (id: string) => down.nodes.find((entry) => entry.id === id)?.y ?? -1;
    assert.deepEqual([y('lead') < y('b1'), y('b1') < y('c1'), y('c1') < y('b2')], [true, true, true]);
    const across = layoutGraph({ nodes: view.nodes.map((entry) => ({ id: entry.id, data: entry })), edges: [...view.edges, { from: 'gone', to: 'b1', kind: 'then' }] }, { direction: 'LR', width: 220, height: 78 });
    const x = (id: string) => across.nodes.find((entry) => entry.id === id)?.x ?? -1;
    assert.deepEqual([x('lead') < x('b1'), x('b1') < x('c1'), x('c1') < x('b2')], [true, true, true]);
    // An arrow to a box that is not there is left out, not drawn to nowhere
    assert.equal(across.edges.length, 3);
    assert.ok(across.edges.every((edge) => /^M\d+ \d+( L\d+ \d+)+$/.test(edge.path)));
    assert.ok(across.width > 3 * 220 && across.height >= 78);
    // The canvas: zooming keeps the point under the pointer where it is, within limits; fitting shows everything, centred, never enlarged
    const zoomed = zoomAt({ x: 10, y: 20, k: 1 }, { x: 110, y: 120 }, 2);
    assert.deepEqual(zoomed, { k: 2, x: -90, y: -80 });
    assert.deepEqual([(110 - zoomed.x) / zoomed.k, (120 - zoomed.y) / zoomed.k], [(110 - 10) / 1, (120 - 20) / 1]);
    assert.deepEqual([zoomAt(zoomed, { x: 0, y: 0 }, 10).k, zoomAt(zoomed, { x: 0, y: 0 }, 0.001).k], [2, 0.25]);
    assert.deepEqual(fitTo({ width: 2000, height: 500 }, { width: 1032, height: 600 }), { k: 0.5, x: 16, y: 175 });
    assert.deepEqual(fitTo({ width: 200, height: 100 }, { width: 1000, height: 600 }), { k: 1, x: 400, y: 250 });
    const canvas = renderToStaticMarkup(<JobGraph view={view} onOpenChat={() => undefined} wide />);
    assert.match(canvas, /<div class="graph-canvas" role="group" aria-label="The job, step by step"><div class="graph" style="[^"]*transform:translate\(0px, 0px\) scale\(1\)">.*aria-label="Zoom in".*aria-label="Zoom out".*aria-label="Fit everything in view".*<span class="graph-zoom">100%<\/span>/);
  });

  test('the job view draws each step as a box that says who, what and how it went, with the story of the job under it', () => {
    const html = renderToStaticMarkup(<JobGraph view={job()} onOpenChat={() => undefined} wide />);
    assert.match(html, /<div class="job wide">.*gave the work.*next step.*sent back.*Drag to move around; pinch, or hold Ctrl and scroll, to zoom\. Click a box to see more\./);
    assert.match(html, /class="job-node tone-edge-done">.*<span class="job-node-agent">Coder<\/span>.*<span class="job-node-time">1m 05s<\/span>.*Add the parser<\/span><span class="k-chip tone-done"> Built<\/span>/);
    assert.match(html, /<span class="job-node-agent">Tests<\/span>.*npm test.*<span class="k-chip tone-failed"> Failed \(2\)<\/span>/);
    assert.match(html, /<span class="k-chip">try 2<\/span>.*relay-mark.*Fixing/);
    assert.match(html, /class="graph-line kind-back" d="M[^"]+" marker-end="url\(#graph-arrow-back\)"/);
    assert.match(html, /What happened<\/h2><ol class="job-timeline"><li class="tone-dot-working">.*Lead gave &quot;Add the parser&quot; to Coder<\/button>.*Tests failed: 2 failing.*<span class="job-line">&quot;Add the parser&quot; was approved<\/span>/);
    // Nothing is picked until a box is clicked
    assert.equal(html.includes('job-inspector'), false);
    assert.match(renderToStaticMarkup(<JobGraph view={job()} onOpenChat={() => undefined} wide={false} initial="c1" />), /<div class="job">.*aria-pressed="true".*<aside class="job-inspector" aria-label="Tests: npm test">.*What ran.*3 passed, 2 failed/);
  });

  test('a picked step shows what it was asked, how it ran, what it was given to know, what it did and what it reported', () => {
    const html = renderToStaticMarkup(<Inspector node={job().nodes[3]} onOpenChat={() => undefined} onClose={() => undefined} />);
    assert.match(html, /<b>Coder<\/b><span class="k-chip">try 2<\/span><span class="k-chip tone-working">Fixing<\/span>/);
    assert.match(html, /Edit src\/parser\.ts.*What it was asked.*Fix the failing check.*What it reported.*<strong>empty input<\/strong>.*How it ran.*opus · high.*read only.*Knowledge it was given.*ingest.*covers src\/parser\.ts.*What it did.*Read files × 4.*Edited files × 2.*Files it changed \(1\).*src\/parser\.ts.*Open its chat/);
    const tests = renderToStaticMarkup(<Inspector node={job().nodes[2]} onOpenChat={() => undefined} onClose={() => undefined} />);
    assert.equal(tests.includes('Open its chat'), false);
  });
});
