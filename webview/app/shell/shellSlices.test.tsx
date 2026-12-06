import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityEntry, SliceEvent } from '../../../src/shared/contracts/slices';
import { needsOf } from '../../../src/shared/needs';
import { MilestonePage } from './Sections';
import { milestoneRow } from './Shell';
import { Activity, NeedPage, SLICE_TABS, SliceItem, SliceList, SlicePage, knowledgeByAgent } from './Slices';
import { boardColumnOf, markOf, agoOf, entriesOf, firstSlice, groupOf, inGroup, numberOf, onTheWay, PHASES, phaseOf, reachedAt, standingOf, withQuestions, type SliceEntry } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, entries, entry, event, history, sliceAct, bridge } from './shellTestKit';

suite('The full layout: where a slice is', () => {
  test('a slice is in one phase, named by the only words for it; one with no record is in Plan', () => {
    assert.deepEqual(slices.map(phaseOf), ['done', 'merging', 'failed', 'plan', 'plan', 'plan', 'build', 'plan']);
    assert.equal(phaseOf(slice('00.md', 'Old', 'Done', { checked: true })), 'done', 'ticked off before slices had records');
    assert.deepEqual([phaseOf(slice('09.md', 'Tested', '', { record: record('checking') as never })), phaseOf(slice('09.md', 'Read', '', { record: record('reviewing') as never }))], ['test', 'review']);
  });

  test('its number is the one its spec file starts with, or its place in its milestone', () => {
    assert.deepEqual([numberOf({ specFile: '04-async-queue.md', specPath: 'x' }, 0), numberOf({ specFile: 'queue.md', specPath: 'x' }, 2), numberOf({ specFile: '', specPath: '.relay/m/12_grid.md' }, 0), numberOf({ specFile: '7.md', specPath: 'x' }, 0)], ['04', '03', '12', '07']);
  });

  test('it is listed once: needing you (only when it failed), active, up next, done, or waiting its turn; a plan is never the owner\'s to agree', () => {
    assert.deepEqual(entries.map((candidate) => [candidate.n, candidate.group]), [['01', 'done'], ['02', 'active'], ['03', 'needs'], ['04', 'next'], ['05', 'later'], ['06', 'later'], ['07', 'active'], ['08', 'later']]);
    // Approved by its check: it is merged by Relay, and waits for nobody
    assert.equal(groupOf(slice('x.md', 'X', '', { record: record('merging') as never }), milestone()), 'active');
    // A plan with its checks written is ready to build, agreed or not
    assert.equal(groupOf(slice('05-arcs.md', 'Arcs', '', { status: 'draft' }), milestone({ ready: ['.relay/milestones/v1/05-arcs.md'] })), 'next');
    // Within a group, the one that moved last is first
    assert.deepEqual(inGroup(entries, 'active').map((candidate) => candidate.n), ['02', '07']);
    assert.equal(firstSlice(entries), '.relay/milestones/v1/03-grid.md', 'shown first: what needs you');
    assert.equal(firstSlice(entries.filter((candidate) => candidate.group === 'done' || candidate.group === 'later')), '.relay/milestones/v1/01-core.md');
    assert.equal(firstSlice([]), undefined);
  });

  test('how long ago, in a few characters', () => {
    assert.deepEqual([agoOf(NOW - 20_000, NOW), agoOf(NOW - 14 * MIN, NOW), agoOf(NOW - 3 * 60 * MIN, NOW), agoOf(NOW - 50 * 60 * MIN, NOW), agoOf(NOW + 5000, NOW)], ['just now', '14m ago', '3h ago', '2d ago', 'just now']);
  });
});

suite('The full layout: a slice\'s steps and knowledge', () => {
  test('the slice page\'s tabs, the knowledge its agents were given, and when it reached each step', () => {
    // The slice page's tabs: Steps is where Activity was, and first (docs/design/mockups/slice-timeline.html)
    // (Overview first, then Steps: the owner, 2026-11-30)
    assert.deepEqual(SLICE_TABS.map(([, label]) => label), ['Overview', 'Steps', 'Evidence', 'Changes', 'Git', 'Knowledge', 'Usage']);
    const given = (sessionId: string, agent: string, topic: string, runId = 'r2') => ({ sessionId, agent, role: 'build' as const, task: null, runId, current: runId === 'r2', topic, full: true, hash: 'h', at: 1, characters: 400, notResent: 0 });
    assert.deepEqual(knowledgeByAgent([given('s1', 'Coder', 'old', 'r1'), given('s2', 'Coder', 'queue'), given('s3', 'Reviewer', 'queue'), given('s2', 'Coder', 'media')]).map((group) => [group.agent, group.current, group.rows.map((row) => row.topic)]), [
      ['Coder', false, ['old']],
      ['Coder', true, ['queue', 'media']],
      ['Reviewer', true, ['queue']],
    ]);
    assert.deepEqual(reachedAt(history), { build: NOW - 40 * MIN, test: NOW - 20 * MIN, review: NOW - 15 * MIN, merging: NOW - 4 * MIN, failed: NOW - 6 * MIN, done: NOW - 2 * MIN });
  });

  test('"on the way here" gives its tries, a clash and its retries; nothing when there was none', () => {
    assert.equal(onTheWay(slices[2], history), '3 tries of 3. A clash in index.ts was settled by its builder. Retried once.');
    assert.equal(onTheWay(slices[3], []), '');
  });
});

suite('A slice whose job asks the owner something', () => {
  test('the question is the slice\'s: it waits for the answer and says so, even when its record says failed; the question is not listed a second time', () => {
    const calls: string[] = [];
    const row = (key: string, chatId: string) => ({ key, status: 'needs' as const, title: 'Lead asks', meta: 'The plan contradicts itself. Which way?', actions: [{ label: 'Edit the test', run: () => void calls.push('answered') }, { label: 'Stop', run: noop }], open: noop, chat: { sessionId: 'lead', questionId: 'q1', chatId } });
    const { entries: tied, rest } = withQuestions(entries, [row('need:a', 'chat-3'), row('need:b', 'a-free-chat'), row('need:c', 'chat-1')]);
    // 03 (failed) has it; a question of a free chat, and one in the chat of a slice that is done, stay by themselves
    assert.deepEqual(rest.map((left) => left.key), ['need:b', 'need:c']);
    const failed = tied.find((candidate) => candidate.n === '03') as SliceEntry;
    assert.deepEqual([failed.phase, failed.group, failed.question?.key, standingOf(failed)], ['failed', 'needs', 'need:a', { word: 'Waits for your answer', tone: 'needs' }]);
    assert.equal(tied.filter((candidate) => candidate.question).length, 1);
    // In the list it reads as a question, not a failure; on its page the question is what is asked, with its answers, and no Retry
    const item = renderToStaticMarkup(<SliceItem entry={failed} onPick={noop} now={NOW} />);
    assert.match(item, /rl-is-needs.*<span class="rl-dot rl-dot-needs" aria-hidden="true"><\/span><b>Scrapbook grid<\/b>.*<span class="rl-sub">v1 · waits for your answer, Lead asks<\/span>/);
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={failed} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.match(html, /<h1 class="k-page-title">Slice · v1 · 03<\/h1>.*<div class="k-about"><div class="k-line"><span class="k-hint">Foundation · slice 03<\/span><span class="k-chip k-chip-needs">Waits for your answer<\/span><\/div><h1 class="k-heading">Scrapbook grid<\/h1>/);
    assert.match(html, /Waiting on you<\/h2>.*?<h3>Lead asks<\/h3><p class="rl-need-text">The plan contradicts itself\. Which way\?<\/p><div class="rl-answers"><button[^>]*>Edit the test<\/button><button[^>]*>Stop<\/button><\/div>.*?Its build stopped on this question\. Answering it is all there is to do/);
    assert.doesNotMatch(html, />Retry<\/button>/);
  });

  test('a question goes to the slice whose job asked it; a chat that was cut off is not a question; a chat two open slices share gives it to neither', () => {
    const row = (key: string, chat: Record<string, unknown>) => ({ key, status: 'needs' as const, title: 'Lead asks', actions: [], chat: { sessionId: 'lead', questionId: 'q', ...chat } });
    const one = slice('11-a.md', 'First', 'Failed · x', { record: record('failed', { runId: 'run-a' }) as never, chatId: 'shared' });
    const two = slice('12-b.md', 'Second', 'Build', { record: record('building', { runId: 'run-b' }) as never, chatId: 'shared' });
    const both = entriesOf(plan(milestone({ slices: [one, two] })));
    // Asked in the second slice's job: it is the second slice's, though the first (failed) is listed before it in the same chat
    const byJob = withQuestions(both, [row('need:q', { chatId: 'shared', runId: 'run-b', asks: true })]);
    assert.deepEqual(byJob.entries.map((candidate) => candidate.question?.key ?? null), [null, 'need:q']);
    // Naming no job, in a chat two open slices share: nobody can say whose it is, so it stays by itself
    const shared = withQuestions(both, [row('need:q', { chatId: 'shared', runId: null, asks: true })]);
    assert.deepEqual([shared.entries.map((candidate) => candidate.question?.key ?? null), shared.rest.map((left) => left.key)], [[null, null], ['need:q']]);
    // A chat that was cut off is a problem of the chat's, with "Carry on": not a question the slice waits on
    const cut = withQuestions(both, [row('need:cut', { chatId: 'shared', runId: 'run-b', asks: false })]);
    assert.deepEqual([cut.entries.some((candidate) => candidate.question), cut.rest.length], [false, 1]);
  });
});

suite('Merge first, review after: no step of a slice is the owner\'s', () => {
  // (a store from before 2026-11-29 can still say a slice waits for the owner's review: it is merged when Relay starts)
  const waiting = slice('09-export.md', 'Export presets', 'Merging', {
    record: record('awaiting', { detail: '', updatedAt: NOW - 2 * MIN }) as never,
    outcome: 'Presets can be saved and loaded.',
    checks: [{ id: 'c1', text: 'A preset is saved', kind: 'tests', status: 'met', why: null, evidence: ['a.test.ts'] }, { id: 'c2', text: 'A preset loads', kind: 'product', status: 'met', why: null, evidence: [] }],
    revisions: [{ n: 1, commit: 'a1b2c3d', at: NOW - 2 * MIN, met: 2, total: 2, current: true }],
  } as never);
  const made = entriesOf(plan(milestone({ slices: [waiting] })))[0];
  const render = (tab: 'overview' | 'evidence' | 'steps' | 'git', act = sliceAct) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={made} tab={tab} onTab={noop} act={act} history={[event(1, 'state', 'building', '', 30), event(2, 'state', 'reviewing', '', 10), event(3, 'state', 'merging', '', 2)]} now={NOW} />);

  test('a slice that passed its tests and its check is being merged: it never waits for the owner, on any list, and nothing on its page asks them anything', () => {
    assert.deepEqual([made.phase, made.group, standingOf(made), markOf(made)], ['merging', 'active', { word: 'Merging', tone: 'work' }, 'work']);
    assert.deepEqual(needsOf(plan(milestone({ slices: [waiting] })), undefined), []);
    assert.equal(boardColumnOf(made), 'progress');
    for (const tab of ['overview', 'evidence'] as const) {
      assert.doesNotMatch(render(tab), /Waiting on you|Approve|Ask for changes|Ready for your review|Your Review|Run this slice/, tab);
    }
    assert.match(render('evidence'), /<span>Checks<\/span>/);
  });

  test('its steps are Plan, Build, Test, Check, Merged: the last says Merging while Relay adds it to the project', () => {
    const steps = (html: string) => [...html.matchAll(/<li class="rl-step rl-step-(\w+)"[^>]*>(?:<button type="button" class="k-strip-btn">)?(?:<svg.*?<\/svg>|<span[^>]*><\/span>)?([^<]+)(?:<\/button>)?<\/li>/g)].map((m) => `${m[2]}:${m[1]}`);
    assert.deepEqual(steps(render('overview')), ['Plan:past', 'Build:past', 'Test:past', 'Check:past', 'Merging:now']);
    assert.deepEqual(PHASES, ['plan', 'build', 'test', 'review', 'done']);
    // Being built: the steps ahead are plain, and the last is named for where it ends
    const fresh = entriesOf(plan(milestone({ slices: [slice('10-new.md', 'New', 'Build', { record: record('building') as never })] })))[0];
    const building = renderToStaticMarkup(<SlicePage bridge={bridge} entry={fresh} tab="overview" onTab={noop} act={sliceAct} history={[event(1, 'state', 'building', '', 30)]} now={NOW} />);
    assert.deepEqual(steps(building), ['Plan:past', 'Build:now', 'Test:ahead', 'Check:ahead', 'Merged:ahead']);
    assert.match(render('overview'), /title="Added into your project by Relay once it is proven; a clash is settled by its builder\. Done means merged, nothing else\. Reached 2m ago\."/);
  });

  test('Activity: one timeline under the slice\'s steps, each line its agents\' initials with the kind as a badge, what it holds unfolding from it; every step behind a switch', () => {
    const at = (minutesAgo: number) => NOW - minutesAgo * MIN;
    const one = (step: string, kind: ActivityEntry['kind'], actors: [string, string | null][], parts: ActivityEntry['parts'], minutesAgo: number, more: Partial<ActivityEntry> = {}): ActivityEntry => ({ at: at(minutesAgo), step, try: 1, kind, actors: actors.map(([name, sessionId]) => ({ name, sessionId })), parts, text: '', detail: null, links: {}, ...more });
    const entries = [
      one('Plan', 'plan', [['Relay', null]], [{ words: 'took the plan as written · 2 checks' }], 60, { detail: { text: '# Pin a note\n\nPinned notes come first.' } }),
      one('Build', 'handover', [['Relay', null]], [{ words: 'handed the build to ' }, { name: 'Lead' }], 50),
      one('Build', 'step', [['Coder', 'coder-chat']], [{ words: 'read ' }, { code: 'notes/app.js' }], 45),
      one('Build', 'built', [['Coder', 'coder-chat']], [{ words: 'built it · 2 files ' }, { added: 12, removed: 3 }], 40, { detail: { files: [{ path: 'notes/app.js', added: 10, removed: 3, why: 'A Pin button on each note.' }, { path: 'notes/styles.css', added: 2, removed: 0, why: null }] } }),
      one('Test', 'passed', [['Relay', null]], [{ words: 'ran ' }, { code: 'node --test notes/' }, { words: ' · 23 passed' }], 39),
      one('Check', 'asked', [['Reviewer', 'r-chat'], ['UIDesigner', null]], [{ words: 'asked for changes · round 1' }], 30, { detail: { said: [{ agent: 'Reviewer', text: 'Keep the **edit** open.' }, { agent: 'UIDesigner', text: 'Mark pinned rows.' }] } }),
      one('Build', 'built', [['Coder', 'coder-chat']], [{ words: 'fixed what the reviews asked for · 1 file ' }, { added: 2, removed: 1 }], 20, { try: 2 }),
      one('Merged', 'added', [['Relay', null]], [{ words: 'added it to the project as ' }, { commit: '494aaff' }], 9, { try: 2 }),
      // (after its merge: the knowledge that covers what it changed, checked and corrected by Relay itself)
      one('Merged', 'note', [['Relay', null]], [{ words: 'kept the knowledge up to date · 2 topics checked, 1 updated' }], 8, { try: 2 }),
    ];
    const opened: string[] = [];
    const act = { ...sliceAct, openChat: (id: string) => void opened.push(`chat:${id}`), openFile: (path: string, tab?: string) => void opened.push(`${tab ?? 'file'}:${path}`) };
    const html = renderToStaticMarkup(<Activity entries={entries} files={[]} act={act} now={NOW} />);
    // Grouped under the steps' names, a later try said with its number (only for Build, Test and Check)
    assert.deepEqual([...html.matchAll(/<div class="k-label k-tl-head"><span>([^<]+)<\/span><\/div>/g)].map((m) => m[1]), ['Plan', 'Build', 'Test', 'Check', 'Build · try 2', 'Merged']);
    assert.match(html, /^<div class="k-stack"><div class="k-line"><button type="button" role="switch" class="k-switch" aria-checked="false" aria-label="Show every step" title="Show every step"><\/button><span>Show every step<\/span><span class="k-hint">files read and commands run: 1 more<\/span><\/div><div class="k-tl k-tl-a2">/);
    // One line per entry: the initials (each agent its own colour, in the order they first appear; two for a round two reviewers ruled in), the kind a badge on the last
    assert.match(html, /<span class="k-tl-chips" role="img" aria-label="Asked for changes" title="Asked for changes"><span class="k-tl-chip k-tl-c2">R<\/span><span class="k-tl-chip k-tl-c3">U<span class="k-tl-badge k-tl-bad"><span class="codicon codicon-request-changes" aria-hidden="true"><\/span><\/span><\/span><\/span><span class="k-tl-text"><button type="button" class="k-tl-who" title="Open Reviewer&#x27;s chat in this job">Reviewer<\/button> and <b class="k-tl-who">UIDesigner<\/b> asked for changes · round 1<\/span>/);
    assert.match(html, /<span class="k-tl-chip k-tl-relay">R<span class="k-tl-badge k-tl-done"><span class="codicon codicon-beaker" aria-hidden="true"><\/span><\/span><\/span><\/span><span class="k-tl-text"><b class="k-tl-who">Relay<\/b> ran <code>node --test notes\/<\/code> · 23 passed<\/span><span class="k-tl-when">[^<]+<\/span><\/div>/);
    assert.match(html, /<b class="k-tl-who">Relay<\/b> took the plan as written · 2 checks<\/span><svg class="k-chev"/);
    assert.match(html, /<b class="k-tl-who">Relay<\/b> kept the knowledge up to date · 2 topics checked, 1 updated<\/span>/);
    // (no line of it is the owner's: nothing waited for them)
    assert.doesNotMatch(html, /k-tl-you|Your Review|approved R1/);
    assert.match(html, /<b class="k-tl-who">Relay<\/b> handed the build to <b>Lead<\/b><\/span>/);
    assert.match(html, /built it · 2 files <span class="k-delta" role="img" aria-label="12 lines added, 3 removed">/);
    assert.match(html, /added it to the project as <code class="k-code">494aaff<\/code>/);
    // What it holds unfolds from the line: the plan, the reviewers' words, the files with their reasons (no head: the line says how many)
    assert.match(html, /<details class="k-tl-ev"><summary class="k-tl-line">.*?<\/summary><div class="k-tl-more"><div class="k-tl-md">.*?Pinned notes come first\./);
    assert.match(html, /<div class="k-tl-said"><b>Reviewer<\/b>.*?Keep the <strong>edit<\/strong> open\..*?<div class="k-tl-said"><b>UIDesigner<\/b>/);
    assert.match(html, /<div class="k-tl-more"><div data-diffs=""><div class="k-changes"><section class="k-diff" aria-label="notes\/app.js">.*?<span class="k-diff-who">A Pin button on each note\.<\/span>.*?>Open<\/button><button[^>]*>History<\/button>.*?aria-label="notes\/styles.css">.*?<span class="k-diff-who"><span class="rl-muted">no reason given<\/span><\/span>/);
    assert.doesNotMatch(html, /k-changes-head/);
    // Every step is behind the switch: off, the file read is not there; on, it is a small muted line before what it led to
    assert.doesNotMatch(html, /k-tl-step/);
    const every = renderToStaticMarkup(<Activity entries={entries} files={[]} act={act} now={NOW} every />);
    assert.match(every, /<div class="k-tl-step"><span class="k-tl-dot" aria-hidden="true"><\/span><span class="k-tl-text"><button type="button" class="k-tl-who"[^>]*>Coder<\/button> read <code>notes\/app.js<\/code><\/span><\/div><details class="k-tl-ev"><summary class="k-tl-line"><span class="k-tl-chips" role="img" aria-label="Changes"/);
    // Agents' thinking is never in it, and the same entry is never said twice
    assert.equal((html.match(/asked for changes · round 1/g) ?? []).length, 1);
  });

  test('a milestone never waits for a review: work an earlier version left on its branch that could not be merged is a failure, with buttons that name what they do', () => {
    const failed = milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'the tests fail on the whole milestone', mergeCommit: null, mergedAt: null, failure: { owner: null, branch: null, again: 'Runs the tests on the milestone again.', output: null, tried: [] } } as never });
    const calls: string[] = [];
    const row = milestoneRow(failed, { retryMilestone: (id) => void calls.push(`retry:${id}`), commitFirst: noop, fixMilestone: (id) => void calls.push(`fix:${id}`) }, () => void calls.push('open'));
    assert.deepEqual([row.key, row.status, row.title, row.meta, row.actions.map((action) => action.label)], ['milestone:v1', 'prob', 'Foundation could not be merged', 'The tests fail on the whole milestone.', ['Fix it with Lead', 'Try again', 'See why']]);
    row.actions.forEach((action) => action.run());
    assert.deepEqual(calls, ['fix:v1', 'retry:v1', 'open']);
    // Their own uncommitted changes in the way: the one thing only they can do
    const commit = milestoneRow(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'your uncommitted changes are in the way', mergeCommit: null, mergedAt: null, failure: { owner: 'commit', branch: null, again: '', output: null, tried: [] } } as never }), { retryMilestone: noop, commitFirst: noop });
    assert.deepEqual([commit.status, commit.title, commit.actions.map((action) => action.label)], ['prob', 'Foundation could not be merged: your changes are in the way', ['Commit and carry on']]);
    // One a store from before still calls "awaiting" asks nothing: it is brought in when Relay starts
    const awaiting = milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'awaiting', reason: null, mergeCommit: null, mergedAt: null } });
    assert.deepEqual(needsOf(plan(awaiting), undefined).filter((need) => need.about === 'milestone'), []);
    const html = renderToStaticMarkup(<MilestonePage milestone={awaiting} entries={entries} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={{ retry: noop, retryMilestone: noop, commitFirst: noop }} now={NOW} />);
    assert.doesNotMatch(html, /Waiting on you|Approve|Ask for changes|Run this milestone/);
  });
});

suite('The full layout: the Slices list and the slice page', () => {
  test('the list: Needs you, Working, Up next, and Done only when asked for; each group plain, each row a dot, its title and one line', () => {
    const others = [milestoneRow(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'commit first: your uncommitted changes to notes.txt are in the way', mergeCommit: null, mergedAt: null, failure: { owner: 'commit', branch: null, again: 'Merges it again.', output: null, tried: [] } } }), { retryMilestone: noop, commitFirst: noop })];
    const html = renderToStaticMarkup(<SliceList entries={entries} selected=".relay/milestones/v1/03-grid.md" onPick={noop} top={<div id="run" />} others={others} now={NOW} />);
    // (a group is plain in the list: no box, a quiet heading, what it holds always said on its right; running the product is under Product)
    assert.match(html, /^<header class="k-pagebar"><h2>Home<\/h2><\/header><div id="run"><\/div><section class="k-panel k-panel-plain" aria-label="Needs you" data-open="true"><div class="k-ph"><button type="button" class="k-ph-toggle k-ph-whole" aria-expanded="true"[^>]*><span class="codicon codicon-chevron-down k-chev" aria-hidden="true"><\/span><span class="k-ph-title">Needs you<\/span><span class="k-ph-hint">1 to decide · 1 problem<\/span><\/button><\/div><div class="k-pb">/);
    // Each slice: how it stands as a dot (a spinner while worked on), its title, how long ago it moved, then one line: its milestone and what is happening
    const items = [...html.matchAll(/<button type="button" class="rl-item rl-item-slice rl-is-(\w+)"( aria-current="true")? title="([^"]*)"><span class="(?:rl-dot rl-dot-\w+|k-spin rl-dot)" aria-hidden="true"><\/span><b>(.*?)<\/b><span class="rl-ago">(.*?)<\/span><span class="rl-sub[^"]*">(.*?)<\/span>/g)].map((m) => [m[4], m[1], m[3], m[6], m[5], !!m[2]]);
    assert.deepEqual(items, [
      ['Scrapbook grid', 'bad', 'Failed: Scrapbook grid', 'v1 · failed, The tests still fail after 3 tries (npm test)', '12m ago', true],
      // (a plan is never under Needs you: nothing is agreed before a build)
      ['Job queue', 'work', 'Merging: Job queue', 'v1 · merging, Settling a clash in index.ts, then the tests again', '1m ago', false],
      ['Timeline', 'work', 'Building: Timeline', 'v1 · building, Try 2 of 3, fixing what the review asked for', '5m ago', false],
    ]);
    // Something that needs you and is not a slice is one plain item; its buttons are on its own page, in the middle
    assert.match(html, /<button type="button" class="rl-item rl-item-need"><span class="rl-dot rl-dot-\w+" aria-hidden="true"><\/span><b>Foundation could not be merged: your changes are in the way<\/b><span class="rl-ago"><\/span><span class="rl-sub">Commit first: your uncommitted changes to notes\.txt are in the way\.<\/span><\/button>/);
    assert.doesNotMatch(html, /Commit and carry on/);
    const picked = renderToStaticMarkup(<SliceList entries={entries} selected=".relay/milestones/v1/03-grid.md" onPick={noop} others={others} need="milestone:v1" now={NOW} />);
    assert.equal((picked.match(/aria-current="true"/g) ?? []).length, 1, 'the open one is marked, and the slice is not');
    assert.match(picked, /class="rl-item rl-item-need" aria-current="true"/);
    // Its page: what is asked, whole, every answer, and a way to its chat. Nothing else.
    const page = renderToStaticMarkup(<NeedPage bridge={bridge} row={{ key: 'need:1', status: 'needs', title: 'Lead asks', meta: 'Which name?\nPick one.', actions: ['One', 'Two', 'Three', 'Four'].map((label) => ({ label, run: noop })), open: noop, chat: { sessionId: 's1', questionId: 'q1' } }} />);
    assert.match(page, /^<h1 class="k-page-title">Lead asks<\/h1><footer class="editor-actions"><button[^>]*>Open its chat<\/button><\/footer><div class="k-about"><div class="k-line"><span class="k-chip k-chip-lg k-chip-accent k-chip-needs">Needs you<\/span><\/div><\/div>.*<p class="rl-need-text">Which name\?\nPick one\.<\/p><div class="rl-answers"><button type="button" class="k-btn k-btn-primary k-btn-lg">One<\/button><button type="button" class="k-btn k-btn-lg">Two<\/button>/);
    assert.equal((page.match(/class="k-btn(?: k-btn-primary)? k-btn-lg"/g) ?? []).length, 4, 'every answer, not the first three');
    assert.match(page, /<\/div><\/section>$/, 'the answers are the last thing on it');
    assert.match(renderToStaticMarkup(<NeedPage bridge={bridge} row={{ key: 'x', status: 'prob', title: 'Lead was cut off', actions: [{ label: 'Carry on', run: noop }] }} />), /<span class="k-chip k-chip-lg k-chip-accent k-chip-bad">Problem<\/span>.*k-box k-box-bad/);
    // Each group is a panel that opens and closes. Up next and Done start closed, and say what they hold; no header has a count
    assert.match(html, /aria-label="Working" data-open="true">.*aria-label="Up next" data-open="false">.*<span class="k-ph-title">Up next<\/span><span class="k-ph-hint">1 ready<\/span><\/button><\/div><\/section><section class="k-panel k-panel-plain" aria-label="Done" data-open="false">.*<span class="k-ph-hint">last one 2h ago<\/span><\/button><\/div><\/section>$/);
    assert.doesNotMatch(html, /rl-c"|Show done|rl-is-done/);
    const withDone = renderToStaticMarkup(<SliceList entries={entries} selected={undefined} onPick={noop} closed={new Set()} others={[]} now={NOW} />);
    assert.match(withDone, /aria-label="Done" data-open="true">.*<div class="k-pb"><button type="button" class="rl-item rl-item-slice rl-is-done" title="Done: Core backend"><span class="rl-dot rl-dot-done" aria-hidden="true"><\/span><b>Core backend<\/b><span class="rl-ago">2h ago<\/span><span class="rl-sub">v1 · done, Merged into milestone\/v1 as 3f2a91c<\/span>/);
    // Closed, a group says what is in it in a few words; one whose slice is open beside the list is open whatever was asked
    const shut = renderToStaticMarkup(<SliceList entries={entries} selected={undefined} onPick={noop} closed={new Set(['home:needs', 'home:active'])} others={others} now={NOW} />);
    assert.match(shut, /aria-label="Needs you" data-open="false">.*<span class="k-ph-hint">1 to decide · 1 problem<\/span>.*aria-label="Working" data-open="false">.*<span class="k-ph-hint">2 at work<\/span>/);
    assert.match(renderToStaticMarkup(<SliceList entries={entries} selected=".relay/milestones/v1/01-core.md" onPick={noop} others={[]} now={NOW} />), /aria-label="Done" data-open="true">/);
    const quiet = renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} now={NOW} />);
    assert.match(quiet, /Nothing needs you\..*Nothing is being worked on\./);
    assert.doesNotMatch(quiet, /Done|Up next|New chat/);
    // New chat is in Home's heading when the layout has room for it there
    // (outlined, with a +: the page's one main button is the page's own)
    assert.match(renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} onNewChat={noop} now={NOW} />), /^<header class="k-pagebar"><h2>Home<\/h2><button type="button" class="k-btn"><span class="codicon codicon-add" aria-hidden="true"><\/span>New chat<\/button><\/header>/);
  });

  const page = (n: string, tab: Parameters<typeof SlicePage>[0]['tab'] = 'overview', events: SliceEvent[] = []) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={entry(n)} tab={tab} onTab={noop} act={sliceAct} history={events} now={NOW} />);

  test('the page: its phase, its milestone and branch, its number and title, its one line, its steps and its tabs', () => {
    const html = page('02', 'overview', history);
    assert.match(html, /^<h1 class="k-page-title">Slice · v1 · 02<\/h1><footer class="editor-actions"><button type="button" class="k-btn"[^>]*>.*?Review plan<\/button><button type="button" class="k-btn" title="Opens Coder\&#x27;s chat">Open its work<\/button><\/footer><div class="k-about"><div class="k-line"><span class="k-hint">Foundation · slice 02<\/span><span class="k-chip k-chip-work">Merging<\/span><\/div><h1 class="k-heading">Job queue<\/h1>/);
    assert.match(html, /<p class="k-lede">Merging · settling a clash in index\.ts, then the tests again<\/p>/);
    assert.deepEqual([...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`), ['Overview:true', 'Steps:false', 'Evidence:false', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    // How far it is is the row of steps under its title, on every tab: no bar, no list of phases. Nothing waits on the owner while it is merged
    assert.match(html, /<p class="k-lede">.*?<\/p><\/div><ol class="rl-steps" aria-label="Where it is">.*?<li class="rl-step rl-step-now" aria-current="step"[^>]*><button type="button" class="k-strip-btn"><span class="k-spin rl-dot" aria-hidden="true"><\/span>Merging<\/button><\/li>.*?<\/ol><div class="k-tabs"/);
    assert.doesNotMatch(html, /Work complete|The slice<|When it is approved/);
    // (no box saying how it stands while it merges: the steps above the tabs say it)
    assert.doesNotMatch(html, /Merging into <code>/);
    assert.doesNotMatch(html, /Waiting on you/);
    // (its plan is on its Overview, as lists, with the whole file one click away: there is no separate tab to go and read it)
    // (its checks are on Evidence, not on its Overview)
    assert.doesNotMatch(html, /<span>Checks<\/span>/);
    assert.match(html, /The whole plan/);
    assert.doesNotMatch(html, /On the way here|See the checks/);
  });

  test('Overview says what waits on the owner, only when it failed, with buttons that name what they do; a plan is never theirs to agree; a ready slice is built with Build', () => {
    const failed = page('03');
    assert.match(failed, /<div class="k-about"><div class="k-line"><span class="k-hint">Foundation · slice 03<\/span><span class="k-chip k-chip-bad">Failed<\/span>/);
    // A failure is never a line and a Retry: Lead can be given it, and "Try again" says what it runs
    assert.match(failed, /<h2 class="rl-s">Waiting on you<\/h2><section class="k-box k-box-bad rl-failure">.*<h3>The tests still fail after 3 tries \(npm test\)\.<\/h3>.*>Fix it with Lead<\/button>.*>Try again<\/button>.*>Open its work<\/button>/);
    assert.doesNotMatch(failed, />Retry<\/button>/);
    const failing = (failure: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('03'), slice: { ...slices[2], record: { ...(slices[2].record as object), ...more, failure: { owner: null, branch: null, again: 'Trying again builds it again, with what went wrong told to its builder.', output: null, tried: [], ...failure } } as never } }} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    // What Relay had an agent try first is said in the agent's words, and the output is there to open
    const tried = failing({ tried: [{ agent: 'Coder', said: 'A package was **missing**. I could not install it.' }], output: 'Error: Cannot find module x' });
    assert.match(tried, /<span>What Relay tried first<\/span>.*<b>Coder<\/b>.*A package was <strong>missing<\/strong>\. I could not install it\..*<summary><b>The output<\/b>.*<pre class="rl-out">Error: Cannot find module x<\/pre>.*>Fix it with Lead<\/button>.*>Try again<\/button>.*<p class="rl-muted">Trying again builds it again, with what went wrong told to its builder\.<\/p>/);
    // What only the owner can settle has its own button, and no "Fix it with Lead"
    assert.match(failing({ owner: 'allow' }), />Allow the tests and try again<\/button>/);
    assert.doesNotMatch(failing({ owner: 'allow' }), /Fix it with Lead/);
    assert.match(failing({ owner: 'commit' }), /k-chip-bad">Failed<\/span>(?![\s\S]*Keep my changes aside).*>Try again<\/button>/);
    const rebuild = failing({ owner: 'rebuild' });
    assert.match(rebuild, />Build it again<\/button>/);
    assert.doesNotMatch(rebuild, />Try again<\/button>|Fix it with Lead/);
    assert.match(failing({}, { retry: 'merge' }), /Its work is approved and kept\./);
    // A plan nobody agreed (as plans once were) asks nothing: it is planned, like any other
    const agree = page('05');
    assert.match(agree, /<span class="k-chip">Planned<\/span>/);
    assert.doesNotMatch(agree, /Waiting on you|[Aa]gree|k-box-needs/);
    assert.doesNotMatch(agree, /Open its (chat|work)/, 'it has no chat yet');
    // A slice whose job's chats hold nothing to see yet (Relay runs its build; the agent in charge was told nothing):
    // no button, never a way to a blank chat. The chat it is run from is not offered in its place
    const blank = renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('02'), slice: { ...entry('02').slice, record: { ...entry('02').slice.record, workChat: null } as never } }} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.doesNotMatch(blank, /Open its (chat|work)/);
    assert.equal((page('02').match(/Open its work/g) ?? []).length, 1, 'once on the page');
    const ready = page('04');
    assert.match(ready, /<h3>Ready to build<\/h3>.*Its plan is written and nothing it needs is still to come\. Start it with Build\./);
    assert.doesNotMatch(ready, /Build it|agree/);
    assert.doesNotMatch(ready, /Waiting on you/);
    // (one waiting for another slice says nothing on its Overview)
    assert.doesNotMatch(page('06'), /Waits for Prompts\./);
    const back = page('07');
    // (no box saying how it stands while it is worked on: the steps above the tabs say it)
    assert.doesNotMatch(back, /Next, by itself/);
    // Sent back by its review: the step that sent it back says so, which try this is stands beside the steps, and
    // who asked for what is listed under it, each reviewer's own words under its name
    assert.match(back, /<li class="rl-step rl-step-back" title="[^"]*It sent the slice back to be fixed[^"]*">.*Check<span class="rl-step-note">sent it back<\/span><\/button><\/li>.*<li class="rl-step rl-step-try" title="It was sent back once\. It gets 3 tries before Relay stops and asks\.">Try 2 of 3<\/li>/);
    assert.match(back, /<span>Sent back<\/span><b>once<\/b>.*<span class="k-chip k-chip-accent">Try 1<\/span><b>Reviewer and UIDesigner asked for changes<\/b>.*<span class="k-chip k-chip-accent">Being fixed<\/span>/);
    assert.match(back, /<summary><b>Reviewer<\/b><span class="rl-muted">what it asked for<\/span><\/summary>.*Rename <strong>it<\/strong> to parse\..*<summary><b>UIDesigner<\/b><span class="rl-muted">what it asked for was not kept<\/span><\/summary>/);
    // (a slice that was never sent back shows none of it)
    assert.doesNotMatch(page('06'), /Sent back|rl-step-try|sent it back/);
    const done = page('01');
    assert.match(done, /<span class="k-hint">Foundation · slice 01<\/span><span class="k-chip k-chip-done">Done<\/span>/);
    assert.match(done, /class="k-disc" aria-expanded="false">.*More details/);
    assert.doesNotMatch(done.split('k-lede')[0], /3f2a91c/);
    // (no box on a done slice's Overview: its steps say it is merged, and its receipt is in the bar)
    assert.doesNotMatch(done, /Done\. Merged into/);
    // (nothing out of the ordinary happened on its way: nothing is said of it)
    assert.doesNotMatch(done, /On the way here|Work complete/);
    // No More menu on a slice's page (the owner, 2026-11-28): no receipt, no Delete; and no Review plan once it is done
    assert.deepEqual([done, agree, failed, page('07'), page('02')].map((html) => /k-menu|Its receipt|>Delete</.test(html)), [false, false, false, false, false]);
    assert.deepEqual([done, agree].map((html) => /Review plan/.test(html)), [false, true]);
  });

  test('the steps under its title show the path with where it is; a failed slice shows where it stopped; Activity is read from its record', () => {
    // (on every tab: the same row, under the title)
    const marks = (html: string) => [...html.matchAll(/<li class="rl-step rl-step-(\w+)"(?: aria-current="step")? title="([^"]*)">(?:<button type="button" class="k-strip-btn">)?(?:<svg.*?<\/svg>|<span[^>]*><\/span>)?([^<]+)(?:<\/button>)?<\/li>/g)].map((m) => `${m[3].replace('&amp;', '&')}:${m[1]}${/Reached ([^.]+)\./.test(m[2]) ? ` · ${(/Reached ([^.]+)\./.exec(m[2]) as RegExpExecArray)[1]}` : ''}${/It stopped here/.test(m[2]) ? ' · it stopped here' : ''}`);
    assert.deepEqual(marks(page('02', 'overview', history)), ['Plan:past', 'Build:past · 40m ago', 'Test:past · 20m ago', 'Check:past · 15m ago', 'Merging:now · 4m ago']);
    assert.deepEqual(marks(page('03', 'evidence', [event(1, 'state', 'building', '', 30), event(2, 'state', 'checking', '', 20), event(3, 'state', 'failed', 'x', 12)])), ['Plan:past', 'Build:past · 30m ago', 'Test:bad · 20m ago · it stopped here', 'Check:ahead', 'Merged:ahead']);
    // (done: every step would be green, and its chip says Done, so there are no steps)
    assert.deepEqual(marks(page('01', 'steps')), []);
    assert.deepEqual(marks(page('04', 'overview')), ['Plan:now', 'Build:ahead', 'Test:ahead', 'Check:ahead', 'Merged:ahead']);
    // (a plan nobody agreed is in its Plan step like any other: no step waits on the owner)
    assert.deepEqual(marks(page('05', 'overview'))[0], 'Plan:now');
    assert.doesNotMatch(page('05', 'overview') + page('02', 'overview', history), /rl-step-you|Your Review/);
    // A slice from before evidence was kept points at its receipt; one not built yet says nothing of evidence
    assert.match(page('01', 'evidence'), /it is from before Relay kept evidence\.<\/span><\/div>/);
    // (under its tabs: the slice's own word for how it stands is in its header, above them)
    assert.doesNotMatch(page('04', 'evidence').split('class="k-tabs"')[1], /Open its receipt|class="k-chip k-chip-(done|bad|needs|work|quiet|agreed)"/);
    assert.match(page('01', 'steps'), /<p class="k-empty">Reading what happened…<\/p>$/);
    // (git has its own tab: Steps says nothing of branches)
    assert.doesNotMatch(page('01', 'steps'), /Where it merges/);
    assert.match(page('01', 'git'), /<div class="k-stack"><dl class="k-kv">/);
    assert.match(page('04', 'git'), /Merges into<\/dt><dd><code class="k-code">milestone\/v1<\/code>, then <code class="k-code">main<\/code><\/dd>.*?<dt>Merged<\/dt><dd>Not yet<\/dd>.*It has no branch or build copy yet/);
    assert.match(page('01', 'git'), /Into <code class="k-code">milestone\/v1<\/code> as <code class="k-code">3f2a91c<\/code>/);
  });

  test('no "Agents and timeline" beside a slice (stage 3 decision 4): its Steps hold its timeline, its Overview its tasks', () => {
    for (const tab of ['overview', 'steps'] as const) {
      assert.doesNotMatch(page('02', tab, history), /Agents and timeline|<span>Agents<\/span>|<span>Timeline<\/span>|class="rl-ag"|class="rl-tl"/);
    }
  });
});
