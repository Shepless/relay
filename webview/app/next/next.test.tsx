import { limitTone } from '../../../src/shared/limits';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Button, IconButton } from '../Button';
import { CommandBar, matchCommands, type Command } from './CommandBar';
import { renderToStaticMarkup } from 'react-dom/server';
import { Mark, Pip, statusOfLoop, statusOfWork } from './status';
import { checklistOf } from '../chat/Items';
import { SubPage, SubsList, subStatus, tiersSaid } from './SubsDrawer';
import { outlineOf } from '../chat/ChatView';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { JobGitSections, byDay, gitLog, leftBehind, needsDeciding } from './GitPanel';
import type { GitAction, GitActivityView, GitJob } from '../../../src/shared/contracts/git';
import { RoadmapList, isComplete } from './Roadmap';
import { entriesOf, markOf, phaseOf } from '../shell/model';
import type { PlanActions } from '../cockpit/Plan';
import { RunControl, runLine, runningOf } from './RunControl';
import type { ProductView } from '../../../src/shared/contracts/product';

suite('The redesign: one status language', () => {
  test('every state the engine reports is one of five: needs you, working, done, problem, not started', () => {
    assert.deepEqual(
      (['starting', 'working', 'waiting', 'done', 'idle', 'failed', 'stopped', 'cut_off', 'unknown'] as const).map(statusOfWork),
      ['work', 'work', 'needs', 'done', 'idle', 'prob', 'idle', 'prob', 'needs'],
    );
    assert.deepEqual((['running', 'approved', 'changes_needed', 'failed', 'stopped', 'interrupted'] as const).map((state) => statusOfLoop({ state })), ['work', 'done', 'prob', 'prob', 'idle', 'prob']);
    assert.match(renderToStaticMarkup(<Mark of="needs" />), /^<span class="mk mk-needs" role="img" aria-label="Needs you" title="Needs you"><span class="codicon codicon-bell"/);
    assert.match(renderToStaticMarkup(<Mark of="work" title="Writer is working" />), /aria-label="Writer is working".*<span class="k-spin"><\/span>/);
    assert.equal(renderToStaticMarkup(<Pip steps={['done', 'work', '', '']} label="Built" />), '<span class="pip" role="img" aria-label="Built"><i class="pip-done"></i><i class="pip-work"></i><i class=""></i><i class=""></i></span>');
  });
});

suite('The redesign: the chat', () => {
  test('"Requested → Done" becomes a checklist: done, a problem when it failed or was blocked, what is left open needs you; any other summary is left as written', () => {
    const summary = '**Requested → Done**\n- **Build the PDF** → done: docs/calculator-features.pdf\n- **Check the knowledge** → Failed (blocked): its folder was gone\n- **Left open**: re-run the check\n\nCannot verify it.';
    assert.deepEqual(checklistOf(summary).map((row) => row.status), ['done', 'prob', 'needs']);
    assert.deepEqual(checklistOf('Just a reply with\n- a list'), []);
    // Skipped on purpose is its own mark, not a failure; skipped because something failed is still a problem
    const skipped = '**Requested → Done**\n- **Checks**: skipped, because the change is documentation under `.relay/` only. The 202 existing tests still passed.\n- **Lint**: not run\n- **Deploy**: skipped because the build failed\n- **Tests**: nothing skipped, all passed';
    assert.deepEqual(checklistOf(skipped).map((row) => row.status), ['skip', 'skip', 'prob', 'done']);
    // A line that leaves something to the user needs them, whatever it starts with; one that only mentions them does not
    const left = '**Requested → Done**\n- **Browser check (acceptance item 27):** nobody verified the `n` key in the browser from `file://`; that is yours to do once the build is in the project.\n- **Deploy:** needs your sign-off first\n- **Build slice M4/03:** approved in round 1; passed 225 of 225.\n- **Docs:** written for you and the team';
    assert.deepEqual(checklistOf(left).map((row) => row.status), ['needs', 'needs', 'done', 'done']);
    assert.match(renderToStaticMarkup(<Mark of="skip" />), /^<span class="mk mk-skip" role="img" aria-label="Skipped" title="Skipped"><span class="codicon codicon-circle-slash"/);
    // Good news is not a failure; sub-points stay with their point; nothing left open is not "needs you"
    const real = [
      '**Requested → Done**',
      '- **Build slice 03 through the review loop:** approved in one round of two by Reviewer, Tester and Security.',
      '- **What changed:** five files, the same set as the earlier unmerged build:',
      '  - `backend/a.ts`',
      '  - `backend/b.ts`',
      '- **Checks:** Relay ran `bash ship-checks.sh` and it passed (exit 0). My own run gave 14 passed, 0 failed.',
      '- **Still open:**',
      '',
      'Thanks.',
    ].join('\n');
    assert.deepEqual(checklistOf(real).map((row) => row.status), ['done', 'done', 'done', 'done']);
    assert.equal(checklistOf(real)[3].text, '**Still open:** nothing');
    assert.equal(checklistOf(real)[1].text, '**What changed:** five files, the same set as the earlier unmerged build:\n- `backend/a.ts`\n- `backend/b.ts`');
    const words = (line: string) => checklistOf(`Requested → Done\n- ${line}`)[0].status;
    assert.deepEqual(['No errors, no tests failed.', 'It did not fail this time.', 'Done without failures.', '3 failed, 11 passed.', 'Blocked on the API key.', 'Could not reach the server.'].map(words), ['done', 'done', 'done', 'prob', 'prob', 'prob']);
    assert.deepEqual(['**Still open:** none.', 'Still open: nothing', 'Left open: re-run the check'].map(words), ['done', 'done', 'needs']);
    assert.equal(checklistOf('Requested → Done\n- **Still open:**\n  - decide the port')[0].status, 'needs');
  });

  test('the outline lists what you asked, each job, each problem and each summary, in order', () => {
    const turn = (id: string, state = 'ended') => ({ id, state }) as never;
    const blocks = [
      { turn: turn('t1'), opening: { payload: { text: 'Make me a PDF\nplease' } }, entries: [], summary: undefined, edits: [] },
      { turn: turn('t2'), opening: undefined, entries: [{ kind: 'notice', payload: { noticeKind: 'loop', loopId: 'l1' } }], summary: { payload: { text: 'x' } }, edits: [] },
      { turn: turn('t3', 'failed'), opening: { payload: { text: 'From Lead', source: 'mail' } }, entries: [], summary: undefined, edits: [] },
    ] as never;
    const loops = new Map([['l1', { title: 'Build: Trigonometry', state: 'running' }]]) as never;
    assert.deepEqual(outlineOf(blocks, loops).map((entry) => [entry.turnId, entry.status, entry.text]), [
      ['t1', 'idle', 'You: Make me a PDF'],
      ['t2', 'work', 'Build: Trigonometry'],
      ['t2', 'done', 'Requested → Done'],
      ['t3', 'prob', 'A reply that did not finish'],
    ]);
  });
});

suite('The roadmap: one slice, one status line', () => {
  const noop = () => undefined;
  const did: string[] = [];
  const planActions = { build: (specPath: string) => did.push(`build:${specPath}`), tick: noop, open: (target: string) => did.push(`open:${target}`), openChat: noop, planMilestone: (id: string) => did.push(`plan:${id}`), planRoadmap: noop, cancel: noop } as unknown as PlanActions;
  const more = { retry: (specPath: string) => did.push(`retry:${specPath}`), retryMilestone: (id: string) => did.push(`retryMilestone:${id}`), commitFirst: () => did.push('commitFirst') };
  const record = (state: 'building' | 'checking' | 'reviewing' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({ id: 'x', project: '/w', specPath: 'x', state, reason: null, runId: 'r', mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: 1, updatedAt: 1, detail: '', tries: null, retry: null, ...extra });
  const slice = (n: string, title: string, line: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${n}.md`, specFile: `${n}.md`, title, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 6 }, report: null, noTests: false, landing: null, runId: null, sessionId: null, line, record: null, ...extra });
  const slices = [
    slice('01', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', { record: record('done', { mergeCommit: '3f2a91c', mergedInto: 'milestone/v1', mergedAt: new Date(2026, 10, 20, 16, 4).getTime() }) as never }),
    slice('02', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', { record: record('merging') as never }),
    slice('03', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', { record: record('failed', { reason: 'the tests still fail after 3 tries (npm test)', retry: 'build' }) as never }),
    slice('04', 'Prompts', 'Plan · ready to build'),
    // (never agreed, as plans once were: it is planned like any other, and waits its turn)
    slice('05', 'Arcs', 'Plan · ready to build', { status: 'draft' }),
    slice('06', 'Voices', 'Plan · waits for Prompts', { blockedOn: ['Prompts'] }),
  ];
  const milestone = (extra: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'v1', title: 'Foundation', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: 6, done: 1, canPlan: false, next: null, ready: ['.relay/milestones/v1/04.md'], serial: false, planning: null, slices, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null }, ...extra });
  const plan = (m: PlanMilestone): Plan => ({ title: 'WAN Editor roadmap', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: 6, done: 1, milestones: [m] });

  test('each slice is one row: its mark, its one status line, and at most one button', () => {
    const html = renderToStaticMarkup(<RoadmapList plan={plan(milestone())} actions={planActions} more={more} onSlice={noop} />);
    // (what it is and how far: its branch and Delete are on its own page, not on every card of the list)
    assert.match(html, /<section class="k-panel" aria-label="Foundation" data-open="true"><div class="k-ph"><span class="k-mark k-mark-\w+" aria-hidden="true"><\/span><span class="k-ph-title">Foundation<\/span>/);
    assert.doesNotMatch(html, /milestone\/v1<\/code>|>Delete</);
    // (how far it is is a bar: the header carries no count, the numbers are on hover and on its own page)
    assert.match(html, /<span class="rm-bar" role="img" aria-label="1 of 6 slices done" title="1 of 6 slices done">/);
    assert.doesNotMatch(html, /1 of 6 done</);
    const rows = [...html.matchAll(/<div class="rm-slice rm-(\w+)">.*?<span class="rm-slice-title">(.*?)<\/span><span class="rm-slice-line"><span class="k-chip k-chip-(\w+)">(.*?)<\/span>(?:<span>(.*?)<\/span>)?<\/span><\/button>(?:<button[^>]*>(.*?)<\/button>)?<\/div>/g)].map((row) => [row[1], row[2], `${row[4]} (${row[3]})${row[5] ? ` · ${row[5]}` : ''}`, row[6]?.replace(/<[^>]+>/g, '') ?? null]);
    assert.deepEqual(rows, [
      // (how it stands is one coloured word, the same word and colour as on Home, then what there is to add)
      ['done', 'Core backend', 'Done (done) · Merged into milestone/v1 as 3f2a91c', null],
      ['merging', 'Job queue', 'Merging (work) · Settling a clash in index.ts, then the tests again', null],
      ['failed', 'Scrapbook grid', 'Failed (bad) · The tests still fail after 3 tries (npm test)', 'See why'],
      ['plan', 'Prompts', 'Planned (quiet) · Ready to build', 'Build'],
      // (a plan is never the owner's to agree: one that is not next to build says nothing more, and has no button)
      ['plan', 'Arcs', 'Planned (quiet)', null],
      ['plan', 'Voices', 'Planned (quiet) · Waits for Prompts', null],
    ]);
    assert.match(html, /Each slice is merged into <code>main<\/code> by itself as soon as its tests pass and its check is passed\./);
    const listed = entriesOf(plan(milestone()));
    assert.deepEqual([phaseOf(slices[0]), markOf(listed[2]), markOf(listed[4]), markOf(listed[5])], ['done', 'prob', 'idle', 'idle']);
    // A slice ticked off before slices had records is done
    assert.equal(phaseOf(slice('00', 'Old', 'Done', { checked: true })), 'done');
  });

  test('the list is what is left to do; complete milestones are folded away until asked for, or until one of them is what is open', () => {
    const done = (id: string, title: string, record: PlanMilestone['record'] = null) => milestone({ id, title, record, slices: [slice(`${id}-a`, 'Old', 'Done', { checked: true })] });
    const merged = { branch: 'milestone/m4', baseBranch: 'main', state: 'done' as const, reason: null, mergeCommit: 'abc1234', mergedAt: 1 };
    const waiting = { ...merged, state: 'awaiting' as const, mergeCommit: null, mergedAt: null };
    const all = [done('m1', 'Scientific', waiting), milestone(), done('m3', 'Parallel test'), done('m4', 'History tape', merged)];
    // Complete: every slice done, and merged when it is one Relay merges. One that waits for the owner is still to do
    assert.deepEqual(all.map(isComplete), [false, false, true, true]);
    const names = (html: string) => [...html.matchAll(/<section class="k-panel[^"]*" aria-label="([^"]+)"/g)].map((m) => m[1]);
    const list = (selected?: string) => renderToStaticMarkup(<RoadmapList plan={{ ...plan(milestone()), milestones: all }} actions={planActions} more={more} onSlice={noop} selected={selected} />);
    assert.deepEqual(names(list()), ['Scientific', 'Foundation']);
    assert.match(list(), /<div class="k-label">To do<\/div>.*<button type="button" class="k-btn">Show complete · 2<\/button>/);
    assert.doesNotMatch(list(), />Complete<\/span>/);
    // A complete milestone that is open beside the list is in it
    assert.deepEqual(names(list('m4')), ['Scientific', 'Foundation', 'Parallel test', 'History tape']);
    assert.match(list('m4'), /<div class="k-label">Complete<\/div>.*>Hide complete<\/button>/);
    // With nothing complete there are no headings at all
    assert.doesNotMatch(renderToStaticMarkup(<RoadmapList plan={plan(milestone())} actions={planActions} more={more} onSlice={noop} />), /To do<|Show complete/);
  });

  test('a finished milestone that cannot be merged says why, with the one step: commit first, or retry', () => {
    const waiting = milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'commit first: your uncommitted changes to notes.txt are in the way', mergeCommit: null, mergedAt: null, failure: { owner: 'commit', branch: null, again: 'Merges it again.', output: null, tried: [] } } });
    const html = renderToStaticMarkup(<RoadmapList plan={plan(waiting)} actions={planActions} more={more} onSlice={noop} />);
    assert.match(html, /Every slice is done, but it is not merged into <code>main<\/code> yet\. Commit first: your uncommitted changes to notes\.txt are in the way\./);
    assert.match(html, /Commit and carry on/);
    const clash = renderToStaticMarkup(<RoadmapList plan={plan(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'it clashes with main in a.txt', mergeCommit: null, mergedAt: null } }))} actions={planActions} more={more} onSlice={noop} />);
    // Never a bare Retry: without the host's newer actions it reads "Try again"; with them, Lead can be given it,
    // and what only the owner can do has its own button
    assert.match(clash, /It clashes with main in a\.txt\..*>Try again</);
    assert.doesNotMatch(clash, />Retry</);
    const failing = (failure: Record<string, unknown>) => renderToStaticMarkup(<RoadmapList plan={plan(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'the tests fail on the whole milestone (npm test)', mergeCommit: null, mergedAt: null, failure: { owner: null, branch: null, again: 'Trying again runs the tests on all of it.', output: null, tried: [], ...failure } as never } }))} actions={planActions} more={{ ...more, fixMilestone: () => did.push('fix'), settleMilestone: () => did.push('settle') }} onSlice={noop} />);
    assert.match(failing({}), />Fix it with Lead<\/button><button[^>]*title="Trying again runs the tests on all of it\."[^>]*>Try again</);
    assert.match(failing({ owner: 'switch', branch: 'main' }), />Switch back to main<\/button>/);
    assert.match(failing({ owner: 'allow' }), />Allow the tests and try again<\/button>/);
    assert.match(renderToStaticMarkup(<RoadmapList plan={plan(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } }))} actions={planActions} more={more} onSlice={noop} />), /Merged into <code>main<\/code> as <code>abc1234<\/code>\./);
    // Home: the same, as rows
  });
});

suite('Run the product', () => {
  const noop = () => undefined;
  const did: string[] = [];
  const actions = { start: (target: string) => did.push(`start:${target}`), stop: () => did.push('stop'), open: noop, log: noop, setup: () => did.push('setup') };
  const recipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://localhost:5173' };
  const targets = [{ key: 'main', title: 'main (what is merged)' }, { key: 'v1', title: 'Foundation (in progress)' }];
  const run = (state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed', extra: Partial<NonNullable<ProductView['run']>> = {}) => ({ target: 'v1', state, url: recipe.url, reason: null, copied: true, startedAt: 1, ...extra });

  test('until the project has a run recipe, the one step is to have Lead work it out', () => {
    const html = renderToStaticMarkup(<RunControl run={runningOf({ recipe: null, problem: null, targets: [], run: null }, actions)} />);
    assert.match(html, /Relay does not know how to start this project yet\..*Have Lead work it out/);
    assert.equal(/k-select/.test(html), false);
    assert.equal(renderToStaticMarkup(<RunControl run={runningOf(undefined, actions)} />), '');
  });

  test('pick main or a milestone and start it; while it runs, where it runs and on what content, with Stop', () => {
    const stopped = renderToStaticMarkup(<RunControl run={runningOf({ recipe, problem: null, targets, run: null }, actions)} />);
    assert.match(stopped, /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>main \(what is merged\)<\/span><\/li><li data-i="\d+" role="option" aria-selected="false" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true"><\/span><span>Foundation \(in progress\)<\/span><\/li>/);
    // (one line while nothing runs: what to run, and Start)
    assert.match(stopped, /<section class="k-box k-box-tight"><div class="k-line"><label class="k-field k-field-inline"><span class="k-field-name">Run<\/span><span class="k-select">.*>Start<\/button>/);
    assert.doesNotMatch(stopped, /Not running|Show the log/);
    const running = renderToStaticMarkup(<RunControl run={runningOf({ recipe, problem: null, targets, run: run('running') }, actions)} />);
    assert.match(running, /<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="What to run" disabled="">.*?<ul class="k-select-list" role="listbox" aria-label="What to run" hidden="">.*<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Foundation/);
    assert.match(running, />Stop<\/button>.*Running at http:\/\/localhost:5173 · on a copy of your content.*Open it.*Show the log/);
    assert.deepEqual(
      [run('running', { target: 'main', copied: false }), run('running', { copied: false }), run('starting'), run('stopping'), run('failed', { reason: 'Error: port 5173 is already allocated' }), run('stopped')].map((state) => runLine({ recipe, problem: null, targets, run: state })),
      [
        'Running at http://localhost:5173 · on your own content',
        'Running at http://localhost:5173 · starting empty: Relay does not know where this project keeps its content',
        'Starting Foundation…',
        'Stopping Foundation…',
        'It did not start: Error: port 5173 is already allocated.',
        'Not running.',
      ],
    );
    // While its start or stop command runs it says so: a turning ring, the word on a button that cannot be pressed, and nothing else to click
    for (const [state, word] of [['starting', 'Starting'], ['stopping', 'Stopping']] as const) {
      const moving = renderToStaticMarkup(<RunControl run={runningOf({ recipe, problem: null, targets, run: run(state) }, actions)} />);
      assert.match(moving, new RegExp(`<button type="button" class="k-select-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="What to run" disabled="">.*?<ul class="k-select-list" role="listbox" aria-label="What to run" hidden="">.*<button type="button" class="k-btn" disabled="">.*${word}…</button>.*${word} Foundation…`));
      assert.doesNotMatch(moving, />Stop<|>Start<|Open it|Show the log/);
    }
    // A milestone that was running and is now merged (no longer offered): main is picked
    assert.match(renderToStaticMarkup(<RunControl run={runningOf({ recipe, problem: null, targets: [targets[0]], run: run('stopped') }, actions)} />), /<span class="k-select-value">main \(what is merged\)<\/span>/);
    // A slice that waits for the owner's review can be picked too, by its number and title; running, it says it is not merged
    const sliced = { recipe, problem: null, targets: [targets[0], { key: 'slice:a/10-dark.md', title: '10-dark (your review)', kind: 'slice' as const, specPath: 'a/10-dark.md' }], run: run('running', { target: 'slice:a/10-dark.md', copied: true }) };
    const names = new Map([['slice:a/10-dark.md', 'Slice 10: Dark theme (your review)']]);
    assert.match(renderToStaticMarkup(<RunControl run={runningOf(sliced, actions)} names={names} />), /<li data-i="\d+" role="option" aria-selected="true" class="k-select-item[^"]*"><span class="k-select-tick" aria-hidden="true">✓<\/span><span>Slice 10: Dark theme \(your review\)<\/span><\/li>/);
    assert.match(runLine(sliced, names), / · Slice 10: Dark theme, not merged yet · on a copy of your content$/);
  });
});

suite('Git: what Relay did with git', () => {
  const noop = () => undefined;
  const calls: string[] = [];
  const act = { compare: (id: string) => calls.push(`compare:${id}`), drop: (id: string) => calls.push(`drop:${id}`), removeCopy: (id: string) => calls.push(`remove:${id}`), open: noop };
  const now = new Date(2026, 10, 20, 16, 30).getTime();
  const action = (id: number, at: number, kind: string, text: string, more: Partial<GitAction> = {}): GitAction => ({ id, at, place: 'checkout', kind, outcome: 'done', text, detail: null, ref: null, runId: null, worktreeId: null, ...more });
  const view: GitActivityView = {
    repoRoot: '/w',
    branch: 'main',
    leftovers: [
      { kind: 'stash', id: 'a'.repeat(40), at: now - 60_000, title: "Your changes to 5 files, in git's stash", text: '3 files differ from yours now', files: ['a', 'b', 'c', 'd', 'e'], differs: ['a', 'b', 'c'] },
      { kind: 'copy', id: 'w1', at: now - 3_600_000, title: 'Work from "Scope milestone M4", a job of Lead\'s', text: "The job was stopped before its work was added to your project, so the work is only in the job's own copy: 2 files. Removing the copy throws it away", files: ['.relay/milestones/M4/01-tape.md', 'calculator/tape.js'], differs: [], runId: 'r9' },
    ],
    actions: [
      action(3, now - 60_000, 'refused', "Tried to add the job's work; git refused, so nothing was merged", { outcome: 'failed', detail: 'Your local changes would be overwritten.' }),
      action(2, now - 120_000, 'committed', "Committed the job's work in its copy", { place: 'copy', ref: 'af2a178' }),
      action(1, now - 86_400_000, 'copy_made', 'Made a copy of the project for a job', { place: 'copy' }),
    ],
  };

  test('a job\'s git sections', () => {
    const job: GitJob = {
      worktreeId: 'w1', branch: 'relay/build-78cfcb', path: '/copies/build-78cfcb', startedFrom: { sha: 'a169c39', subject: 'Merge pull request #300' }, yourBranch: 'main', behind: 0,
      commits: [{ sha: 'af2a178', subject: 'Slice 01: Core Backend', author: 'Coder' }], uncommitted: 0,
      files: [{ path: 'backend/src/index.ts', added: 51, removed: 7 }], links: ['backend/node_modules'],
      tested: { command: 'npm test', at: now - 600_000, passed: true, stamp: '7f3a1c2deadbeef' },
      preview: [{ path: 'a.md', state: 'combines' }, { path: 'daemon.md', state: 'overlaps' }],
      actions: [action(1, now - 900_000, 'copy_made', 'Made a copy of the project for a job', { place: 'copy' })],
    };
    const shown: string[] = [];
    const html = renderToStaticMarkup(<JobGitSections job={job} now={now} show={(file) => shown.push(file)} />);
    // Each part is a panel; a branch, a commit and a file are the kit's own pieces
    assert.match(html, /<section class="k-panel" aria-label="Its own copy" data-open="true">.*<code class="k-code">relay\/build-78cfcb<\/code>/);
    assert.match(html, /no new commits since/);
    assert.match(html, /Its work · 1 commit · 1 file/);
    assert.match(html, /<span class="k-file-name" title="backend\/src\/index\.ts">index\.ts<\/span><span class="k-delta"[^>]*><span class="k-delta-add">\+51<\/span><span class="k-delta-del">−7<\/span><\/span><span class="k-file-dir">backend\/src<\/span>/);
    assert.match(html, /backend\/node_modules<\/code> · a link Relay made, left out/);
    // (whether its tests passed is its Evidence, not said again here)
    assert.doesNotMatch(html, /on exactly these files|Tested/);
    assert.match(html, /1 file you edited <span class="sp-note">combine cleanly; yours go back on top/);
    assert.match(html, /daemon\.md<\/code> <span class="sp-note">you both changed the same lines/);
    assert.equal((html.match(/<section class="k-panel"/g) ?? []).length, 4);
  });

  test('the panel: what was left behind, then every action by day, each tagged with where it happened', () => {
    assert.deepEqual(byDay(view.actions, now).map((group) => [group.day, group.actions.length]), [['Today', 2], ['Yesterday', 1]]);
    assert.ok(needsDeciding(view).length > 0);
    const html = renderToStaticMarkup(<>{leftBehind(view, act)}{gitLog(view, now)}</>);
    assert.match(html, /Left behind · 2/);
    // A job's leftover work says what the job was, how it ended and which files it is in, and can be thrown away; it is
    // never added from here (work reaches the project only as a slice)
    assert.match(html, /<b>Work from &quot;Scope milestone M4&quot;, a job of Lead&#x27;s<\/b>.*The job was stopped before its work was added.*<span class="git-left-files"><code>\.relay\/milestones\/M4\/01-tape\.md<\/code><code>calculator\/tape\.js<\/code><\/span>.*>Throw its work away<\/button>/);
    assert.doesNotMatch(html, /Add its work/);
    assert.match(html, /git refused, so nothing was merged<span class="k-chip git-checkout">your folder<\/span><span class="git-detail">Your local changes would be overwritten\.<\/span>/);
    assert.match(html, /Committed the job&#x27;s work in its copy<code class="git-ref">af2a178<\/code><span class="k-chip git-copy">job copy<\/span>/);
  });
});

suite('The redesign: the subscriptions drawer', () => {
  const sub = (name: string, limits: { label: string; usedPercent: number; status?: string }[], more: Record<string, unknown> = {}) =>
    ({ name, kind: 'claude', command: name.toLowerCase(), account: { label: null, email: null, plan: 'Max' }, working: 0, limits: limits.map((row) => ({ runnerKind: 'claude', resetsAt: null, status: null, updatedAt: 1_000, ...row })), usageSupported: true, models: [], modelsState: 'unknown', version: { kind: 'own', current: null, available: null, trying: null, note: null }, ...more }) as never;
  const actions = new Proxy({}, { get: () => () => undefined }) as never;
  const noop = () => undefined;

  test('Subscriptions lists each AI tool on one line, closest to its limit first: a dot for how close it is, and its fullest limit (the owner, 2026-11-29)', () => {
    const subs = [sub('Codex', [{ label: 'Weekly', usedPercent: 20 }]), sub('Claude Code', [{ label: 'Five-hour', usedPercent: 40 }, { label: 'Weekly', usedPercent: 88 }], { working: 2 })];
    const html = renderToStaticMarkup(<SubsList subs={subs} selected="Codex" onPick={noop} onAdd={noop} reading={false} />);
    assert.match(html, /^<header class="k-pagebar"><h2>Subscriptions<\/h2><button[^>]*>.*Add<\/button><\/header>/);
    assert.ok(html.indexOf('<b>Claude Code</b>') < html.indexOf('<b>Codex</b>'), 'the closest to its limit first');
    // (88%: amber, and only its fullest limit is said; every allowance is on its page)
    assert.match(html, /<span class="k-mark k-mark-needs" aria-hidden="true"><\/span><b>Claude Code<\/b><span class="rl-ago rl-tone-needs" title="2 working · Weekly · 88%">2 working · Weekly · 88%<\/span>/);
    assert.doesNotMatch(html, /Five-hour|k-panel|k-bar/);
    assert.match(html, /aria-current="true"><span class="k-mark k-mark-done" aria-hidden="true"><\/span><b>Codex<\/b><span class="rl-ago" title="Weekly · 20%">Weekly · 20%<\/span>/);
    // (its name keeps its width and its meta gives way, which only the subscription rows do: an agent's or a topic's
    // name gives way to its short word)
    assert.equal((html.match(/class="rl-item rl-item-one rl-item-subs"/g) ?? []).length, 2);
    assert.match(renderToStaticMarkup(<SubsList subs={[]} selected={undefined} onPick={noop} onAdd={noop} reading={false} />), /A subscription is an AI tool/);
    assert.match(renderToStaticMarkup(<SubsList subs={undefined} selected={undefined} onPick={noop} onAdd={noop} reading={false} />), /Loading…/);
  });

  test('a subscription\'s page: how it stands, every allowance, the tiers that use it (not a list of agents); no empty parts; a limit used up is a problem, and said', () => {
    const page = renderToStaticMarkup(<SubPage sub={sub('Claude Code', [{ label: 'Five-hour', usedPercent: 40 }, { label: 'Weekly', usedPercent: 88 }], { working: 2, tiers: ['fast', 'deep'], models: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `m${n}`, label: `Model ${n}` })) })} now={61_000} reading={false} actions={actions} />);
    // (signed in: Sign in is under More; Read usage again is plain, and there is no other way to read it again)
    assert.match(page, /^<h1 class="k-page-title">Claude Code<\/h1>.*>Sign in<\/button>.*>Remove<\/button>.*<button type="button" class="k-btn"[^>]*>.*Read usage again<\/button>/);
    assert.match(page, /<span class="k-chip k-chip-needs k-chip-lg">Nearly used up<\/span><span class="k-hint">Read 1 min ago<\/span>.*<p class="k-lede">Max plan<\/p>/);
    assert.match(page, /Allowances.*Weekly.*Five-hour.*Runs on it<\/span><\/div><p>In the Fast and Deep tiers<\/p>/);
    // (the tiers say where agents run: no agent's name, and no fallback list)
    assert.doesNotMatch(page, /<span class="k-chip">(Lead|Coder)<\/span>|Falls back to it/);
    assert.deepEqual([tiersSaid(['standard']), tiersSaid(['fast', 'standard', 'deep'])], ['In the Standard tier', 'In the Fast, Standard and Deep tiers']);
    // (a tool no tier names says so, and where that is decided)
    assert.match(renderToStaticMarkup(<SubPage sub={sub('Codex', [])} now={0} reading={false} actions={actions} />), /Runs on it.*No tier uses it\. Model tiers, in Global Settings, decide what each tier runs on\./);
    assert.doesNotMatch(page, /Version|Started with|Model 5|An AI tool Relay runs agents on/);
    const used = sub('Claude Code', [{ label: 'Weekly', usedPercent: 100, status: 'rejected' }]);
    assert.equal(subStatus(used), 'prob');
    assert.match(renderToStaticMarkup(<SubPage sub={used} now={0} reading={false} actions={actions} />), /Used up<\/span>.*Weekly used up\./);
  });

  test('each part is a full-bleed hairline section, and every allowance a usage bar in its own row (three columns on a desktop, stacked on a phone)', () => {
    const page = renderToStaticMarkup(<SubPage sub={sub('Claude Code', [{ label: 'Five-hour', usedPercent: 40 }, { label: 'Weekly', usedPercent: 88 }], { tiers: ['standard'] })} now={0} reading={false} actions={actions} />);
    assert.equal((page.match(/<section class="sd-sec[^"]*">/g) ?? []).length, 3);
    assert.match(page, /<section class="sd-sec">.*Allowances.*<div class="sd-usage"><div class="limit"><span class="limit-name">Weekly<\/span><span class="limit-value">88%<\/span><span class="bar high" role="progressbar" aria-valuenow="88"[^>]*><i style="width:88%"><\/i><\/span><\/div><div class="limit"><span class="limit-name">Five-hour<\/span>/);
    const css = fs.readFileSync(path.join(path.resolve(__dirname, '..', '..', '..', '..', '..'), 'webview', 'app', 'app.css'), 'utf8');
    const rule = (selector: string, from = 0) => {
      const at = css.indexOf(`${selector} {`, from);
      assert.ok(at >= 0, `${selector} is styled`);
      return css.slice(at, css.indexOf('}', at));
    };
    const ours = css.indexOf('Global Subscriptions (Approach B)');
    assert.match(rule('.sd-sec', ours), /border-top: 1px solid var\(--r-line\);/);
    assert.match(rule('.sd-usage .limit', ours), /grid-template-columns: minmax\(0, 2fr\) minmax\(0, 3fr\) minmax\(3ch, auto\);[\s\S]*grid-template-areas: 'name bar value';/);
    // (a phone: stacked, the bar under its name, and nothing wider than the screen; touch targets of 44px)
    const phone = css.indexOf('@media (max-width: 899px)', ours);
    assert.match(rule('.sd-usage .limit', phone), /grid-template-columns: minmax\(0, 1fr\) auto;[\s\S]*grid-template-areas: 'name value' 'bar bar';/);
    assert.match(rule('.sf-mobile .sd-usage .limit', ours), /grid-template-areas: 'name value' 'bar bar';/);
    assert.match(css.slice(phone), /\.sd-details \.k-disc,\s*\.sd-details \.k-btn \{\s*min-height: 44px;/);
    assert.match(rule('.sf-mobile .sd-details .k-btn', ours), /min-height: 44px;/);
    assert.match(rule('.sd-details .k-kv code', ours), /overflow-wrap: anywhere;/);
    assert.doesNotMatch(css.slice(ours), /#[0-9a-fA-F]{3,8}\b|\brgba?\(|font-size: \d|border-radius: \d/, 'only k-* and r-* tokens');
  });

  test('how it is started, its version and its models are behind a closed More details; the tiers that use it stay in sight, and every action is still there', () => {
    const models = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `m${n}`, label: `Model ${n}` }));
    const tool = sub('Claude Code', [{ label: 'Weekly', usedPercent: 20 }], { tiers: ['deep'], models, version: { kind: 'own', current: '2.3.1', available: null, trying: null, note: null } });
    const shut = renderToStaticMarkup(<SubPage sub={tool} now={0} reading={false} actions={actions} />);
    assert.match(shut, /<section class="sd-sec sd-details"><button type="button" class="k-disc" aria-expanded="false">.*<span>More details<\/span><\/button><\/section>/);
    assert.match(shut, /In the Deep tier/);
    assert.doesNotMatch(shut, /Started with|2\.3\.1|Model 1|k-kv/);
    // (every action, in the page bar, as before)
    assert.match(shut, />Sign in<\/button>.*>Edit how it is started<\/button>.*>Remove<\/button>.*Read usage again<\/button>/);
    const open = renderToStaticMarkup(<SubPage sub={tool} now={0} reading={false} actions={actions} detailsOpen />);
    assert.match(open, /aria-expanded="true">.*<dl class="k-kv">.*<dt>Started with<\/dt><dd><code>claude code<\/code><\/dd>.*<dt>Version<\/dt><dd>2\.3\.1<\/dd>.*<dt>Models<\/dt><dd>.*Model 4.*Show all 6/);
    assert.doesNotMatch(open, /Model 5/);
    // (an update waiting opens the details too, and the open state follows the tool and its trial: one key for each)
    const update = sub('Claude Code', [], { version: { kind: 'tested', current: '2.3.1', available: '2.4.0', trying: null, note: null } });
    assert.match(renderToStaticMarkup(<SubPage sub={update} now={0} reading={false} actions={actions} />), /aria-expanded="true"/);
    // (the same tool, its trial over: closed again; the key changes with it, so the open state is not left over)
    const idle = sub('Claude Code', [], { version: { kind: 'own', current: '2.3.1', available: null, trying: null, note: null } });
    assert.match(renderToStaticMarkup(<SubPage sub={idle} now={0} reading={false} actions={actions} />), /aria-expanded="false"/);
    // (a version with something to do says it in its own block, inside, and opens the details while it is tried)
    const trying = renderToStaticMarkup(<SubPage sub={sub('Codex', [], { version: { kind: 'tested', current: '0.62', available: '0.63', trying: '0.63', note: null } })} now={0} reading={false} actions={actions} />);
    assert.match(trying, /aria-expanded="true">.*<dt>Models<\/dt><dd>Not read yet\.<\/dd>.*Trying 0\.63…/);
    assert.doesNotMatch(trying, /<dt>Version<\/dt>/);
  });

  test('a bar is plain until it fills: amber from 75%, red from 90%; one whose time to start again has passed is plain', () => {
    const row = (usedPercent: number, resetsAt: number | null = null) => ({ usedPercent, resetsAt, status: null });
    assert.deepEqual([10, 74, 75, 89, 90, 100].map((used) => limitTone(row(used), 0)), [undefined, undefined, 'needs', 'needs', 'bad', 'bad']);
    assert.equal(limitTone(row(95, 10), 20), undefined);
    // (the tool's chip says Nearly used up from the same 75%, in its fullest bar's colour)
    assert.equal(subStatus(sub('Codex', [{ label: 'Weekly', usedPercent: 76 }]), 0), 'needs');
    assert.match(renderToStaticMarkup(<SubPage sub={sub('Codex', [{ label: 'Weekly', usedPercent: 92 }])} now={0} reading={false} actions={actions} />), /<span class="k-chip k-chip-bad k-chip-lg">Nearly used up<\/span>/);
  });
});

suite("Relay's buttons", () => {
  test('one button with its variants and sizes; icon-only buttons always say what they do', () => {
    assert.equal(renderToStaticMarkup(<Button>Edit</Button>), '<button type="button" class="k-btn">Edit</button>');
    assert.equal(
      renderToStaticMarkup(
        <Button variant="primary" size="lg" icon="play">
          Build
        </Button>,
      ),
      '<button type="button" class="k-btn k-btn-primary k-btn-lg"><span class="codicon codicon-play" aria-hidden="true"></span>Build</button>',
    );
    assert.equal(
      renderToStaticMarkup(
        <Button variant="link" className="job-line">
          Open
        </Button>,
      ),
      '<button type="button" class="k-btn k-btn-quiet job-line">Open</button>',
      'a link has no size',
    );
    assert.match(
      renderToStaticMarkup(
        <Button variant="danger" disabled>
          Delete
        </Button>,
      ),
      /class="k-btn k-btn-danger" disabled=""/,
    );
    assert.equal(renderToStaticMarkup(<IconButton icon="close" label="Close this panel" tone="danger" />), '<button type="button" class="k-btn k-btn-quiet k-btn-icon k-btn-icon-danger" aria-label="Close this panel" title="Close this panel"><span class="codicon codicon-close" aria-hidden="true"></span></button>');
  });
});

suite('Command bar: grouping, accessibility, and keyboard hints', () => {
  test('groups commands cleanly in Go to -> Slices -> Chats -> Actions order without duplicate headers or inline styles', () => {
    const noop = () => undefined;
    const commands: Command[] = [
      { label: 'New chat', hint: 'Lead', icon: 'plus', run: noop },
      { label: 'Chat: Lead', hint: '10m ago', icon: 'comment', run: noop },
      { label: 'Go to Roadmap', hint: 'Go to', icon: 'map', run: noop },
      { label: 'Slice 04', hint: 'Ready', icon: 'package', run: noop },
      { label: 'Chat: Lead', hint: '2h ago', icon: 'comment', run: noop },
      { label: 'Go to Needs', hint: 'Section', icon: 'bell', run: noop },
    ];
    const html = renderToStaticMarkup(<CommandBar open commands={commands} onClose={noop} />);
    assert.match(html, /aria-activedescendant="relay-cmd-0"/);
    assert.match(html, /<ul id="relay-command-list" role="listbox" aria-label="Commands">/);
    assert.doesNotMatch(html, /style="/, 'no inline style blocks in CommandBar');
    const groups = [...html.matchAll(/class="cmd-group"[^>]*>([^<]+)</g)].map((m) => m[1]);
    assert.deepEqual(groups, ['Go to', 'Slices', 'Chats', 'Actions']);
    const options = [...html.matchAll(/<span class="cmd-name">([^<]+)</g)].map((m) => m[1]);
    assert.deepEqual(options, ['Go to Roadmap', 'Go to Needs', 'Slice 04', 'Chat: Lead', 'Chat: Lead', 'New chat']);
    assert.match(html, /<div class="cmd-foot"><span>↑↓ move<\/span><span>Enter open<\/span><span>Esc close<\/span><\/div>/);
    assert.deepEqual(matchCommands(commands, 'lead').map((c) => c.hint), ['Lead', '10m ago', '2h ago']);
    assert.match(renderToStaticMarkup(<CommandBar open commands={[]} onClose={noop} />), /Nothing matches\./);
  });
});
