import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { Board } from './Board';
import type { PlanSlice } from '../../../src/shared/contracts/plan';
import type { ActivityEntry, SliceEvent, SliceNow, SliceStep } from '../../../src/shared/contracts/slices';
import { needsOf } from '../../../src/shared/needs';
import { feedOf } from './acts';
import { sliceAction } from '../next/Roadmap';
import { ActionCards, DoneRows, WorkingRows, homeActions } from './Home';
import { FileHistory, FileModal, MilestonePage, SettingsSection, TestsTab } from './Sections';
import { BarActions, Changes, SlideOver } from '../kit';
import { Markdown } from '../Markdown';
import { milestoneRow } from './Shell';
import { Activity, Inline, Timeline, NeedPage, SLICE_TABS, SliceCard, WordsBox, RevertDialog, SliceItem, notesKey, type SliceActions, SliceList, SlicePage, checkStanding, tokenCount, tokenSplit, tokensSaid, checkStandingOf, hasEvidenceTab, knowledgeByAgent } from './Slices';
import { actionOf, boardColumnOf, markOf, agoOf, checksOf, entriesOf, firstSlice, groupOf, inGroup, numberOf, onTheWay, PHASES, phaseOf, reachedAt, standingOf, withQuestions, type SliceEntry, linksOf } from './model';
import { usageTotal } from '../efficiency/useSliceUsage';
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
    assert.equal(sliceAction(waiting, milestone(), { build: noop, retry: noop }, noop), null);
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
    const html = renderToStaticMarkup(<MilestonePage milestone={awaiting} entries={entries} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={{ retry: noop, retryMilestone: noop, commitFirst: noop }} onSlice={noop} now={NOW} />);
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
    assert.match(failing({ owner: 'commit' }), /k-chip-needs">Commit first<\/span>.*>Keep my changes aside and merge it<\/button>/);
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

suite('The plan: outcome, checks and tasks', () => {
  const check = (id: string, text: string, kind: 'product' | 'tests' | 'hand' | null, status: 'met' | 'not-met' | 'unknown' | null, more: Record<string, unknown> = {}) => ({ id, text, kind, status, why: null, evidence: [], ...more });
  const planned = (more: Partial<PlanSlice>): PlanSlice => ({
    ...slices[6],
    outcome: 'Shots are ordered on a timeline and stitched into one video.',
    checks: [check('drawer', 'The drawer opens from any screen', 'product', 'met', { evidence: ['web/Drawer.tsx', 'web/App.tsx', 'web/x.tsx'] }), check('why', 'A failed job says why', 'tests', 'not-met', { why: 'The reviewers found it is not met.' }), check('c3', 'Nothing else broke', null, 'unknown', { why: 'The tests did not pass on this code.' })],
    tasks: [{ text: 'Add the queue service', done: true }, { text: 'Show the drawer', done: false }],
    acceptance: { total: 3 },
    ...more,
  });
  const at = (sliceNow: PlanSlice, tab: Parameters<typeof SlicePage>[0]['tab'], group = entry('07').group) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('07'), slice: sliceNow, group, phase: phaseOf(sliceNow) }} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />);

  test('the Plan tab: the outcome, each check with its kind of proof and where it stands, the tasks, then the plan as written', () => {
    const html = at(planned({}), 'evidence');
    // (Evidence is the checks and what shows them: the outcome and the plan as written are on the Overview)
    assert.doesNotMatch(html, /<span>Outcome<\/span>|The plan as written/);
    assert.match(html, /<span>Checks<\/span><b class="">1 of 3 met<\/b>/);
    // Each check is one line: what it asks and how it stands. What shows it is folded away, except for one that is not met
    const rows = [...html.matchAll(/<section class="rl-evc rl-evc-(\w+)"><button type="button" class="rl-evc-head rl-evc-toggle" aria-expanded="(true|false)"[^>]*>.*?<span class="rl-evc-text">(.*?)<\/span><span class="k-chip k-chip-\w+">(.*?)<\/span><\/button>(?:<span class="rl-k">(.*?)<\/span>)?<\/section>/g)].map((m) => [m[1], m[3], m[4], m[2], m[5] ?? null]);
    assert.deepEqual(rows, [
      ['done', 'The drawer opens from any screen', 'Met', 'false', null],
      ['bad', 'A failed job says why', 'Not met', 'true', 'Proved by tests · The reviewers found it is not met.'],
      ['quiet', 'Nothing else broke', 'No reviewer checked it', 'false', null],
    ]);
    assert.match(html, /aria-selected="true">Evidence<\/button>/);
    assert.doesNotMatch(html, /Agree the plan/);
    // Before it is built nothing is ruled: the checks say so, and there is nothing to agree
    const draft = at(planned({ record: null, status: 'draft', checks: planned({}).checks?.map((item) => ({ ...item, status: null })) }), 'evidence', 'later');
    assert.match(draft, /<b class="">not built yet<\/b>/);
    assert.doesNotMatch(draft, /[Aa]gree/);
    assert.doesNotMatch(draft.split('class="k-tabs"')[1], /class="k-chip k-chip-(done|bad|needs|work|quiet|agreed)"/, 'nothing is built: a check says what it asks, not how it stands');
    assert.match(at(planned({ checks: planned({}).checks?.map((item) => ({ ...item, status: 'met' as const })) }), 'evidence'), /<b class="rl-ok-text">3 of 3 met<\/b>/);
    assert.match(at(planned({ outcome: null, checks: [], tasks: [] }), 'evidence'), /Its plan lists no checks\./);
    assert.match(at(planned({ hasSpec: false }), 'evidence'), /Its plan is not written yet/);
  });

  test('its outcome is under its title; Overview lists its plan\'s tasks, not its checks; a failed slice names the checks not met', () => {
    const html = at(planned({}), 'overview');
    // (its number in the bar, its title as a heading, and its outcome under it)
    assert.match(html, /<h1 class="k-page-title">Slice · v1 · 07<\/h1>.*<h1 class="k-heading">Timeline<\/h1><p class="k-lede">Shots are ordered on a timeline and stitched into one video\.<\/p>/);
    // (its plan as lists: its tasks, then the whole plan one click away, in Relay's viewer; its checks are on Evidence)
    assert.doesNotMatch(html, /<span>Checks<\/span>/);
    assert.match(html, /<span>Tasks<\/span>.*Add the queue service/);
    assert.match(html, /<button type="button" class="rl-pitem rl-pgo">.*The whole plan<span class="rl-sub">[^<]*: its goal, its rules, what must not change and how to check<\/span>/);
    // "Review plan" is always in the bar
    assert.match(html, /<footer class="editor-actions">.*?Review plan<\/button>/);
    assert.doesNotMatch(html, /Edit with agent/);
    assert.equal(renderToStaticMarkup(<Markdown text={'- [x] done\n- [ ] not yet'} />).includes('<input'), false);
    assert.match(renderToStaticMarkup(<Markdown text={'- [x] done\n- [ ] not yet'} />), /<span class="md-tick md-ticked" role="img" aria-label="Done"><\/span>.*<span class="md-tick" role="img" aria-label="Not done"><\/span>/);
    const failed = at(planned({ record: { ...(slices[2].record as object) } as never }), 'overview', 'needs');
    assert.match(failed, /2 of its checks are not met: &quot;A failed job says why&quot;, &quot;Nothing else broke&quot;\./);
    assert.deepEqual(checksOf(planned({})), { met: 1, total: 3, ruled: true });
    assert.deepEqual(checksOf({}), { met: 0, total: 0, ruled: false });
  });

  test('Evidence: how many checks are met and the tests on this code, then one card per check with how it stands and what shows it; older evidence is folded', () => {
    const ev = (id: number, checkId: string | null, kind: 'tests' | 'review' | 'shown', result: 'passed' | 'failed' | 'unknown', text: string, more: Record<string, unknown> = {}) => ({ id, checkId, kind, result, text, files: [], stamp: 't2', by: 'Critic', at: NOW - id * MIN, current: true, ...more });
    const withEvidence = planned({
      evidence: [
        ev(6, null, 'tests', 'failed', 'npm test: 140 passed, 2 failed', { by: 'Relay', current: false, stamp: 't1' }),
        ev(5, 'drawer', 'shown', 'passed', 'Opened the drawer from the Settings screen.', { by: 'Coder', files: ['web/Drawer.test.tsx'] }),
        ev(4, null, 'tests', 'passed', 'npm test: 148 passed', { by: 'Relay' }),
        ev(3, 'drawer', 'review', 'passed', '', { files: ['web/Drawer.tsx'] }),
        ev(2, 'why', 'review', 'failed', 'The reviewers found it is not met.'),
        ev(1, 'gone', 'review', 'passed', ''),
      ],
      revisions: [{ n: 1, commit: 'a1b2c3d', at: NOW - 50 * MIN, met: 2, total: 3, current: false }, { n: 2, commit: 'e4f5a6b', at: NOW - 5 * MIN, met: 3, total: 3, current: true }],
    });
    const html = at(withEvidence, 'evidence');
    // The tabs count what there is
    assert.match(html, /aria-selected="true">Evidence<\/button><button[^>]*>Changes<\/button><button[^>]*>Git<\/button>/);
    // First how many checks are met, and the tests on this code. The older, failed run is folded away
    assert.match(html, /<span>Checks<\/span><b class="">1 of 4 met<\/b>/);
    assert.match(html, /<div class="rl-ev-tests rl-ev-pass">.*?<b>The tests pass on this code<\/b><span class="rl-evl-who"><code>npm test<\/code>: 148 passed · run by Relay 4m ago<\/span><details class="k-fold rl-ev-older"><summary>1 from older code: kept, not counted<\/summary>.*?npm test: 140 passed, 2 failed/);
    // Then one card per check: how it stands as one word, and under it who showed what, newest first, with files to open
    // (one line each; what shows a check is under it once it is opened, and one that is not met is open already)
    const cards = [...html.matchAll(/<section class="rl-evc rl-evc-(\w+)"><button type="button" class="rl-evc-head rl-evc-toggle" aria-expanded="(true|false)"[^>]*>.*?<span class="rl-evc-text">(.*?)<\/span><span class="k-chip k-chip-\w+">(.*?)<\/span><\/button>(.*?)<\/section>/g)].map((m) => [m[1], m[3], m[4], m[2], (m[5].match(/class="rl-evl"/g) ?? []).length]);
    assert.deepEqual(cards, [
      ['done', 'The drawer opens from any screen', 'Met', 'false', 0],
      ['bad', 'A failed job says why', 'Not met', 'true', 1],
      ['quiet', 'Nothing else broke', 'No reviewer checked it', 'false', 0],
      ['work', 'A check the plan no longer lists (gone)', 'Shown · waits for code review', 'false', 0],
    ]);
    assert.match(html, /The reviewers found it is not met\./);
    assert.doesNotMatch(html, /On this code/);
    // What a builder showed is not a ruling: the check waits for the code review; shown to fail, it says so
    const shown = (result: 'passed' | 'failed', current = true) => [{ id: 1, checkId: 'c', kind: 'shown' as const, result, text: '', files: [], stamp: 't', by: 'Coder', at: NOW, current }];
    assert.deepEqual([checkStanding(null, shown('passed')), checkStanding(null, shown('failed')), checkStanding(null, shown('passed', false)), checkStanding('unknown', []), checkStanding('met', shown('failed'))], [
      { word: 'Shown · waits for code review', tone: 'work' },
      { word: 'Shown not to hold', tone: 'bad' },
      { word: 'Nothing shown yet', tone: 'quiet' },
      { word: 'No reviewer checked it', tone: 'quiet' },
      { word: 'Met', tone: 'done' },
    ]);
    // Ruled on, and no reviewer could check it: it stays as its builder showed it, and says so
    assert.deepEqual(checkStanding('unknown', shown('passed')), { word: 'Shown by its builder · no reviewer checked it', tone: 'work' });
    // Code an agent wrote between backticks is set as code; a stray backtick is left as written
    assert.equal(renderToStaticMarkup(<Inline text="`node --test calculator/` passes with 0 failures; `git diff` is one line." />), '<code>node --test calculator/</code> passes with 0 failures; <code>git diff</code> is one line.');
    assert.equal(renderToStaticMarkup(<Inline text="a ` b" />), 'a ` b');
  });

  test('a slice of the pipeline is reviewed as a whole: each check stands as its check does, merged "Checked in code review" with who approved, never under way (tiktok, 2026-11-30)', () => {
    const core = (state: 'building' | 'checking' | 'merged', review: { stage: 'none' | 'checking' | 'approved' | 'unreviewed'; by: string[]; findings: string[] }) => ({ state, held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 1, replans: 0, builds: 1 }, proof: state === 'merged' ? 'tests passed (12) · normal check: Critic approved · merged as abc1234' : '', review, times: { startedAt: NOW - 30 * MIN, mergedAt: state === 'merged' ? NOW - MIN : null, building: 0, testing: 0, checking: 0, held: 0 } });
    // (what its builder showed for each check: on the old path, "Shown · waits for code review")
    const shown = ['drawer', 'why'].map((checkId, n) => ({ id: n + 1, checkId, kind: 'shown' as const, result: 'passed' as const, text: 'Shown in the product.', files: [], stamp: 't2', by: 'Coder', at: NOW - MIN, current: true }));
    const checks = [check('drawer', 'The drawer opens from any screen', 'product', null), check('why', 'A failed job says why', 'tests', null)];
    const of = (state: 'building' | 'checking' | 'merged', review: Parameters<typeof core>[1]) => planned({ checks, evidence: shown, acceptance: { total: 2 }, ...(state === 'merged' ? { status: 'shipped' as const } : {}), record: { ...(slices[6].record as object), core: core(state, review) } as never });
    const standings = (slice: PlanSlice) => (slice.checks ?? []).map((one, index) => checkStandingOf(slice, one, index, (slice.evidence ?? []).filter((item) => item.checkId === one.id)));
    // Merged, its round approved: every check is checked in code review, with who approved it; no spinner anywhere
    const merged = of('merged', { stage: 'approved', by: ['Critic', 'Reviewer'], findings: [] });
    assert.deepEqual(standings(merged), [0, 1].map(() => ({ word: 'Checked in code review', tone: 'done', by: 'Approved by Critic, Reviewer, in code review' })));
    // (its checks, on its Overview (a slice of the new core has no Evidence tab) and in its drawer: the slice's own steps and chip are `standingOf`'s, from its state)
    const page = at(merged, 'overview').split('<span>Checks</span>')[1];
    assert.equal((page.match(/k-chip-done">Checked in code review</g) ?? []).length, 2);
    assert.doesNotMatch(page, /k-chip-work|rl-evc-work|waits for code review|k-spin/);
    const card = renderToStaticMarkup(<SliceCard entry={{ ...entry('07'), slice: merged, phase: 'done' }} act={{} as SliceActions} now={NOW} onOpen={noop} />);
    assert.match(card, /<span>2 checks · 2 of 2 checked<\/span>/);
    assert.doesNotMatch(card, /k-chip-work|waits for code review|k-spin/);
    // Being checked; before it, not checked yet
    assert.deepEqual(standings(of('checking', { stage: 'checking', by: [], findings: [] })).map((one) => [one.word, one.tone]), [['Being checked', 'work'], ['Being checked', 'work']]);
    assert.deepEqual(standings(of('building', { stage: 'none', by: [], findings: [] })).map((one) => [one.word, one.tone]), [['Not checked yet', 'quiet'], ['Not checked yet', 'quiet']]);
    // A reviewer's finding that names a check (by its id, or "check 2"): that one is not met until a later round approves
    assert.deepEqual(standings(of('building', { stage: 'none', by: [], findings: ['`why` is not shown: the error box is empty when a job fails.'] })).map((one) => one.word), ['Not checked yet', 'Not met']);
    assert.deepEqual(standings(of('checking', { stage: 'checking', by: [], findings: ['Check 1 does not hold on the Settings screen.'] })).map((one) => one.word), ['Not met', 'Being checked']);
    // A slice of the old path: its own ruling and evidence, as before
    assert.deepEqual(checkStandingOf(planned({}), { id: 'c', status: null }, 0, shown.slice(0, 1)), { word: 'Shown · waits for code review', tone: 'work' });
    assert.deepEqual(checkStandingOf(planned({}), { id: 'c', status: 'met' }, 0, []), { word: 'Met', tone: 'done' });
  });

  test('a merged slice of the pipeline: its page and its drawer show it done, from the same event list as its checks, with no work tone and no spinner anywhere on them', () => {
    // (as the engine sends it: where it is (`record.state`, `shownAs`) and how its checks stand (`core.review`, `reviewOf`) read from one event list)
    const core = { state: 'merged', held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 1, replans: 0, builds: 1 }, proof: 'tests passed (12) · normal check: Critic approved · merged as abc1234', review: { stage: 'approved', by: ['Critic'], findings: [] }, times: { startedAt: NOW - 30 * MIN, mergedAt: NOW - MIN, building: 0, testing: 0, checking: 0, held: 0 } };
    const shown = ['drawer', 'why'].map((checkId, n) => ({ id: n + 1, checkId, kind: 'shown' as const, result: 'passed' as const, text: 'Shown in the product.', files: [], stamp: 't2', by: 'Coder', at: NOW - MIN, current: true }));
    const merged = planned({
      checks: [check('drawer', 'The drawer opens from any screen', 'product', null), check('why', 'A failed job says why', 'tests', null)],
      evidence: shown,
      acceptance: { total: 2 },
      status: 'shipped',
      line: 'Done · merged into your branch as abc1234',
      record: record('done', { mergeCommit: 'abc1234', mergedInto: 'main', mergedAt: NOW - MIN, detail: 'merged into main as abc1234', live: null, progress: null, workChat: { sessionId: 'coder-7', agent: 'Coder' }, core }) as never,
    });
    const one = { ...entry('07'), slice: merged, phase: phaseOf(merged) };
    assert.equal(one.phase, 'done');
    const WORKING = /k-chip-work|k-spin|rl-step-now|rl-is-work|rl-evc-work|tone-work|waits for code review|Being checked|Merging/;
    for (const tab of ['overview', 'steps'] as const) {
      const page = renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />);
      assert.match(page, /<span class="k-chip k-chip-done">Done<\/span>/, tab);
      assert.doesNotMatch(page, WORKING, tab);
      // (in the drawer, the same page under the drawer's bar)
      const drawer = renderToStaticMarkup(<SlideOver label="Slice" onClose={noop}>{() => <SlicePage bridge={bridge} entry={one} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />}</SlideOver>);
      assert.match(drawer, /aria-label="Slice"/);
      assert.match(drawer, /<span class="k-chip k-chip-done">Done<\/span>/, tab);
      assert.doesNotMatch(drawer, WORKING, tab);
    }
    // Its checks on its Overview are counted by the same reading as its card in a chat
    const overview = renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.match(overview, /<span>Checks<\/span><b class="[^"]*">2 of 2 checked<\/b>/);
    const card = renderToStaticMarkup(<SliceCard entry={one} act={{} as SliceActions} now={NOW} onOpen={noop} />);
    assert.match(card, /2 of 2 checked/);
    assert.doesNotMatch(card, WORKING);
  });

  test('a slice of the new core has no Evidence tab: its Overview has the whole plan, then its checks with how each stands, then its tasks; one of the old path keeps its Evidence (the owner, 2026-11-30)', () => {
    const core = (state: 'building' | 'checking', review: { stage: 'none' | 'checking' | 'approved' | 'unreviewed'; by: string[]; findings: string[] }) => ({ state, held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 1, replans: 0, builds: 1 }, proof: '', review, times: { startedAt: NOW - 30 * MIN, mergedAt: null, building: 0, testing: 0, checking: 0, held: 0 } });
    const checks = [check('drawer', 'The drawer opens from any screen', 'product', null), check('why', 'A failed job says why', 'tests', null)];
    const building = planned({ checks, acceptance: { total: 2 }, record: { ...(slices[6].record as object), core: core('building', { stage: 'none', by: [], findings: ['Check 2 does not hold: the error box is empty.'] }) } as never });
    const tabsOf = (html: string) => [...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`);
    // (asked for its Evidence, as an older link may: it opens on its Overview, which has its checks)
    const html = at(building, 'evidence');
    assert.deepEqual(tabsOf(html), ['Overview:true', 'Steps:false', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    const body = html.split('class="k-tabs"')[1];
    // The whole plan first, then the checks, then the tasks
    assert.match(body, /The whole plan<span class="rl-sub">.*?<span>Checks<\/span><b class="">0 of 2 checked<\/b>.*?<span>Tasks<\/span><span>1 of 2 done<\/span>.*Add the queue service/);
    // Each check, how it stands by the one rule (`checkStandingOf`): a dot, what it asks and its word; nothing of what shows it
    const rows = [...body.matchAll(/<div class="rl-pitem"(?: title="[^"]*")?><span class="(?:k-spin )?rl-dot(?: rl-dot-\w+)?"[^>]*><\/span><span>([^<]*)<\/span><span class="k-chip k-chip-(\w+)">([^<]+)<\/span><\/div>/g)].map((m) => [m[1], m[2], m[3]]);
    assert.deepEqual(rows, [['The drawer opens from any screen', 'quiet', 'Not checked yet'], ['A failed job says why', 'bad', 'Not met']]);
    assert.doesNotMatch(body, /rl-evc|rl-evl|Shown|What showed each check/);
    // Approved: each check checked in code review, who approved it on its hover
    const approved = at(planned({ checks, acceptance: { total: 2 }, record: { ...(slices[6].record as object), core: core('checking', { stage: 'approved', by: ['Critic'], findings: [] }) } as never }), 'overview');
    assert.match(approved, /<span>Checks<\/span><b class="rl-ok-text">2 of 2 checked<\/b>/);
    assert.match(approved, /<div class="rl-pitem" title="Approved by Critic, in code review"><span class="rl-dot rl-dot-done"[^>]*><\/span><span>The drawer opens from any screen<\/span><span class="k-chip k-chip-done">Checked in code review<\/span><\/div>/);
    // Not built yet, in a project on the new core: no Evidence tab either; its checks say what they ask, not how they stand
    const draft = planned({ record: null, status: 'draft', checks: checks.map((item) => ({ ...item, status: null })) });
    const unbuilt = renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('07'), slice: draft, group: 'later', phase: phaseOf(draft) }} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} coreProject />);
    assert.deepEqual(tabsOf(unbuilt), ['Overview:true', 'Steps:false', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    assert.match(unbuilt, /<span>Checks<\/span><b class="">not built yet<\/b>/);
    assert.doesNotMatch(unbuilt.split('class="k-tabs"')[1], /class="k-chip k-chip-/);
    // The rule, in one place: a record of the old path keeps its Evidence tab, and its Overview no checks
    assert.deepEqual([hasEvidenceTab(planned({})), hasEvidenceTab(building), hasEvidenceTab(draft), hasEvidenceTab(draft, true), hasEvidenceTab(planned({}), true)], [true, false, true, false, true]);
    assert.doesNotMatch(at(planned({}), 'overview'), /<span>Checks<\/span>/);
  });

  test('its tasks show ticked: each its builder ticked while it is built, and every one once it is merged (the owner, 2026-11-30)', () => {
    const tasks = (html: string) => [...html.split('<span>Tasks</span>')[1].matchAll(/<div class="rl-pitem"><span class="rl-dot rl-dot-(\w+)"[^>]*><\/span><span>([^<]*)<\/span><\/div>/g)].map((m) => `${m[2]}:${m[1]}`);
    assert.deepEqual(tasks(at(planned({}), 'overview')), ['Add the queue service:done', 'Show the drawer:open']);
    // (merged: the list is still shown, every task ticked; the engine's one rule, `tasksDone`, says so)
    const merged = planned({ status: 'shipped', record: record('done', { mergeCommit: 'abc1234', mergedInto: 'main', mergedAt: NOW - MIN, live: null, progress: null }) as never, tasks: [{ text: 'Add the queue service', done: true }, { text: 'Show the drawer', done: true }] });
    const page = at(merged, 'overview');
    assert.match(page, /<span>Tasks<\/span><span>2 of 2 done<\/span>/);
    assert.deepEqual(tasks(page), ['Add the queue service:done', 'Show the drawer:done']);
  });

  test('nothing waits to be agreed: a plan that can be built is up next, whether or not it was ever agreed, and builds from Build', () => {
    const draft = slice('09-x.md', 'X', 'Plan · ready to build', { status: 'draft' });
    const drifted = slice('10-y.md', 'Y', 'Plan · ready to build', { status: 'drifted' });
    assert.deepEqual([groupOf(draft, { ready: [draft.specPath] }), groupOf(drifted, { ready: [drifted.specPath] }), groupOf(draft, { ready: [] })], ['next', 'next', 'later']);
    assert.deepEqual(entries.filter((candidate) => candidate.group === 'needs').map((candidate) => candidate.n), ['03']);
    const ready = entriesOf(plan(milestone({ slices: [draft], ready: [draft.specPath] })))[0];
    assert.deepEqual(standingOf(ready), { word: 'Planned', tone: 'quiet' });
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={ready} tab="overview" onTab={noop} act={{ ...sliceAct, buildWhenReady: noop }} history={[]} now={NOW} />);
    assert.match(html, /<h3>Ready to build<\/h3>/);
    assert.match(html, /<button type="button" class="k-btn k-btn-primary"[^>]*>Build<\/button>/);
    assert.doesNotMatch(html, /[Aa]gree/);
  });
});

suite('Full visibility (stage 3, the signed-off mock-up)', () => {
  const live = (n: string, line: string) => {
    const one = entry(n);
    return { ...one, slice: { ...one.slice, record: { ...(one.slice.record as object), live: line, progress: { stage: 'building', doing: line, since: NOW - 12 * MIN } } as never } };
  };

  test('Changes: each file\'s reason under its path, "no reason given" when there is none, and a quiet History beside Open', () => {
    const file = (path: string, who: string | null, why: string | null) => ({ path, from: null, status: 'changed' as const, added: 1, removed: 0, binary: false, big: false, who, why, hunks: [] });
    const opened: string[] = [];
    const html = renderToStaticMarkup(<Changes files={[file('notes/app.js', 'Coder', 'A Pin button on each note.'), file('notes/styles.css', 'Coder', null), file('notes/new.js', null, null)]} notes={{}} onNotes={noop} onOpen={(path) => void opened.push(path)} onHistory={noop} />);
    assert.match(html, /aria-label="notes\/app.js">.*?<span class="k-diff-who">Coder · A Pin button on each note\.<\/span><\/button><button type="button" class="k-btn k-btn-quiet"[^>]*>Open<\/button><button type="button" class="k-btn k-btn-quiet" title="Which slices and agents changed it, when and why">History<\/button>/);
    assert.match(html, /aria-label="notes\/styles.css">.*?<span class="k-diff-who">Coder · <span class="rl-muted">no reason given<\/span><\/span>/);
    assert.match(html, /aria-label="notes\/new.js">.*?<span class="k-diff-who">Not committed yet: still being worked on<\/span>/);
    assert.match(html, /^<div class="k-changes"><div class="k-changes-head">/);
    assert.doesNotMatch(renderToStaticMarkup(<Changes files={[file('a.js', '', 'Why.')]} notes={{}} onNotes={noop} head={false} />), /k-changes-head|History/);
  });

  test('a file\'s history: the file viewer\'s tabs "The file" and "History", each change a row that opens its slice', () => {
    const modal = renderToStaticMarkup(<FileModal bridge={{ ...(bridge as object), watchView: () => noop } as never} path="notes/app.js" at="history" entries={entries} onSlice={noop} onClose={noop} onFile={noop} />);
    assert.match(modal, /<div class="k-fbody"><div class="k-stack k-fbody-tabs"><div class="k-tabs" role="tablist" aria-label="notes\/app.js"><button type="button" role="tab" class="k-tab" aria-selected="false">The file<\/button><button type="button" role="tab" class="k-tab" aria-selected="true">History<\/button><\/div><\/div><div class="k-stack k-fbody-list"><p class="k-empty">Reading its history…<\/p><\/div><\/div>/);
    const picked: string[] = [];
    const rows = [
      { specPath: entry('07').slice.specPath, runId: 'r7', agent: 'Coder', try: 2, added: 14, removed: 4, why: 'Keeps an open edit when a note is pinned.', at: NOW - 5 * MIN },
      { specPath: entry('02').slice.specPath, runId: 'r2', agent: 'Coder', try: 1, added: 9, removed: 1, why: null, at: NOW - 50 * MIN },
    ];
    const html = renderToStaticMarkup(<FileHistory rows={rows} entries={entries} onSlice={(specPath) => void picked.push(specPath)} now={NOW} />);
    assert.match(html, /^<p class="k-hint">Changed by 2 slices, newest first\. Each opens its slice\.<\/p>/);
    assert.match(html, /<button type="button" class="k-row"><span class="rl-ico">07<\/span><span class="k-row-title">Timeline<\/span><span class="k-row-when">[^<]+<\/span><span class="k-row-sub"><span>v1 · Coder · try 2<\/span><span class="k-delta"[^>]*>.*?<\/span><span>Keeps an open edit when a note is pinned\.<\/span><\/span><\/button>/);
    assert.match(html, /<span class="k-row-title">Job queue<\/span>.*?<span>v1 · Coder<\/span>.*?<span class="rl-muted">no reason given<\/span>/);
    assert.match(renderToStaticMarkup(<FileHistory rows={[]} entries={entries} />), /No agent has changed it in a slice/);
  });

  test('the live line: Home\'s Working row says what its agent is doing, with one time on the row; the Board\'s card does not say it, and keeps its height (the owner, 2026-11-30)', () => {
    const html = renderToStaticMarkup(<WorkingRows rows={[{ entry: live('07', 'Coder: Edit notes/app.js'), open: noop }]} now={NOW} empty="" />);
    assert.match(html, /<span class="k-hrow-s">Building · Coder: Edit notes\/app\.js<\/span>/);
    assert.equal((html.match(/\d+ min|ago|just now/g) ?? []).length, 1, 'one time on the row');
    const board = renderToStaticMarkup(<Board milestones={[milestone()]} entries={[live('07', 'Coder: Edit notes/app.js')]} act={{} as never} />);
    assert.doesNotMatch(board, /Coder: Edit notes|k-bcard-live/);
    // (a card at work is its tag, its number, its title and how it stands: the same markup whatever its agent is doing)
    const card = (html: string) => html.slice(html.indexOf('<div class="k-bcard'), html.indexOf('</div>', html.indexOf('<div class="k-bcard')));
    assert.equal(card(board), card(renderToStaticMarkup(<Board milestones={[milestone()]} entries={[live('07', 'Coder: grep -rn "skirt_mm" src')]} act={{} as never} />)));
    assert.match(card(board), /<span class="k-bcard-meta"><button type="button" class="k-bcard-tag"[^>]*>[^<]+<\/button><span class="k-bcard-num">07<\/span>.*<\/span><span class="k-bcard-title">Timeline<\/span><span class="k-bcard-meta"><span class="k-chip k-chip-work">Building<\/span><\/span>$/);
  });
});

suite('Stage 5, delivered and in progress: the screens (docs/design/mockups/delivered.html)', () => {
  test('Working now: the stage as the app says it, what is being done, and how long it has been going; no "usually takes"', () => {
    const one = entry('07');
    const working = (progress: object) => ({ ...one, slice: { ...one.slice, record: { ...(one.slice.record as object), progress } as never } });
    const html = renderToStaticMarkup(<WorkingRows rows={[{ entry: working({ stage: 'reviewing', doing: 'Coder: fixing 2 findings', since: NOW - 4 * MIN }), open: noop }, { entry: working({ stage: 'checking', doing: null, since: NOW - 70 * MIN }), open: noop }]} now={NOW} empty="" />);
    assert.match(html, /<span class="k-hrow-end">4 min<\/span><span class="k-hrow-s">Check · Coder: fixing 2 findings<\/span>/);
    assert.match(html, /<span class="k-hrow-end">1 h 10 min<\/span><span class="k-hrow-s">Testing<\/span>/);
    assert.doesNotMatch(html, /usually|ago/);
  });

  const done = (seen: boolean, doesNow: string | null, extra: Partial<PlanSlice> = {}) => {
    const one = entry('01');
    return { ...one, slice: { ...one.slice, outcome: 'I can see the core backend.', delivered: { doesNow, proof: '3 new tests, all 47 pass · 7 of 7 checks proven · checked by Reviewer and UIDesigner, 2 small fixes made', where: 'Live in your running product', seen, restore: null }, ...extra } };
  };

  test('Done in the last 7 days: the title, what it does now and the time, with a dot until it is opened; no commit', () => {
    const html = renderToStaticMarkup(<DoneRows rows={[{ entry: done(false, 'It answers every request.'), open: noop }, { entry: done(true, null), open: noop }]} now={NOW} />);
    assert.match(html, /<span class="k-hrow-n">v1 · 01<\/span><span class="k-hrow-tx" title="Core backend">Core backend<\/span><\/span><span class="k-hrow-end"><span class="k-hrow-new" title="New: you haven’t opened it yet"><\/span>2h ago<\/span><span class="k-hrow-s k-hrow-says">It answers every request\.<\/span>/);
    // (opened: no dot; done before there was a sentence: what was asked)
    assert.match(html, /<span class="k-hrow-end">2h ago<\/span><span class="k-hrow-s k-hrow-says">I can see the core backend\.<\/span>/);
    assert.equal((html.match(/k-hrow-new/g) ?? []).length, 1);
    assert.doesNotMatch(html, /Merged as|3f2a91c/);
  });

  test('a done slice\'s Overview opens with its done card: Asked, Does now, Proof, Where; Asked is not also under the title', () => {
    const seen: string[] = [];
    const page = (one: ReturnType<typeof done>) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={{ ...sliceAct, seen: (specPath) => void seen.push(specPath) }} history={[]} now={NOW} />);
    const html = page(done(false, 'It answers every request.'));
    assert.match(html, /<section class="k-box rl-done" aria-label="Done"><dl class="k-facts"><div style="display:contents"><dt>Asked<\/dt><dd>I can see the core backend\.<\/dd><\/div><div style="display:contents"><dt>Does now<\/dt><dd>It answers every request\.<\/dd><\/div><div style="display:contents"><dt>Proof<\/dt><dd>3 new tests, all 47 pass · 7 of 7 checks proven · checked by Reviewer and UIDesigner, 2 small fixes made<\/dd><\/div><div style="display:contents"><dt>Where<\/dt><dd>Live in your running product<\/dd><\/div><\/dl>/);
    assert.equal((html.match(/I can see the core backend/g) ?? []).length, 1, 'Asked once, in the card');
    assert.doesNotMatch(html, /k-lede/);
    // (the commit is tucked inside More details, not on the top line)
    assert.match(html, /<span class="k-chip k-chip-done">Done<\/span>.*More details/);
  });

  test('Needs you is only decisions (needsOf): a slice to settle (re-plan or stop) is in it; a done slice, seen or not, never is, nor what Relay itself suggests (the tests to set up); there is no work to add', () => {
    const settle = slice('09-settle.md', 'Settle', 'Failed', { record: record('failed', { reason: 'two rounds of checking were not enough', failure: { owner: 'settle', branch: null, again: '', output: null, tried: [] } }) as never });
    const unseen = { ...slices[0], delivered: { doesNow: 'It works.', proof: '', where: 'In your project', seen: false, restore: null } };
    const needs = needsOf({ ...plan(milestone({ slices: [unseen, settle] })), offerTests: true }, undefined);
    assert.deepEqual(needs.map((need) => [need.key, need.why]), [['slice:.relay/milestones/v1/09-settle.md', 'settle']]);
  });

  test('Revert: beside Request changes on the done card, hidden while a revert of it is being built; its dialog asks about the data only when there was a backup, "No" chosen', () => {
    const page = (one: ReturnType<typeof done>, all: SliceEntry[] = []) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={{ ...sliceAct, changeDone: noop, revert: noop }} history={[]} now={NOW} entries={all} onSlice={noop} />);
    const original = done(true, 'It answers.');
    assert.match(page(original), /<div class="k-line"><button type="button" class="k-btn">Request changes<\/button><button type="button" class="k-btn">Revert<\/button><\/div>/);
    const reverting = { ...entry('07'), n: '09', slice: { ...entry('07').slice, specPath: '.relay/milestones/v1/09-revert.md', title: 'Revert Core backend', reverts: original.slice.specPath } };
    const html = page(original, [original, reverting]);
    assert.match(html, /k-follow">Reverted by 09 · Revert Core backend</);
    assert.doesNotMatch(html, />Revert<\/button>/);
    assert.match(html, /k-chip-done">Done</, 'the original stays done');
    const plain = renderToStaticMarkup(<RevertDialog title="Core backend" restoreAt={null} onAnswer={noop} />);
    assert.match(plain, /<div class="k-dialog" role="dialog" aria-modal="true" aria-label="Revert Core backend\?"><h2 class="k-dialog-title">Revert Core backend\?<\/h2><p class="k-dialog-text">This makes a new slice that removes its changes from your project\.<\/p><div class="k-dialog-actions"><button type="button" class="k-btn">Cancel<\/button><button type="button" class="k-btn k-btn-primary">Revert<\/button><\/div>/);
    const data = renderToStaticMarkup(<RevertDialog title="Core backend" restoreAt={NOW - 5 * MIN} onAnswer={noop} />);
    assert.match(data, /class="k-dialog k-dialog-wide"/);
    assert.match(data, /<div class="k-label"><span>Also restore your data from before this slice\?<\/span><\/div><div class="k-stack" role="radiogroup" aria-label="Also restore your data from before this slice\?"><button type="button" role="radio" class="k-choice" aria-checked="true"><span class="k-choice-dot" aria-hidden="true"><\/span><b>No, keep my data as it is<\/b>/);
    assert.match(data, /aria-checked="false"><span class="k-choice-dot" aria-hidden="true"><\/span><b>Yes, restore it<\/b><span>Your data goes back to the backup made at [^,]+, just before this slice was added\. Anything you changed since then is lost\.<\/span>/);
    assert.doesNotMatch(data, /k-btn-danger/, 'the main colour, not red');
  });

  test('Request changes: a button on the done card; its box can\'t be sent empty and says what Send does; the two slices link to each other', () => {
    const page = (one: ReturnType<typeof done>, all: SliceEntry[] = []) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={{ ...sliceAct, changeDone: noop }} history={[]} now={NOW} entries={all} onSlice={noop} />);
    assert.match(page(done(true, 'It answers.')), /<div class="k-line"><button type="button" class="k-btn">Request changes<\/button><\/div><\/section>/);
    const box = renderToStaticMarkup(<WordsBox send="Send" hint="It becomes a new slice in Foundation, built straight away." onSend={noop} onCancel={noop} />);
    assert.match(box, /^<textarea class="rl-review-text" aria-label="What should change" placeholder="What should change\? Say it in your own words\." rows="4" autofocus=""><\/textarea><p class="k-hint">It becomes a new slice in Foundation, built straight away\.<\/p><div class="k-line"><button type="button" class="k-btn k-btn-primary" disabled="">Send<\/button><button type="button" class="k-btn">Cancel<\/button><\/div>$/);
    // (the new slice follows the done one; each page links to the other)
    const original = done(true, 'It answers.');
    const changes = { ...entry('04'), n: '09', slice: { ...entry('04').slice, specPath: '.relay/milestones/v1/09-changes.md', title: 'Changes to Core backend', follows: original.slice.specPath } };
    const all = [original, changes];
    assert.deepEqual(linksOf(original, all).map((link) => [link.kind, link.entry.n]), [['followedBy', '09']]);
    assert.match(page(original, all), /<span class="k-hint">[^]*?<\/span><span class="k-chip k-chip-done">Done<\/span><button type="button" class="k-btn k-btn-quiet k-btn-sm k-follow">Followed by 09 · Changes to Core backend<span class="codicon codicon-arrow-right" aria-hidden="true"><\/span><\/button><\/div>/);
    assert.match(renderToStaticMarkup(<SlicePage bridge={bridge} entry={changes} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} entries={all} />), /k-follow">Follows 01 · Core backend<span class="codicon codicon-arrow-right"/);
  });
});

suite('Stage 4, proven by tests: the screens (docs/design/mockups/proven-by-tests.html)', () => {
  const settled = () =>
    entriesOf(
      plan(
        milestone({
          slices: [
            slice('04-draft.md', 'Keep a note you haven’t added yet', 'Failed · two rounds of checking were not enough', {
              record: record('failed', {
                reason: 'two rounds of checking were not enough',
                retry: 'build',
                tier: 'normal',
                workChat: { sessionId: 'coder-4', agent: 'Coder' },
                failure: { owner: 'settle', branch: null, again: 'Re-planning makes a new revision of its plan with Lead, then builds it again. You are not asked to judge the code.', output: null, tried: [], sides: [{ reviewer: 'Reviewer', wants: 'Save the draft at most once every 300 ms.', builder: 'Coder', says: 'A delay loses the last characters typed before a reload.' }] },
              }) as never,
              chatId: 'chat-4',
              checkSize: 'normal',
            }),
          ],
        }),
      ),
    )[0];

  test('a slice its check and its builder could not settle: Home\'s card "Couldn’t settle" with both sides, and Let Lead re-plan the slice or Stop the slice', () => {
    const asked: string[] = [];
    const entry = settled();
    assert.deepEqual([entry.group, actionOf(entry), standingOf(entry)], ['needs', 'question', { word: 'Needs you', tone: 'needs' }]);
    const [card] = homeActions([entry], [], { retry: noop, open: noop, replan: (specPath) => void asked.push(`replan ${specPath}`), stop: (specPath) => void asked.push(`stop ${specPath}`) });
    assert.deepEqual([card.kind, card.word, card.why, card.buttons.map((button) => button.label)], ['question', 'Couldn’t settle', 'Two rounds of checking weren’t enough. Reviewer still wants: Save the draft at most once every 300 ms. Coder says: A delay loses the last characters typed before a reload.', ['Let Lead re-plan the slice', 'Stop the slice']]);
    card.buttons.forEach((button) => button.run?.());
    assert.deepEqual(asked, ['replan .relay/milestones/v1/04-draft.md', 'stop .relay/milestones/v1/04-draft.md']);
    const html = renderToStaticMarkup(<ActionCards actions={[card]} />);
    assert.match(html, /<article class="k-acard k-act k-act-question" aria-label="Couldn’t settle: Keep a note you haven’t added yet"><div class="k-acard-head"><span class="k-actpill k-act-question">Couldn’t settle<\/span>/);
  });

  test('its Overview box: Needs you after 2 rounds of checking, where they stand, the two buttons and its work; its size as the check badge in its top line', () => {
    const asked: string[] = [];
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={settled()} tab="overview" onTab={noop} act={{ ...sliceAct, replan: (specPath: string) => void asked.push(`replan ${specPath}`), stop: noop } as SliceActions} history={[]} now={NOW} />);
    assert.match(html, /<span class="k-hint">Foundation · slice 04 <span class="k-check k-check-normal" title="Normal check: its reviewers read the change"><span class="k-check-bars" aria-hidden="true"><i class="on"><\/i><i class="on"><\/i><i><\/i><i><\/i><\/span>Normal check<\/span><\/span>/);
    assert.match(html, /<span class="k-chip k-chip-needs">Needs you<\/span>/);
    assert.match(html, /<section class="k-box k-box-needs rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-needs">Needs you<\/span><span class="k-hint">after 2 rounds of checking<\/span><\/div><h3>Two rounds of checking were not enough\.<\/h3>/);
    assert.match(html, /<span>Where they stand<\/span><\/div><div class="rl-tried-row"><b>Reviewer still wants<\/b>.*?Save the draft at most once every 300 ms\..*?<b>Coder says<\/b>/);
    assert.match(html, /<button type="button" class="k-btn k-btn-primary" title="Lead gets the slice, the findings and both sides[^"]*">Let Lead re-plan the slice<\/button><button type="button" class="k-btn" title="Marks it stopped; its copy is kept until you delete the slice">Stop the slice<\/button><button type="button" class="k-btn" title="Opens Coder\&#x27;s chat">Open its work<\/button><\/div><p class="rl-muted">Re-planning makes a new revision of its plan with Lead, then builds it again\. You are not asked to judge the code\.<\/p>/);
    assert.doesNotMatch(html, /Try again|Fix it with Lead/);
    // The step is named Check, with what it asks first
    assert.match(html, /title="One independent check, sized to the change\. Its first question: does each check have a test that really proves it, and did it pass\?[^"]*"/);
  });

  test('a project with no tests: the offer to set them up is no card and no need (it is a note from Relay in the project’s chat); its slices say "not proven by tests"', () => {
    const without = { ...plan(), check: null, offerTests: true };
    const { others } = feedOf(without, undefined, { openChat: noop, answer: noop, decide: noop, carryOn: noop }, { retry: noop, retryMilestone: noop, commitFirst: noop });
    assert.deepEqual(others, []);
    assert.deepEqual(homeActions([], others, { retry: noop, open: noop }), []);
    // (what needs the owner there is only its slices: nothing of the project's own)
    assert.deepEqual(needsOf(without, undefined).filter((need) => need.about !== 'slice'), []);
    const notProven = entriesOf(plan(milestone({ slices: [slice('09-dark.md', 'Dark mode', 'Build', { record: record('building', { tier: 'normal', notProven: true }) as never, checkSize: 'normal' })] })))[0];
    assert.match(renderToStaticMarkup(<SlicePage bridge={bridge} entry={notProven} tab="overview" onTab={noop} act={sliceAct as SliceActions} history={[]} now={NOW} />), /<span class="k-hint">Foundation · slice 09 <span class="k-check k-check-normal"[^>]*>.*?Normal check<\/span> · not proven by tests<\/span>/);
  });

  test('the size of a check is one badge, its own outlined look with a bar a step: on the Board\'s card beside its number, as on the slice\'s page; none when it is not known', () => {
    const sized = (file: string, title: string, size: 'small' | 'ui' | 'risky' | null) => slice(file, title, 'Plan · agreed, ready to build', { checkSize: size });
    const shown = entriesOf(plan(milestone({ slices: [sized('01-tags.md', 'Tags', 'small'), sized('02-dark.md', 'Dark mode', 'ui'), sized('03-sync.md', 'Sync to the cloud', 'risky'), sized('04-old.md', 'Old work', null)] })));
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={shown} act={{} as never} />);
    assert.match(html, /<span class="k-bcard-num">01<\/span><span class="k-check k-check-small" title="Small check: one quick look at its evidence, by one reviewer"><span class="k-check-bars" aria-hidden="true"><i class="on"><\/i><i><\/i><i><\/i><i><\/i><\/span>Small check<\/span>/);
    assert.match(html, /<span class="k-check k-check-ui"[^>]*><span class="k-check-bars" aria-hidden="true"><i class="on"><\/i><i class="on"><\/i><i class="on"><\/i><i><\/i><\/span>UI check<\/span>/);
    assert.match(html, /<span class="k-check k-check-risky"[^>]*><span class="k-check-bars" aria-hidden="true">(<i class="on"><\/i>){4}<\/span>Risky check<\/span>/);
    assert.equal(html.match(/class="k-check /g)?.length, 3);
  });

  test('Activity: covered by tests, the quick evidence check approving with a small fix, the findings with the Coder\'s answers and the Reviewer\'s ruling', () => {
    const at = (minutesAgo: number) => NOW - minutesAgo * MIN;
    const one = (step: string, kind: ActivityEntry['kind'], actor: string, words: string, minutesAgo: number, detail: ActivityEntry['detail'] = null, tried = 1): ActivityEntry => ({ at: at(minutesAgo), step, try: tried, kind, actors: [{ name: actor, sessionId: null }], parts: [{ words }], text: words, detail, links: {} });
    const entries = [
      one('Build', 'covers', 'Coder', 'covered check 1 with 3 new tests', 50, { covers: [{ n: 1, text: '`node --test notes/` passes.', tests: [{ test: 'notes/tags.test.js › tags are lower-cased', reused: false }] }, { n: 2, text: 'A note survives a reload.', tests: [] }] }),
      one('Check: Small', 'handover', 'Relay', 'handed the quick evidence check to Reviewer · fast model, low effort', 45),
      one('Check: Small', 'withfixes', 'Reviewer', 'approved with 1 small fix', 40, { findings: [{ severity: 'small', where: 'notes/tags.js:2', text: 'Say `#--` is not a tag.', state: 'open', answer: null, ruling: null }] }),
      one('Check: Normal · round 2', 'ruled', 'Reviewer', 'ruled on the disputed finding: dropped', 10, { findings: [{ severity: 'must', where: null, text: 'Save at most every 300 ms.', state: 'dropped', answer: { state: 'disputed', why: 'A delay loses the last keys.', by: 'Coder' }, ruling: { state: 'dropped', why: 'Agreed.' } }] }),
    ];
    const html = renderToStaticMarkup(<Activity entries={entries} files={[]} act={sliceAct as SliceActions} now={NOW} />);
    // Under the check's own heading, with its size and round
    assert.deepEqual([...html.matchAll(/<div class="k-label k-tl-head"><span>([^<]+)<\/span><\/div>/g)].map((m) => m[1]), ['Build', 'Check: Small', 'Check: Normal · round 2']);
    // Each new kind its own badge on the agent's initial
    assert.match(html, /aria-label="Covered by tests"[^>]*>.*?codicon-link/);
    assert.match(html, /aria-label="Approved with small fixes"[^>]*>.*?<span class="k-tl-badge k-tl-done"><span class="codicon codicon-verified"/);
    assert.match(html, /aria-label="Ruled on a disputed finding"[^>]*>.*?<span class="k-tl-badge k-tl-done"><span class="codicon codicon-law"/);
    // What they unfold to: each check with its tests (New, Reused, No test); each finding Must or Small, where, its answer and its ruling
    assert.match(html, /<div class="k-tl-said"><div class="k-line"><b>Check 1<\/b><\/div><div class="k-stack"><span><code>node --test notes\/<\/code> passes\.<\/span><div class="k-line"><span class="k-chip k-chip-work">New<\/span><code>notes\/tags\.test\.js › tags are lower-cased<\/code><\/div>/);
    assert.match(html, /<b>Check 2<\/b>.*?<span class="k-chip k-chip-bad">No test<\/span>/);
    assert.match(html, /<div class="k-line"><span class="k-chip">Small<\/span><code>notes\/tags\.js:2<\/code><\/div>/);
    assert.match(html, /<span class="k-chip k-chip-bad">Must<\/span><\/div><div class="k-stack"><span>Save at most every 300 ms\.<\/span><div class="k-line"><b>Coder<\/b><span class="k-chip k-chip-needs">Disputed<\/span><span>A delay loses the last keys\.<\/span><\/div><div class="k-line"><b>Reviewer<\/b><span class="k-chip k-chip-done">Dropped<\/span><span>Agreed\.<\/span><\/div>/);
  });

  test('Evidence: a check proved by tests says why it is not met, beside what was shown for it', () => {
    const shown = slice('10-keep.md', 'Keep notes', 'Build', {
      record: record('building', { tier: 'normal' }) as never,
      checks: [{ id: 'c2', n: 2, text: 'A note added, then the page reloaded: the note is still there.', kind: 'tests', status: 'not-met', why: 'No passing test covers it: what was shown is not one of the project\'s tests.', evidence: [] }] as never,
      evidence: [{ id: 2, checkId: 'c2', kind: 'shown', result: 'passed', text: 'Simulated the page in a vm.', files: ['notes/app.js'], stamp: 's', by: 'Coder', at: NOW - 5 * MIN, current: true }] as never,
    });
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={entriesOf(plan(milestone({ slices: [shown] })))[0]} tab="evidence" onTab={noop} act={sliceAct as SliceActions} history={[]} now={NOW} />);
    assert.match(html, /<span class="rl-k">Proved by tests · No passing test covers it: what was shown is not one of the project&#x27;s tests\.<\/span>/);
  });

  // (while the engine starts, nothing is read yet: General was missing, the page jumped to it later, and Approvals said
  // "Nothing yet." of what had not been read)
  test('Settings before anything has been read: every tab, General open, and "Reading…", never "Nothing yet."', () => {
    const html = renderToStaticMarkup(<SettingsSection bridge={bridge} setup={undefined} health={undefined} now={NOW} onSetupFix={noop} onSetupHide={noop} onCopyHealth={noop} onClearHealth={noop} />);
    assert.deepEqual([...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((tab) => `${tab[2]}${tab[1] === 'true' ? ' (open)' : ''}`), ['General (open)', 'Approvals', 'Tests']);
    assert.match(html, /<div class="rl-narrowcol"><p class="k-empty">Reading…<\/p>/);
    assert.doesNotMatch(html, /Nothing yet|k-settings/);
  });

  test('Settings › Approvals: exposes local Docker registry alongside command, tag, and none for viewing and editing', () => {
    const saved = renderToStaticMarkup(
      <SettingsSection
        bridge={bridge}
        setup={undefined}
        health={undefined}
        now={NOW}
        initialTab="approvals"
        initialApprovals={{
          leaving: {
            byItself: false,
            pullRequests: false,
            recipe: 'Publish to 10.99.0.1:5000/shepless/relay',
            proved: 'Proved without publishing: Dockerfile is in the project.',
            saved: { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/relay', dockerfile: 'Dockerfile' },
            suggestion: null,
          },
        }}
        onSetupFix={noop}
        onSetupHide={noop}
        onCopyHealth={noop}
        onClearHealth={noop}
      />,
    );
    assert.match(saved, /<b>How this project is released<\/b><span>Now: Publish to 10\.99\.0\.1:5000\/shepless\/relay\./);
    assert.match(saved, /Edit local Docker registry…/);
    assert.match(saved, /A command…/);
    assert.match(saved, /Tag the version and push/);
    assert.match(saved, /This project is not released/);
    assert.match(saved, /<b>Local Docker registry<\/b><span>Builds Dockerfile and pushes 10\.99\.0\.1:5000\/shepless\/relay \(\+ :latest\) with a git tag backup\.<\/span>.*?<code class="k-code">10\.99\.0\.1:5000\/shepless\/relay<\/code>.*?Edit<\/button>/);

    const editing = renderToStaticMarkup(
      <SettingsSection
        bridge={bridge}
        setup={undefined}
        health={undefined}
        now={NOW}
        initialTab="approvals"
        initialApprovals={{
          leaving: {
            byItself: false,
            pullRequests: false,
            recipe: null,
            proved: '',
            saved: null,
            suggestion: { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: 'Dockerfile' },
          },
          editingRegistry: true,
        }}
        onSetupFix={noop}
        onSetupHide={noop}
        onCopyHealth={noop}
        onClearHealth={noop}
      />,
    );
    assert.match(editing, /Use detected 10\.99\.0\.1:5000\/shepless\/iptv/);
    assert.match(editing, /aria-label="Registry" value="10\.99\.0\.1:5000"/);
    assert.match(editing, /aria-label="Image" value="shepless\/iptv"/);
    assert.match(editing, /aria-label="Dockerfile" value="Dockerfile"/);
    assert.match(editing, />Save<\/button>/);
    assert.match(editing, />Cancel<\/button>/);
  });

  test('Settings › Tests: the full run against its budget with its bar, when it was last timed and with what, and the budget', () => {
    const html = renderToStaticMarkup(<TestsTab bridge={bridge} now={NOW} initial={{ last: { id: 't', project: '/w', command: 'node --test notes/', startedAt: NOW - 120 * MIN, endedAt: NOW - 120 * MIN + 100_000, passed: 42, failed: 0, slowest: [] }, budgetMinutes: 3, command: 'node --test notes/', over: false }} />);
    assert.match(html, /<b>Test command<\/b><span>Runs before each slice merges: node --test notes\/<\/span><\/div><div class="k-line"><code class="k-code">node --test notes\/<\/code><button type="button" class="k-btn k-btn-sm">Change<\/button><\/div>/);
    assert.match(html, /<b>Full test run: 1 min 40 s of 3 min<\/b><span>Timed by Relay when nothing is being built, at most once a day and after each milestone is done\. Last timed 2h ago, with node --test notes\/: 42 passed\.<\/span>/);
    assert.match(html, /<span class="k-bar" role="img" aria-label="1 min 40 s of 3 min" title="1 min 40 s of 3 min"><i style="width:56%"><\/i><\/span>/);
    assert.match(html, /<b>Time budget for the full run<\/b>/);
    assert.doesNotMatch(html, /Effort follows/);
    // BarActions forwards disabled to overflow menu items
    const barHtml = renderToStaticMarkup(<BarActions actions={[{ label: 'Save', primary: true, run: noop }, { label: 'Edit', run: noop }, { label: 'Delete', danger: true, disabled: true, run: noop }]} />);
    assert.match(barHtml, /role="menuitem" class="k-menu-item k-menu-danger" disabled="">Delete<\/button>/);
  });
});

suite('A slice\'s "Now:" line and its steps (docs/design/mockups/slice-timeline.html)', () => {
  // (what `nowSaid` says of tiktok's M2 09 at the mock-up's four moments: src/runtime/core/sliceNow.test.ts proves the words)
  const CLASH = 'backend/tests/integration/test_worker_runtime.py';
  const moment: Record<'a' | 'b' | 'c' | 'd', SliceNow> = {
    a: { step: 'merge', word: 'Merging', text: 'main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py', whole: `main moved on (07 and 13 merged) · Coder is settling a clash in ${CLASH}`, since: NOW - 2 * MIN - 3000, bad: false, done: false, count: 1 },
    b: { step: 'merge', word: 'Merging', text: 'testing the merged result', whole: 'testing the merged result (make test)', since: NOW - 59_000, bad: false, done: false, count: 1 },
    c: { step: 'merge', word: 'Merging', text: 'the merged result failed its tests (backend) · Coder is fixing it', whole: 'the merged result failed its tests (backend) · Coder is fixing it', since: NOW - 3 * MIN - 51_000, bad: true, done: false, count: 2 },
    d: { step: 'merge', word: 'Merged', text: 'Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run', whole: 'Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run', since: null, bad: false, done: true, count: 1 },
  };
  const core = (now: SliceNow) => ({ state: now.done ? 'merged' : 'checking', held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 2, replans: 0, builds: 3 }, proof: '', review: { stage: 'approved', by: ['Security'], findings: [] }, times: { startedAt: NOW - 72 * MIN, mergedAt: null, building: 0, testing: 0, checking: 0, merging: 0, held: 0 }, now });
  const at = (key: 'a' | 'b' | 'c' | 'd'): SliceEntry => {
    const shownRecord = key === 'd' ? record('done', { mergeCommit: 'a0d5568', mergedInto: 'main', mergedAt: NOW - 10 * MIN, core: core(moment[key]) }) : record('merging', { core: core(moment[key]), progress: { stage: 'merging', doing: null, since: NOW - 72 * MIN } });
    return entriesOf(plan(milestone({ slices: slices.map((candidate) => (candidate.specFile === '02-queue.md' ? { ...candidate, record: shownRecord as never } : candidate)) }))).find((candidate) => candidate.n === '02') as SliceEntry;
  };
  const nowOf = (html: string) => /<div class="k-now[^"]*"[^>]*>.*?<\/div>/.exec(html)?.[0];

  test('the card in a chat: one line under its strip, "Now:", the step and what is happening, and how long that part has gone; the whole of it on its hover', () => {
    const card = (key: 'a' | 'b' | 'c' | 'd') => renderToStaticMarkup(<SliceCard entry={at(key)} act={sliceAct as SliceActions} now={NOW} onOpen={noop} />);
    const a = card('a');
    assert.match(a, /<\/ol><\/div><\/div><div class="k-now" title="[^"]+"><b>Now:<\/b>.*?<\/div><button type="button" class="k-ccard-fold"/, 'under the strip, above the fold');
    assert.equal(nowOf(a), `<div class="k-now" title="Merging · main moved on (07 and 13 merged) · Coder is settling a clash in ${CLASH} · 2 min"><b>Now:</b><span class="k-now-t">Merging · main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py</span><span class="k-now-time">· 2 min</span></div>`);
    assert.equal(nowOf(card('b')), '<div class="k-now" title="Merging · testing the merged result (make test) · 1 min"><b>Now:</b><span class="k-now-t">Merging · testing the merged result</span><span class="k-now-time">· 1 min</span></div>');
    const c = card('c');
    assert.equal(nowOf(c), '<div class="k-now k-now-bad" title="Merging · the merged result failed its tests (backend) · Coder is fixing it · 3 min"><b>Now:</b><span class="k-now-t">Merging · the merged result failed its tests (backend) · Coder is fixing it</span><span class="k-now-time">· 3 min</span></div>');
    // The step it is in says it has gone round: its second round of merging
    assert.match(c, /<li class="rl-step rl-step-now" aria-current="step" title="[^"]*Its second round of merging[^"]*"><span class="k-spin rl-dot" aria-hidden="true"><\/span>Merging<span class="k-stepn">·2<\/span><\/li>/);
    assert.doesNotMatch(card('a'), /k-stepn|Try \d of/);
    assert.equal(nowOf(card('d')), '<div class="k-now k-now-done" title="Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run"><b>Merged</b><span class="k-now-t">Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run</span></div>');
    // One line of a fixed height that never wraps; too long, its words are cut before the time, never the time
    const css = fs.readFileSync(path.join(process.cwd(), 'webview', 'app', 'kit', 'kit.css'), 'utf8');
    const rule = (name: string) => new RegExp(`\\n${name.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    assert.match(rule('.k-now'), /height: 20px;[\s\S]*white-space: nowrap;[\s\S]*overflow: hidden;/);
    assert.match(rule('.k-now-t'), /overflow: hidden;\s*text-overflow: ellipsis;/);
    assert.match(rule('.k-now-time'), /flex: none;/);
  });

  test('the drawer: the strip, each step a button to its group, the "Now:" line under it, opened on Steps (Overview first among its tabs, and no Evidence tab on the new core); once merged, one line says how long it took', () => {
    const page = (key: 'a' | 'd') => renderToStaticMarkup(<SlicePage bridge={bridge} entry={at(key)} tab="steps" onTab={noop} act={sliceAct as SliceActions} history={[]} now={NOW} />);
    const a = page('a');
    assert.match(a, /<ol class="rl-steps" aria-label="Where it is">(<li class="rl-step rl-step-past"[^>]*><button type="button" class="k-strip-btn">.*?<\/button><\/li>){4}<li class="rl-step rl-step-now" aria-current="step"[^>]*><button type="button" class="k-strip-btn"><span class="k-spin rl-dot" aria-hidden="true"><\/span>Merging<\/button><\/li><\/ol><div class="k-now-pad"><div class="k-now" title="[^"]+"><b>Now:<\/b>/);
    assert.deepEqual([...a.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`), ['Overview:false', 'Steps:true', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    // (each mark sits on the line of its word, inside a step's button too: a dot's and a spinner's own top margin, which
    // set them lower than the words in the drawer, is taken off for any dot in a step, not only one directly in it)
    const app = fs.readFileSync(path.join(process.cwd(), 'webview', 'app', 'app.css'), 'utf8');
    assert.match(app, /\n\.rl-step \.rl-dot \{\s*margin: 0;\s*\}/);
    assert.ok(app.indexOf('\n.rl-step .rl-dot {') > app.indexOf('\n.rl-dot.k-spin {'), 'after the spinner\'s own margin, so it wins');
    assert.doesNotMatch(app, /\.rl-step > \.rl-dot/);
    assert.match(a, /<p class="k-empty">Reading what happened…<\/p>$/, 'its steps are read from the engine');
    assert.doesNotMatch(a, />Activity</, 'Steps took the Activity tab\'s place');
    const d = page('d');
    assert.doesNotMatch(d, /rl-steps/);
    assert.match(d, /<div class="k-now k-now-done k-now-total" title="[^"]+"><b>Merged<\/b><span class="k-now-t">Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run<\/span><\/div><div class="k-tabs"/);
  });

  // The timeline as `stepsOf` gives it for moment a (its words proven in src/runtime/core/sliceNow.test.ts)
  const T0 = NOW - 72 * MIN;
  const line = (when: number, kind: ActivityEntry['kind'], who: string, text: string, more: Partial<ActivityEntry> = {}): ActivityEntry => ({ at: when, step: 'x', try: 1, kind, actors: [{ name: who, sessionId: null }], parts: [{ words: text }], text, detail: null, links: {}, ...more });
  const group = (step: SliceStep['step'], name: string, sum: string, goes: SliceStep['goes'], more: Partial<SliceStep> = {}): SliceStep => ({ step, name, count: 1, sum, at: goes[0]?.at ?? goes[0]?.entries[0]?.at ?? null, now: false, goes, ...more });
  const steps = (current: boolean): SliceStep[] => [
    group('plan', 'Plan', '5 checks', [{ head: null, at: null, took: null, why: null, entries: [line(T0, 'plan', 'Relay', 'built it from its plan as it stood: 5 checks, 14 files it may change, checked by Security')] }]),
    group('build', 'Build', '44 min · 3 tries', [
      { head: 'Try 1', at: T0, took: 19 * MIN, why: null, entries: [line(T0, 'handover', 'Relay', 'handed the build to Coder'), line(T0 + 19 * MIN, 'built', 'Coder', 'built it · 14 files', { took: 19 * MIN })] },
      { head: 'Try 2', at: T0 + 27 * MIN, took: 11 * MIN, why: 'sent back by Check, round 1', entries: [line(T0 + 27 * MIN, 'sentback', 'Relay', 'sent it back to Coder with what the check found')] },
    ]),
    group('test', 'Test', '18 min · 3 runs, 1 failed', [{ head: null, at: null, took: null, why: null, entries: [line(T0 + 53 * MIN, 'failed', 'Relay', 'ran make test · 3 failed, 205 passed (exit code 2)', { took: 16 * MIN, parts: [{ words: 'ran ' }, { code: 'make test' }, { words: ' · 3 failed, 205 passed (exit code 2)' }], detail: { text: 'What failed:\n- `backend/tests/unit/test_hub.py::test_pause`\n\n```\nmake: *** [test] Error 1\n```' } })] }]),
    group('check', 'Check', '8 min · round 2 approved by Security', [{ head: 'Round 1', at: T0 + 20 * MIN, took: 7 * MIN, why: 'Normal check: 14 files changed', entries: [line(T0 + 27 * MIN, 'asked', 'Security', 'asked for changes · 1 must, 2 small', { took: 7 * MIN, detail: { text: 'Pausing the hub can kill a background job slot.', findings: [{ severity: 'must', where: 'backend/app/collector/instagram_post_likers.py:334', text: 'a job slot is killed', state: 'open', answer: null, ruling: null }] } })] }]),
    group(
      'merge',
      current ? 'Merging' : 'Merged',
      current ? '2 min so far' : '13 min · a clash and one failed test run',
      [
        {
          head: 'Round 1',
          at: T0 + 70 * MIN,
          took: null,
          why: null,
          entries: [line(T0 + 70 * MIN, 'clash', 'Relay', `found a clash: 09 and 07 both changed ${CLASH}`), ...(current ? [line(NOW - 2 * MIN - 3000, 'working', 'Coder', 'is settling the clash in its own copy', { live: true }), line(NOW, 'note', 'Relay', 'then: added to main', { ahead: true })] : [line(T0 + 73 * MIN, 'added', 'Relay', 'added it to the project')])],
        },
      ],
      { now: current, count: current ? 2 : 1 },
    ),
  ];
  const draw = (list: SliceStep[], open?: Partial<Record<SliceStep['step'], boolean>>) => renderToStaticMarkup(<Timeline steps={list} files={[]} act={sliceAct as SliceActions} now={NOW} open={open} />);
  const heads = (html: string) => [...html.matchAll(/<button type="button" class="k-sg-head" aria-expanded="(true|false)">.*?<span class="k-sg-name">(.*?)<\/span>(?:<\/span>)?(?:<span class="k-sg-sum">· ([^<]*)<\/span>)?/g)].map((m) => `${m[2].replace(/<[^>]+>/g, '')} | ${m[3] ?? ''} | ${m[1] === 'true' ? 'open' : 'folded'}`);

  test('the timeline: a group a step, each said in one line; the step it is in open (with its count), the others folded to their line', () => {
    const html = draw(steps(true));
    assert.deepEqual(heads(html), ['Plan | 5 checks | folded', 'Build | 44 min · 3 tries | folded', 'Test | 18 min · 3 runs, 1 failed | folded', 'Check | 8 min · round 2 approved by Security | folded', 'Merging ·2 | 2 min so far | open']);
    assert.equal((html.match(/class="k-sg-body"/g) ?? []).length, 1, 'only the step it is in is open');
    assert.match(html, /<section class="k-sg k-sg-now" role="listitem" id="k-sg-merge"><button type="button" class="k-sg-head" aria-expanded="true"><span class="k-spin rl-dot" aria-hidden="true"><\/span><span class="k-sg-name">Merging<span class="k-stepn"> ·2<\/span><\/span>/);
    // Its go's head, what is under way (turning, its time so far), and what comes after it (quiet, nobody's, no time)
    assert.match(html, /<div class="k-try">Round 1<span>[^<]+<\/span><\/div>/);
    assert.match(html, /<div class="k-tl-ev k-tl-live"><div class="k-tl-line"><span class="k-tl-chips" role="img" aria-label="Under way" title="Under way"><span class="k-tl-chip k-tl-c1">C<span class="k-tl-badge k-tl-work"><span class="k-spin" aria-hidden="true"><\/span><\/span><\/span><\/span><span class="k-tl-text"><b class="k-tl-who">Coder<\/b> is settling the clash in its own copy<\/span><span class="k-tl-took">2 min so far<\/span>/);
    assert.match(html, /<div class="k-tl-ev k-tl-ahead"><div class="k-tl-line"><span class="k-tl-chips" aria-hidden="true"><span class="k-tl-chip">R<\/span><\/span><span class="k-tl-text">then: added to main<\/span><span class="k-tl-when"><\/span><\/div><\/div>/);
    // Merged: every step folded, the merge's line keeping what made it long
    const done = draw(steps(false));
    assert.deepEqual(heads(done).at(-1), 'Merged | 13 min · a clash and one failed test run | folded');
    assert.doesNotMatch(done, /k-sg-body|k-stepn/);
  });

  test('a folded step opened: its goes under their heads; a test run unfolds its output in place, the failing tests first; a verdict its plain sentence and findings', () => {
    const html = draw(steps(true), { build: true, test: true, check: true });
    assert.match(html, /<div class="k-try">Try 2<span>[^<]+ · 11 min · sent back by Check, round 1<\/span><\/div>/);
    assert.match(html, /<span class="k-tl-text"><b class="k-tl-who">Coder<\/b> built it · 14 files<\/span><span class="k-tl-took">19 min<\/span>/);
    const run = /<details class="k-tl-ev"><summary class="k-tl-line">(?:(?!<\/details>).)*?ran <code>make test<\/code> · 3 failed, 205 passed \(exit code 2\).*?<\/details>/s.exec(html)?.[0] ?? '';
    assert.match(run, /<span class="k-tl-took">16 min<\/span>/);
    assert.match(run, /<div class="k-tl-more"><div class="k-tl-md">.*What failed:.*<code>backend\/tests\/unit\/test_hub\.py::test_pause<\/code>.*make: \*\*\* \[test\] Error 1/s);
    assert.match(html, /<div class="k-try">Round 1<span>[^<]+ · 7 min · Normal check: 14 files changed<\/span><\/div>/);
    const verdict = /<details class="k-tl-ev"><summary class="k-tl-line">(?:(?!<\/details>).)*?asked for changes · 1 must, 2 small.*?<\/details>/s.exec(html)?.[0] ?? '';
    assert.match(verdict, /<div class="k-tl-more"><div class="k-tl-md">.*Pausing the hub can kill a background job slot\..*<\/div><div class="k-tl-said">.*<span class="k-chip k-chip-bad">Must<\/span><code>backend\/app\/collector\/instagram_post_likers\.py:334<\/code>/s);
  });

  test('Home\'s Working row says the same words on one line, with how long it has been going; the Board\'s card has no Now line, only its hover', () => {
    const html = renderToStaticMarkup(<WorkingRows rows={[{ entry: at('a'), open: noop }]} now={NOW} empty="" />);
    assert.match(html, new RegExp(`<span class="k-hrow-end">1 h 12 min</span><span class="k-hrow-s" title="Merging · main moved on \\(07 and 13 merged\\) · Coder is settling a clash in ${CLASH.replace(/[./]/g, '\\$&')}">Merging · main moved on \\(07 and 13 merged\\) · Coder is settling a clash in test_worker_runtime\\.py</span>`));
    assert.doesNotMatch(html, /k-hrow-says/, 'one line, never two');
    const board = renderToStaticMarkup(<Board milestones={[milestone()]} entries={[at('c')]} act={{} as never} />);
    assert.doesNotMatch(board, /k-now|Now:|Coder is fixing it<\//);
    assert.match(board, /<div class="k-bcard"[^>]* title="Merging · the merged result failed its tests \(backend\) · Coder is fixing it · [^"]+"/);
  });
});

suite('Line notes on a slice’s change', () => {
  test('are kept by the build they were written on: a slice built again starts with none', () => {
    const specPath = '.relay/milestones/v1/07-timeline.md';
    assert.equal(notesKey({ specPath, runId: 'run-1' }), notesKey({ specPath, runId: 'run-1' }));
    assert.notEqual(notesKey({ specPath, runId: 'run-1' }), notesKey({ specPath, runId: 'run-2' }));
    assert.notEqual(notesKey({ specPath, runId: null }), notesKey({ specPath, runId: 'run-1' }));
  });
});

suite('Token spend: one quiet phrase on a slice\'s page', () => {
  const spent = { input: 16_500_000, cacheRead: 15_000_000, output: 477_000, total: 16_977_000, byRole: { build: { input: 12_000_000, cacheRead: 10_000_000, output: 400_000, total: 12_400_000 }, review: { input: 4_500_000, cacheRead: 5_000_000, output: 77_000, total: 4_577_000 } } };
  const usage = { sliceId: 's', tokens: { input: 1_500_000, cached: 15_000_000, written: 0, output: 477_000 }, tokensRecorded: true, stepMinutes: { build: 1, test: 1, review: 1, merge: 1 }, minutes: 4, heldMinutes: 0, retries: 0, tries: [], findings: [] };
  const page = (seen?: unknown, tab: 'overview' | 'usage' = 'overview') => {
    const made = entriesOf(plan(milestone({ slices: [slice('11-spend.md', 'Spend', 'Build', { record: record('building', {}) as never })] })))[0];
    const seeing = { ...(bridge as object), peekView: (view: string) => (view.startsWith('efficiency:slice:') ? seen : undefined) } as unknown as typeof bridge;
    return renderToStaticMarkup(<SlicePage bridge={seeing} entry={made} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />);
  };

  test('counts are short: 950, 477k, 17.0M, 1.2B', () => {
    assert.deepEqual([0, 950, 999, 1_000, 476_600, 999_499, 999_500, 16_977_000, 1_234_000_000].map(tokenCount), ['0', '950', '999', '1k', '477k', '999k', '1.0M', '17.0M', '1.2B']);
    assert.equal(tokensSaid(spent), '17.0M tokens');
    assert.equal(tokenSplit(spent), '16.5M in (15.0M from cache) · 477k out');
    assert.equal(tokenSplit({ input: 900, cacheRead: 0, output: 40, total: 940 }), '900 in · 40 out');
  });

  test('the header and the open Usage tab say the same total from one view', () => {
    const html = page(usage, 'usage');
    assert.equal(html.match(/17\.0M tokens/g)?.length, 2, 'once in the header, once in the tab');
    const said = tokensSaid({ total: usageTotal(usage) });
    const header = html.match(/<button type="button" class="k-btn k-btn-quiet k-btn-sm">([^<]*tokens)<\/button>/)?.[1];
    const tab = html.match(/<div class="su-total">([^<]*tokens)<\/div>/)?.[1];
    assert.equal(header, tab, 'the header and the Usage total read the same');
    assert.equal(tab, said);
  });

  test('a slice with recorded spend says it once, by where it belongs, from the Usage view, and the phrase opens that tab', () => {
    const html = page(usage);
    assert.match(html, /· <button type="button" class="k-btn k-btn-quiet k-btn-sm">17\.0M tokens<\/button>/);
    assert.equal(html.match(/tokens</g)?.length, 1, 'said once on the page');
    assert.doesNotMatch(html, /style="/, 'no style written by hand');
    assert.doesNotMatch(page(undefined), /tokens/, 'a slice with none says nothing of tokens');
  });
});
