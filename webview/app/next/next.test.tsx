import * as assert from 'node:assert/strict';
import { Button, IconButton } from '../Button';
import { renderToStaticMarkup } from 'react-dom/server';
import { Mark, Pip, slicePip, sliceStatus, statusOfLoop, statusOfWork } from './status';
import { SidePanel, Timeline } from './SidePanel';
import { checklistOf } from '../chat/Items';
import { PlanBoard, cardNote, columnOf, milestoneStatus } from './PlanBoard';
import { deletedSaid, filterLibrary, libraryItems, oldChats } from './Library';
import { matchCommands } from './CommandBar';
import { addedNot, commandsOf } from './Relay';
import { SubsOverview, subStatus, subsSubject } from './SubsDrawer';
import { outlineOf } from '../chat/ChatView';
import { HomeView, doneRows, needsYouRows, nextRows, Row, type InboxActions } from './Home';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import { JobGitSections, ProjectCard, byDay, gitNeedsRows, gitSubject, overlapRows } from './GitPanel';
import type { GitAction, GitActivityView, GitJob } from '../../../src/shared/contracts/git';
import { RoadmapList, markOf, receiptOf, slicePage, sliceRows, stepOf } from './Roadmap';
import type { PlanActions } from '../cockpit/Plan';
import { RunControl, runLine } from './RunControl';
import type { ProductView } from '../../../src/shared/contracts/product';

suite('The redesign: one status language', () => {
  test('every state the engine reports is one of five: needs you, working, done, problem, not started', () => {
    assert.deepEqual(
      (['starting', 'working', 'waiting', 'done', 'idle', 'failed', 'stopped', 'cut_off', 'unknown'] as const).map(statusOfWork),
      ['work', 'work', 'needs', 'done', 'idle', 'prob', 'idle', 'prob', 'needs'],
    );
    assert.deepEqual((['running', 'approved', 'changes_needed', 'failed', 'stopped', 'interrupted'] as const).map((state) => statusOfLoop({ state })), ['work', 'done', 'needs', 'prob', 'idle', 'prob']);
    assert.match(renderToStaticMarkup(<Mark of="needs" />), /^<span class="mk mk-needs" role="img" aria-label="Needs you" title="Needs you"><span class="codicon codicon-bell"/);
    assert.match(renderToStaticMarkup(<Mark of="work" title="Writer is working" />), /aria-label="Writer is working".*<span class="mk-spin"><\/span>/);
    assert.equal(renderToStaticMarkup(<Pip steps={['done', 'work', '', '']} label="Built" />), '<span class="pip" role="img" aria-label="Built"><i class="pip-done"></i><i class="pip-work"></i><i class=""></i><i class=""></i></span>');
  });

  test('a slice goes Agreed · Built · Checked · In project, and its one mark follows', () => {
    const slice = (more: Partial<Parameters<typeof slicePip>[0]> & { blockedOn?: string[] }) => ({ status: 'draft' as const, checked: false, landing: null, runId: null, blockedOn: [], ...more });
    const cases = [
      slice({}),
      slice({ blockedOn: ['Trig'] }),
      slice({ status: 'agreed' }),
      slice({ status: 'building', runId: 'r1' }),
      slice({ status: 'verified' }),
      slice({ status: 'verified', landing: { state: 'adding', files: [], text: '' } }),
      slice({ status: 'verified', landing: { state: 'clash', files: ['a.js'], text: '' } }),
      slice({ status: 'shipped' }),
      slice({ checked: true }),
    ];
    assert.deepEqual(cases.map(slicePip), [
      ['needs', '', '', ''],
      ['needs', '', '', ''],
      ['done', '', '', ''],
      ['done', 'work', '', ''],
      ['done', 'done', 'done', ''],
      ['done', 'done', 'done', 'work'],
      ['done', 'done', 'done', 'prob'],
      ['done', 'done', 'done', 'done'],
      ['done', 'done', 'done', 'done'],
    ]);
    assert.deepEqual(cases.map(sliceStatus), ['needs', 'idle', 'idle', 'work', 'idle', 'work', 'prob', 'done', 'done']);
  });

  test('the side panel: its kind, title and status, the main action first, then what it is and what happened', () => {
    const html = renderToStaticMarkup(
      <SidePanel
        subject={{ kind: 'Slice · M1', title: 'Trigonometry', status: 'prob', actions: [{ label: 'Have it fixed', run: () => undefined }, { label: 'Stop', danger: true, run: () => undefined }], body: <Timeline entries={[{ status: 'done', text: 'Built', when: '10:12' }]} />, said: { text: 'Sent to the chat.', bad: false } }}
        onClose={() => undefined}
      />,
    );
    assert.match(html, /^<section class="side-panel open" aria-label="Details" aria-hidden="false"><header class="sp-head"><span class="mk mk-prob"/);
    assert.match(html, /<div class="sp-kind">Slice · M1<\/div><h3>Trigonometry<\/h3>/);
    assert.match(html, /<div class="sp-actions"><button type="button" class="rb rb-primary rb-sm">[^<]*Have it fixed<\/button><button type="button" class="rb rb-danger rb-sm">[^<]*Stop<\/button><\/div><div class="said" role="status">Sent to the chat\.<\/div>/);
    assert.match(html, /<li><span class="mk mk-done"[^>]*>.*<\/span><span class="tln-text">Built<\/span><span class="tln-when">10:12<\/span><\/li>/);
    assert.match(html, /<button type="button" class="rb-icon rb-icon-danger rb-sm" aria-label="Close this panel"/, "its close is the red one, not VS Code's");
    assert.equal(renderToStaticMarkup(<SidePanel subject={undefined} onClose={() => undefined} />), '<section class="side-panel" aria-label="Details" aria-hidden="true"></section>');
  });
});

suite('The redesign: Home', () => {
  const calls: string[] = [];
  const act = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => calls.push(`${String(name)}:${args.map((a) => (typeof a === 'string' ? a : (a as { id?: string; specPath?: string })?.id ?? '')).join(',')}`) }) as unknown as InboxActions;
  const slice = (more: Partial<PlanSlice>): PlanSlice => ({ specPath: 'm1/a.md', specFile: 'a.md', title: 'A', hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 3, met: null }, report: null, noTests: false, landing: null, runId: null, sessionId: null, ...more });
  const milestone = (slices: PlanSlice[], more: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'M1', title: 'Full scientific', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: slices.length, done: 0, canPlan: false, next: null, ready: slices.filter((s) => s.status === 'agreed').map((s) => s.specPath), serial: false, planning: null, slices, ...more });
  const plan = (slices: PlanSlice[]): Plan => ({ title: 'Calc', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], milestones: [milestone(slices)], total: slices.length, done: 0, problems: [] });
  const dashboard = (more: Partial<Dashboard> = {}): Dashboard => ({ needsYou: [], yourTurn: [], now: [], recent: [], usage: [], ...more });

  test('Needs you holds everything that needs the user, problems first, each with its buttons', () => {
    const p = plan([slice({ specPath: 'm1/trig.md', title: 'Trigonometry', status: 'verified', landing: { state: 'clash', files: ['calculator/app.js'], text: '' } }), slice({ specPath: 'm1/ee.md', title: 'EE entry', status: 'draft' }), slice({ specPath: 'm1/mem.md', title: 'Memory' })]);
    const rows = needsYouRows(
      {
        dashboard: dashboard({ needsYou: [{ kind: 'answer', text: 'Which angle mode by default?', agent: 'Coder', sessionId: 's2', chatId: 's1', runId: null, questionId: 'q1', gateId: null, options: [{ id: 'deg', label: 'Degrees' }, { id: 'rad', label: 'Radians' }] }] }),
        plan: p,
        setup: { root: '/w', open: false, openedAt: null, hidden: false, items: [{ id: 'check', state: 'todo', title: 'Tests', detail: 'Relay does not know how to test builds.', actions: [{ id: 'useCheck', label: 'Use npm test' }] }, { id: 'agents', state: 'ok', title: 'Agents', detail: '', actions: [] }] },
        health: { now: [{ kind: 'lost_reply', severity: 'problem', what: 'A reply is marked as under way, but no agent is running for it.', count: 1, ids: ['ab12'], at: 0 }], earlier: [], checkedAt: 0, file: null },
        chats: [],
        copies: [{ worktree: { id: 'w1', runId: 'r9' } as never, files: [{ path: 'docs/features.pdf' } as never] }],
        proposals: [],
      },
      act,
    );
    assert.deepEqual(rows.map((row) => [row.status, row.title]), [
      ['prob', 'Trigonometry could not be added'],
      ['prob', 'Relay noticed: A reply is marked as under way, but no agent is running for it.'],
      ['needs', 'Coder asks'],
      ["needs", "Add a job's work to your project?"],
      ['needs', 'Agree the spec: EE entry'],
      ['needs', 'Set up: Tests'],
    ]);
    calls.length = 0;
    rows[0].actions[0].run();
    rows[2].actions[1].run();
    rows[3].actions[0].run();
    rows[4].actions[1].run();
    assert.deepEqual(calls, ['fixLanding:m1/trig.md', 'answer:,rad', 'addCopy:w1', 'agree:m1/ee.md']);
    // The user's own changes in the way: what Relay proposes, as the first button, not just what went wrong
    const inWay = needsYouRows({ dashboard: dashboard(), plan: plan([slice({ specPath: 'm1/core.md', title: 'Core', status: 'verified', landing: { state: 'in_the_way', files: ['server/db.ts', 'server/media.ts'], text: '' } })]), setup: null, health: null, chats: [], copies: [], proposals: [] } as never, act);
    assert.deepEqual([inWay[0].title, inWay[0].meta, inWay[0].actions.map((action) => action.label)], [
      'Core could not be added',
      "Your uncommitted changes to server/db.ts, server/media.ts overlap the job's. Relay can keep yours aside, add the job's work, then have its chat put yours back on top, combined. Nothing of yours is committed or lost.",
      ['Add it and combine my changes', 'Try again'],
    ]);
    // Stopped for a reason no agent can fix: only trying again is offered
    const other = needsYouRows({ dashboard: dashboard(), plan: plan([slice({ specPath: 'm1/core.md', title: 'Core', status: 'verified', landing: { state: 'blocked', files: [], text: 'Your project has a different branch checked out.' } })]), setup: null, health: null, chats: [], copies: [], proposals: [] } as never, act);
    assert.deepEqual(other[0].actions.map((action) => action.label), ['Try again']);
    const html = renderToStaticMarkup(<Row row={rows[2]} />);
    assert.match(html, /^<div class="in-row in-needs"><span class="mk mk-needs".*<span class="in-title">Coder asks<\/span><span class="in-meta"> Which angle mode by default\?<\/span><\/button><span class="in-actions"><button type="button" class="rb rb-primary rb-sm">Degrees<\/button><button type="button" class="rb rb-secondary rb-sm">Radians<\/button><\/span><\/div>$/);
  });

  test('Up next has what can be built (specs to agree are in Needs you); Done has what was finished; a quiet Home says so', () => {
    const p = plan([slice({ specPath: 'm1/mem.md', title: 'Memory' }), slice({ specPath: 'm1/ee.md', title: 'EE entry', status: 'draft' })]);
    const next = nextRows(p, act);
    assert.deepEqual(next.map((row) => [row.title, row.pip, row.actions.map((a) => a.label)]), [['Memory', ['done', '', '', ''], ['Build']]]);
    const done = doneRows({ ...p, recent: [{ specPath: 'm1/x.md', title: 'Percentages', at: 0, sessionId: 's9', reportPath: '.relay/reports/r.md' }] }, dashboard(), 120_000, act);
    assert.deepEqual(done.map((row) => [row.status, row.title, row.meta, row.actions.map((a) => a.label)]), [['done', 'Percentages', 'Built and checked · 2 min ago', ['Report']]]);
    const quiet = renderToStaticMarkup(<HomeView needs={[]} working={[]} next={[]} done={[]} onNewChat={() => undefined} />);
    assert.match(quiet, /<p class="lane-empty">Nothing needs you\.<\/p>.*<p class="lane-empty">No agent is working\.<\/p>.*All quiet\..*New chat/);
  });
});

suite('The redesign: the chat', () => {
  test('"Requested → Done" becomes a checklist: done, a problem when it failed or was blocked, what is left open needs you; any other summary is left as written', () => {
    const summary = '**Requested → Done**\n- **Build the PDF** → done: docs/calculator-features.pdf\n- **Check the knowledge** → Failed (blocked): its folder was gone\n- **Left open**: re-run the check\n\nCannot verify it.';
    assert.deepEqual(checklistOf(summary).map((row) => row.status), ['done', 'prob', 'needs']);
    assert.deepEqual(checklistOf('Just a reply with\n- a list'), []);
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

suite('The redesign: the Plan board', () => {
  const slice = (more: Partial<PlanSlice>): PlanSlice => ({ specPath: 'm1/a.md', specFile: 'a.md', title: 'A', hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 3, met: null }, report: null, noTests: false, landing: null, runId: null, sessionId: null, ...more });
  const noop = () => undefined;
  const actions = { build: noop, review: noop, agree: noop, tick: noop, open: noop, openChat: noop, planMilestone: noop, planRoadmap: noop, cancel: noop, map: noop, buildReady: noop };

  test('a slice is in one of four columns, with a note on where it stands or what it waits for', () => {
    const cases = [slice({ status: 'draft' }), slice({ blockedOn: ['Trig'] }), slice({ status: 'building', runId: 'r' }), slice({ status: 'verified', landing: { state: 'clash', files: ['a'], text: '' } }), slice({ status: 'shipped' }), slice({ checked: true, status: 'draft' })];
    assert.deepEqual(cases.map(columnOf), ['Up next', 'Up next', 'Building', 'Checking', 'In project', 'In project']);
    assert.deepEqual(cases.map(cardNote), ['Spec to agree', 'Waits for Trig', 'Being built', 'Clashes with newer work', 'In the project', 'Spec to agree']);
  });

  test('the board: the whole roadmap as dots, then the milestone being worked on open with its four columns; the others folded', () => {
    const ms = (id: string, tone: 'working' | 'idle', slices: PlanSlice[]) => ({ id, title: id === 'M1' ? 'Full scientific' : 'Graphs', status: tone === 'working' ? 'In progress' : 'Later', tone, hint: '', summary: [], roadmapPath: 'r.md', total: slices.length, done: 0, canPlan: false, next: null, ready: [], serial: false, planning: null, slices });
    const plan: Plan = { title: 'Calculator', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: 3, done: 1, milestones: [ms('M1', 'working', [slice({ specPath: 'm1/a.md', title: 'Trig', status: 'building', runId: 'r' }), slice({ specPath: 'm1/b.md', title: 'Memory', status: 'shipped' })]), ms('M2', 'idle', [slice({ specPath: 'm2/a.md', title: 'Window', blockedOn: ['Engine'] })])] };
    const html = renderToStaticMarkup(<PlanBoard plan={plan} actions={actions} onSlice={noop} />);
    assert.match(html, /<b>Calculator<\/b><span class="sp-note">1 of 3 slices done<\/span>.*Show map/);
    assert.match(html, /<button type="button" class="pb-dot dot-work" title="Trig: Being built"/);
    assert.match(html, /aria-expanded="true">.*M1 · Full scientific.*<div class="pb-columns"><div class="pb-col"><h4>Up next <span class="lane-n"><\/span><\/h4><\/div><div class="pb-col"><h4>Building <span class="lane-n">1<\/span><\/h4><button type="button" class="pb-card">/);
    assert.match(html, /aria-expanded="false">.*M2 · Graphs/);
    assert.equal((html.match(/pb-columns/g) ?? []).length, 1);
    assert.match(renderToStaticMarkup(<PlanBoard plan={{ ...plan, hasRoadmap: false, milestones: [] }} actions={actions} onSlice={noop} />), /no roadmap yet.*Plan a roadmap with Lead/);
    // A roadmap with nothing planned yet says so once, not once per milestone
    const unplanned = renderToStaticMarkup(<PlanBoard plan={{ ...plan, total: 0, done: 0, milestones: [{ ...ms('foundation-and-scrapbook', 'idle', []), canPlan: true }, { ...ms('character-voices', 'idle', []), canPlan: true }] }} actions={actions} onSlice={noop} />);
    assert.match(unplanned, /<b>Calculator<\/b><span class="sp-note">2 milestones, none planned yet<\/span>/);
    assert.equal(/pb-dots|not planned yet/.test(unplanned), false);
  });
});

suite('The roadmap: one slice, one status line', () => {
  const noop = () => undefined;
  const did: string[] = [];
  const planActions = { build: (specPath: string) => did.push(`build:${specPath}`), review: noop, agree: (specPath: string) => did.push(`agree:${specPath}`), tick: noop, open: (target: string) => did.push(`open:${target}`), openChat: noop, planMilestone: (id: string) => did.push(`plan:${id}`), planRoadmap: noop, cancel: noop } as unknown as PlanActions;
  const more = { retry: (specPath: string) => did.push(`retry:${specPath}`), retryMilestone: (id: string) => did.push(`retryMilestone:${id}`), commitFirst: () => did.push('commitFirst') };
  const record = (state: 'building' | 'checking' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({ id: 'x', project: '/w', specPath: 'x', state, reason: null, runId: 'r', mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: 1, updatedAt: 1, detail: '', tries: null, retry: null, ...extra });
  const slice = (n: string, title: string, line: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${n}.md`, specFile: `${n}.md`, title, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 6, met: null }, report: null, noTests: false, landing: null, runId: null, sessionId: null, line, record: null, ...extra });
  const slices = [
    slice('01', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', { record: record('done', { mergeCommit: '3f2a91c', mergedInto: 'milestone/v1', mergedAt: new Date(2026, 10, 20, 16, 4).getTime() }) as never }),
    slice('02', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', { record: record('merging') as never }),
    slice('03', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', { record: record('failed', { reason: 'the tests still fail after 3 tries (npm test)', retry: 'build' }) as never }),
    slice('04', 'Prompts', 'Planned'),
    slice('05', 'Arcs', 'Planned · its spec is to be agreed', { status: 'draft' }),
    slice('06', 'Voices', 'Planned · waits for Prompts', { blockedOn: ['Prompts'] }),
  ];
  const milestone = (extra: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'v1', title: 'Foundation', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: 6, done: 1, canPlan: false, next: null, ready: ['.relay/milestones/v1/04.md'], serial: false, planning: null, slices, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null }, ...extra });
  const plan = (m: PlanMilestone): Plan => ({ title: 'WAN Editor roadmap', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: 6, done: 1, milestones: [m] });

  test('each slice is one row: its mark, its one status line, and at most one button', () => {
    const html = renderToStaticMarkup(<RoadmapList plan={plan(milestone())} actions={planActions} more={more} onSlice={noop} />);
    assert.match(html, /<b>Foundation<\/b><code>milestone\/v1<\/code>/);
    assert.match(html, /1 of 6 done/);
    const rows = [...html.matchAll(/<div class="rm-slice rm-(\w+)">.*?<span class="rm-slice-title">(.*?)<\/span><span class="rm-slice-line">(.*?)<\/span><\/button>(?:<button[^>]*>(.*?)<\/button>)?<\/div>/g)].map((row) => [row[1], row[2], row[3], row[4]?.replace(/<[^>]+>/g, '') ?? null]);
    assert.deepEqual(rows, [
      ['done', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', null],
      ['merging', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', null],
      ['failed', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', 'Retry'],
      ['planned', 'Prompts', 'Planned', 'Build'],
      ['planned', 'Arcs', 'Planned · its spec is to be agreed', 'Read and agree'],
      ['planned', 'Voices', 'Planned · waits for Prompts', null],
    ]);
    assert.match(html, /When all 6 are done and the tests pass, this milestone is merged into <code>main<\/code> by itself\./);
    assert.deepEqual([stepOf(slices[0]), markOf(slices[2]), markOf(slices[4]), markOf(slices[5])], ['done', 'prob', 'needs', 'idle']);
    // A slice ticked off before slices had records is done
    assert.equal(stepOf(slice('00', 'Old', 'Done', { checked: true })), 'done');
  });

  test('a finished milestone that cannot be merged says why, with the one step: commit first, or retry', () => {
    const waiting = milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'commit first: your uncommitted changes to notes.txt are in the way', mergeCommit: null, mergedAt: null } });
    const html = renderToStaticMarkup(<RoadmapList plan={plan(waiting)} actions={planActions} more={more} onSlice={noop} />);
    assert.match(html, /Every slice is done, but it is not merged into <code>main<\/code> yet\. Commit first: your uncommitted changes to notes\.txt are in the way\./);
    assert.match(html, /Commit and carry on/);
    const clash = renderToStaticMarkup(<RoadmapList plan={plan(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'it clashes with main in a.txt', mergeCommit: null, mergedAt: null } }))} actions={planActions} more={more} onSlice={noop} />);
    assert.match(clash, /It clashes with main in a\.txt\..*>Retry</);
    assert.match(renderToStaticMarkup(<RoadmapList plan={plan(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } }))} actions={planActions} more={more} onSlice={noop} />), /Merged into <code>main<\/code> as <code>abc1234<\/code>\./);
    // Home: the same, as rows
    did.length = 0;
    const rows = sliceRows(plan(waiting), { ...more, openSlice: noop }, new Date(2026, 10, 20, 18, 0).getTime());
    assert.deepEqual(rows.needs.map((row) => [row.status, row.title, row.actions.map((a) => a.label)]), [
      ['needs', 'Foundation is ready to merge: commit first', ['Commit and carry on']],
      ['prob', 'Scrapbook grid', ['Retry']],
    ]);
    assert.deepEqual(rows.working.map((row) => [row.title, row.meta]), [['Job queue', 'Merging · settling a clash in index.ts, then the tests again']]);
    assert.deepEqual(rows.done.map((row) => [row.title, row.meta]), [['Core backend', 'Done · merged into milestone/v1 as 3f2a91c']]);
    rows.needs.forEach((row) => row.actions[0].run());
    assert.deepEqual(did, ['commitFirst', 'retry:.relay/milestones/v1/03.md']);
  });

  test('the slice page: where it is on the one path, what happens next, and the one thing to do', () => {
    const page = (s: PlanSlice) => slicePage(s, milestone(), { build: planActions.build, agree: planActions.agree, open: planActions.open, openChat: noop, retry: more.retry } as never);
    const failed = page(slices[2]);
    assert.deepEqual([failed.kind, failed.title, failed.status, failed.actions.map((a) => a.label)], ['Slice · Foundation', 'Scrapbook grid', 'prob', ['Retry', 'Receipt', 'Read the spec']]);
    const html = renderToStaticMarkup(<>{failed.body}</>);
    assert.match(html, /<h5>It failed<\/h5><p>The tests still fail after 3 tries \(npm test\)\.<\/p><p class="sp-note">Retry builds it again\.<\/p>/);
    assert.match(html, /class="here"><span class="mk mk-prob"[^>]*>.*?<\/span><span>Building<\/span>/);
    const merging = renderToStaticMarkup(<>{page(slices[1]).body}</>);
    assert.match(merging, /<h5>Now<\/h5><p>Merging · settling a clash in index\.ts, then the tests again\.<\/p><p class="sp-note">Next, by itself: done, once it is merged\.<\/p>/);
    assert.match(merging, /Being merged into <code>milestone\/v1<\/code>/);
    const done = page(slices[0]);
    assert.deepEqual(done.actions.map((a) => a.label), ['Receipt', 'Read the spec']);
    assert.match(renderToStaticMarkup(<>{done.body}</>), /Merged into <code>milestone\/v1<\/code> as <code>3f2a91c<\/code>\./);
    assert.equal(receiptOf(slices[0]), '.relay/reports/slice-01.md');
    assert.deepEqual(page(slices[3]).actions.map((a) => a.label), ['Build', 'Read the spec']);
    assert.deepEqual(page(slices[4]).actions.map((a) => a.label), ['Agree', 'Read the spec']);
  });
});

suite('Home: Run the product', () => {
  const noop = () => undefined;
  const did: string[] = [];
  const actions = { start: (target: string) => did.push(`start:${target}`), stop: () => did.push('stop'), open: noop, log: noop, setup: () => did.push('setup') };
  const recipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://localhost:5173' };
  const targets = [{ key: 'main', title: 'main (what is merged)' }, { key: 'v1', title: 'Foundation (in progress)' }];
  const run = (state: 'starting' | 'running' | 'stopped' | 'failed', extra: Partial<NonNullable<ProductView['run']>> = {}) => ({ target: 'v1', state, url: recipe.url, reason: null, copied: true, startedAt: 1, ...extra });

  test('until the project has a run recipe, the one step is to have Lead work it out', () => {
    const html = renderToStaticMarkup(<RunControl view={{ recipe: null, problem: null, targets: [], run: null }} actions={actions} />);
    assert.match(html, /Relay does not know how to start this project yet\..*Have Lead work it out/);
    assert.equal(/<select/.test(html), false);
    assert.equal(renderToStaticMarkup(<RunControl view={undefined} actions={actions} />), '');
  });

  test('pick main or a milestone and start it; while it runs, where it runs and on what content, with Stop', () => {
    const stopped = renderToStaticMarkup(<RunControl view={{ recipe, problem: null, targets, run: null }} actions={actions} />);
    assert.match(stopped, /<option value="main" selected="">main \(what is merged\)<\/option><option value="v1">Foundation \(in progress\)<\/option>/);
    assert.match(stopped, />Start<\/button>.*Not running\./);
    const running = renderToStaticMarkup(<RunControl view={{ recipe, problem: null, targets, run: run('running') }} actions={actions} />);
    assert.match(running, /<select disabled="">.*<option value="v1" selected="">/);
    assert.match(running, />Stop<\/button>.*Running at http:\/\/localhost:5173 · on a copy of your content.*Open it.*Show the log/);
    assert.deepEqual(
      [run('running', { target: 'main', copied: false }), run('running', { copied: false }), run('starting'), run('failed', { reason: 'Error: port 5173 is already allocated' }), run('stopped')].map((state) => runLine({ recipe, problem: null, targets, run: state })),
      [
        'Running at http://localhost:5173 · on your own content',
        'Running at http://localhost:5173 · starting empty: Relay does not know where this project keeps its content',
        'Starting…',
        'It did not start: Error: port 5173 is already allocated.',
        'Not running.',
      ],
    );
    // A milestone that was running and is now merged (no longer offered): main is picked
    assert.match(renderToStaticMarkup(<RunControl view={{ recipe, problem: null, targets: [targets[0]], run: run('stopped') }} actions={actions} />), /<option value="main" selected="">/);
  });
});

suite('Library › Git: what Relay did with git', () => {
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
      { kind: 'copy', id: 'w1', at: now - 3_600_000, title: "A finished job's copy of the project", text: 'It still holds work that was never added', files: [], differs: [] },
    ],
    actions: [
      action(3, now - 60_000, 'refused', "Tried to add the job's work; git refused, so nothing was merged", { outcome: 'failed', detail: 'Your local changes would be overwritten.' }),
      action(2, now - 120_000, 'committed', "Committed the job's work in its copy", { place: 'copy', ref: 'af2a178' }),
      action(1, now - 86_400_000, 'copy_made', 'Made a copy of the project for a job', { place: 'copy' }),
    ],
  };

  test('Home asks about a stash only when it differs from your files; its buttons compare or drop it', () => {
    calls.length = 0;
    const rows = gitNeedsRows(view, act);
    assert.deepEqual(rows.map((row) => [row.status, row.title, row.actions.map((a) => a.label)]), [['needs', "An older set of your changes is in git's stash", ['Compare', 'Drop it']]]);
    assert.match(rows[0].meta ?? '', /3 of its 5 files differ from yours now\.$/);
    rows[0].actions[1].run();
    assert.deepEqual(calls, [`drop:${'a'.repeat(40)}`]);
    assert.deepEqual(gitNeedsRows({ ...view, leftovers: [] }, act), []);
  });

  test('Home warns before adding goes wrong: which of your edits combine and which overlap, with the one step to take', () => {
    const slice = (state: 'waiting' | 'in_the_way' | null): never => ({ specPath: 'm1/core.md', title: 'Core Backend', copyRunId: 'r1', runId: null, landing: state ? { state, files: [], text: '' } : null }) as never;
    const plan = (s: never): never => ({ milestones: [{ slices: [s] }] }) as never;
    const preview = { worktreeId: 'w1', runId: 'r1', jobFiles: 17, yours: [{ path: 'a.md', state: 'combines' as const }, { path: 'b.md', state: 'combines' as const }, { path: 'daemon.md', state: 'overlaps' as const }, { path: 'c.md', state: 'same' as const }] };
    const did: string[] = [];
    const acts = { combine: (specPath: string) => did.push(`combine:${specPath}`), show: (worktreeId: string, file: string) => did.push(`show:${worktreeId}:${file}`), openSlice: noop };
    const rows = overlapRows([preview], plan(slice('waiting')), acts);
    assert.deepEqual([rows[0].title, rows[0].meta, rows[0].actions.map((a) => a.label)], [
      'Your edits overlap Core Backend',
      'It also changes 3 files you have edited and not committed. 2 combine cleanly: Relay puts yours back on top when it adds it. In daemon.md you both changed the same lines.',
      ['Add and combine my changes', 'Show the overlap'],
    ]);
    rows[0].actions.forEach((a) => a.run());
    assert.deepEqual(did, ['combine:m1/core.md', 'show:w1:daemon.md']);
    // Still being built: a heads-up, with only the overlap to look at
    const building = overlapRows([preview], plan(slice(null)), acts);
    assert.match(building[0].meta ?? '', /still being built/);
    assert.deepEqual(building[0].actions.map((a) => a.label), ['Show the overlap']);
    // Its card already says it could not be added; and nothing overlapping is nothing to say
    assert.deepEqual(overlapRows([preview], plan(slice('in_the_way')), acts), []);
    assert.deepEqual(overlapRows([{ ...preview, yours: preview.yours.filter((f) => f.state !== 'overlaps') }], plan(slice('waiting')), acts), []);
  });

  test('a job\'s git sections, and Home\'s "Your project" card', () => {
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
    assert.match(html, /<code>relay\/build-78cfcb<\/code>/);
    assert.match(html, /no new commits since/);
    assert.match(html, /Its work · 1 commit · 1 file/);
    assert.match(html, /\+51 −7/);
    assert.match(html, /backend\/node_modules<\/code> · a link Relay made, left out/);
    assert.match(html, /npm test<\/code> passed at .* on exactly these files/);
    assert.match(html, /1 file you edited <span class="sp-note">combine cleanly; yours go back on top/);
    assert.match(html, /daemon\.md<\/code> <span class="sp-note">you both changed the same lines/);
    const card = renderToStaticMarkup(<ProjectCard view={{ ...view, changed: 48, copies: 3 }} jobsToAdd={2} open={noop} />);
    assert.match(card, /<code>main<\/code>.*<b>48<\/b><span>files you changed<\/span>.*<b>2<\/b><span>jobs to add<\/span>.*<b>3<\/b><span>job copies<\/span>/);
    assert.match(card, /git refused, so nothing was merged/);
    assert.equal(renderToStaticMarkup(<ProjectCard view={{ ...view, repoRoot: null }} jobsToAdd={0} open={noop} />), '');
  });

  test('the panel: what was left behind, then every action by day, each tagged with where it happened', () => {
    assert.deepEqual(byDay(view.actions, now).map((group) => [group.day, group.actions.length]), [['Today', 2], ['Yesterday', 1]]);
    const subject = gitSubject(view, act, now);
    assert.deepEqual([subject.kind, subject.title, subject.status], ['Git · main', 'Git activity', 'needs']);
    const html = renderToStaticMarkup(<>{subject.body}</>);
    assert.match(html, /Left behind · 2/);
    assert.match(html, /Remove copy and branch/);
    assert.match(html, /git refused, so nothing was merged<span class="git-tag git-checkout">your checkout<\/span><span class="git-detail">Your local changes would be overwritten\.<\/span>/);
    assert.match(html, /Committed the job&#x27;s work in its copy<code class="git-ref">af2a178<\/code><span class="git-tag git-copy">job copy<\/span>/);
    assert.match(html, /Relay never commits your own work, and never pushes\./);
    assert.match(renderToStaticMarkup(<>{gitSubject({ repoRoot: null, branch: null, leftovers: [], actions: [] }, act, now).body}</>), /not in git/);
  });
});

suite('The redesign: Library and the command bar', () => {
  test('the Library lists agents, knowledge, AI tools and past chats in one list, each with its status; search and kind narrow it', () => {
    const items = libraryItems({
      agents: [{ name: 'Lead', description: 'Plans the work', runsOn: 'Antigravity', model: 'Gemini 4 Carbon', access: 'auto' } as never, { name: 'Reviewer', description: null, runsOn: 'Antigravity', model: null, access: 'read' } as never],
      topics: [{ name: 'maths', title: 'Basic Mathematics', toCheck: [{ kind: 'changed-ref', text: 'calculator/app.js changed.', file: null }], upkeep: { state: 'none' }, owners: [], verified: null } as never],
      subs: [{ name: 'Claude Code', working: 0, limits: [{ label: 'Current week', usedPercent: 92, resetsAt: null }] } as never],
      chats: [{ id: 's1', agentName: 'Lead', parentSessionId: null, doneAt: 5, state: 'stopped', updatedAt: 0, runner: { title: 'Make a features PDF' } } as never, { id: 's2', parentSessionId: 's1' } as never],
      now: 120_000,
    });
    assert.deepEqual(items.map((item) => [item.kind, item.status, item.title]), [
      ['Agent', 'idle', 'Lead'],
      ['Agent', 'idle', 'Reviewer'],
      ['Knowledge', 'needs', 'Basic Mathematics'],
      ['AI tool', 'needs', 'Claude Code'],
      ['Past chat', 'done', 'Make a features PDF'],
    ]);
    assert.equal(items[1].meta, 'Antigravity · read only');
    assert.equal(items[3].meta, '92% of current week used');
    assert.deepEqual(filterLibrary(items, 'gemini', 'All').map((item) => item.title), ['Lead']);
    assert.deepEqual(filterLibrary(items, '', 'Knowledge').map((item) => item.title), ['Basic Mathematics']);
    assert.deepEqual(filterLibrary(items, 'pdf lead', 'All').map((item) => item.title), ['Make a features PDF']);
  });

  test('the command bar offers what can be done now, then where to go; typing narrows it', () => {
    const noop = () => undefined;
    const act = new Proxy({}, { get: () => noop }) as never;
    const slice = (specPath: string, title: string, status: 'agreed' | 'draft') => ({ specPath, specFile: 'x.md', title, hasSpec: true, step: 1, needs: [], unlocks: [], status, checked: false, blockedOn: [], acceptance: { total: 1, met: null }, report: null, noTests: false, landing: null, runId: null, sessionId: null });
    const plan = { title: 'Calc', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: null, news: [], recent: [], problems: [], total: 2, done: 0, milestones: [{ id: 'M1', title: 'Full scientific', status: '', tone: 'working', hint: '', summary: [], roadmapPath: 'r', total: 2, done: 0, canPlan: false, next: null, ready: ['m/mem.md'], serial: false, planning: null, slices: [slice('m/mem.md', 'Memory keys', 'agreed'), slice('m/ee.md', 'EE entry', 'draft')] }] } as never;
    const commands = commandsOf({ plan, works: [{ sessionId: 's1', title: 'Features PDF', stage: 'working' } as never], act, go: noop, bridge: { host: noop } as never, subs: noop });
    assert.deepEqual(commands.slice(0, 4).map((command) => command.label), ['New chat', 'Build: Memory keys', 'Agree the spec: EE entry', 'Open chat: Features PDF']);
    assert.deepEqual(matchCommands(commands, 'build mem').map((command) => command.label), ['Build: Memory keys']);
    assert.deepEqual(matchCommands(commands, 'classic').map((command) => command.label), [], 'the classic view is gone');
    assert.deepEqual(matchCommands(commands, 'subscriptions').map((command) => command.label), ['Subscriptions: usage in detail']);
  });
});

suite('The redesign: adding a job\'s work', () => {
  test('a refusal names the files concerned and says what to do', () => {
    assert.equal(
      addedNot({ state: 'blocked', files: ['docs/calculator-features.pdf'], text: "Your project folder already has this file, not in git, and the job's work would replace it. Move or delete your copy (or commit it), then try again." }),
      "It was not added because of docs/calculator-features.pdf. Your project folder already has this file, not in git, and the job's work would replace it. Move or delete your copy (or commit it), then try again.",
    );
    assert.equal(addedNot({ state: 'clash', files: ['calculator/app.js'] }), 'It was not added: it clashes with newer work in calculator/app.js.');
    assert.equal(addedNot({ state: 'blocked', files: [], text: 'Your project has a merge of its own under way.' }), 'It was not added. Your project has a merge of its own under way.');
  });
});

suite('The redesign: the subscriptions drawer', () => {
  const sub = (name: string, limits: { label: string; usedPercent: number; status?: string }[], more: Record<string, unknown> = {}) =>
    ({ name, kind: 'claude', command: name.toLowerCase(), account: { label: null, email: null, plan: 'Max' }, working: 0, limits: limits.map((row) => ({ runnerKind: 'claude', resetsAt: null, status: null, updatedAt: 1_000, ...row })), usageSupported: true, models: [], modelsState: 'unknown', version: { kind: 'own', current: null, available: null, trying: null, note: null }, agents: ['Lead'], ...more }) as never;
  const actions = new Proxy({}, { get: () => () => undefined }) as never;
  const noop = () => undefined;

  test('the footer gives each AI tool at a glance and opens it; it lists every AI tool, closest to its limit first, each with all its limits, who is signed in and who runs on it', () => {
    const empty = renderToStaticMarkup(<SubsOverview subs={[]} open={false} onOpen={noop} />);
    assert.match(empty, /aria-label="Subscriptions: usage in detail"/);
    assert.match(empty, /No AI tools yet/, 'with none, it still says what it opens');
    const subject = subsSubject({ subs: [sub('Codex', [{ label: 'Weekly', usedPercent: 20 }]), sub('Claude Code', [{ label: 'Five-hour', usedPercent: 40 }, { label: 'Weekly', usedPercent: 88 }], { working: 2 })], now: 61_000, reading: false, actions, add: noop, readAll: noop });
    assert.equal(subject.kind, 'Subscriptions');
    assert.equal(subject.title, '2 AI tools · 2 agents at work');
    assert.equal(subject.status, 'needs', 'one is near its limit');
    assert.deepEqual(subject.actions.map((action) => action.label), ['Read usage again', 'Add an AI tool']);
    const html = renderToStaticMarkup(<SidePanel subject={subject} onClose={noop} />);
    assert.ok(html.indexOf('aria-label="Claude Code"') < html.indexOf('aria-label="Codex"'), 'the closest to its limit first');
    assert.equal((html.match(/<details class="sd-sub"/g) ?? []).length, 2, 'each folded until opened');
    assert.doesNotMatch(html, /<details class="sd-sub"[^>]* open/);
    assert.match(html, /<b>Claude Code<\/b>.*?<b>88%<\/b><\/span><\/summary>/, 'folded, it shows its fullest limit');
    assert.ok(html.indexOf('Weekly') < html.indexOf('Five-hour'), 'its fullest limit first');
    assert.match(html, /Max plan/);
    assert.match(html, /2 working/);
    assert.match(html, /Read 1 min ago/);
    assert.match(html, /<span class="tag">Lead<\/span>/);
    assert.match(html, /Version, models and sign-in/);
    const footer = renderToStaticMarkup(<SubsOverview subs={[sub('Claude Code', [{ label: 'Weekly', usedPercent: 88 }]), sub('Codex', [], { kind: 'codex' }), sub('Spare', [{ label: 'Weekly', usedPercent: 100, status: 'rejected' }], { kind: 'generic' })]} open onOpen={noop} />);
    assert.match(footer, /aria-expanded="true"/);
    assert.match(footer, /<span class="rn-sub hot"[^>]*><span class="mk mk-needs"[^]*?Claude<span class="rn-bar"><i style="width:88%"><\/i><\/span>88%<\/span>/, 'near its limit: amber, with its short name');
    assert.match(footer, /Codex<span class="sp-note">not read<\/span>/);
    assert.match(footer, /<span class="rn-sub used"/, 'used up: red');
  });

  test('a limit used up is a problem, and said; no AI tools says what one is', () => {
    const used = sub('Claude Code', [{ label: 'Weekly', usedPercent: 100, status: 'rejected' }]);
    assert.equal(subStatus(used), 'prob');
    const html = renderToStaticMarkup(<SidePanel subject={subsSubject({ subs: [used], now: 0, reading: false, actions, add: noop, readAll: noop })} onClose={noop} />);
    assert.match(html, /Weekly used up\./);
    const none = subsSubject({ subs: [], now: 0, reading: false, actions, add: noop, readAll: noop });
    assert.equal(none.title, 'No AI tools yet');
    assert.match(renderToStaticMarkup(<>{none.body}</>), /A subscription is an AI tool/);
  });
});

suite("The redesign: a milestone's mark", () => {
  test('it moves only while something in it is under way; in progress with nothing building is still', () => {
    const slice = (more: Record<string, unknown>) => ({ status: 'agreed', checked: false, landing: null, runId: null, blockedOn: [], ...more }) as never;
    const done = slice({ checked: true, status: 'shipped' });
    const milestone = (tone: string, slices: never[], planning: string | null = null) => ({ tone, slices, planning }) as never;
    assert.equal(milestoneStatus(milestone('working', [done, done, slice({})])), 'idle', '6 of 9 done, nothing building: not spinning');
    assert.equal(milestoneStatus(milestone('working', [done, slice({ status: 'building', runId: 'r1' })])), 'work');
    assert.equal(milestoneStatus(milestone('working', [done, slice({ status: 'verified', landing: { state: 'adding' } })])), 'work', 'being added counts');
    assert.equal(milestoneStatus(milestone('working', [done, slice({ status: 'verified', landing: { state: 'clash' } })])), 'prob');
    assert.equal(milestoneStatus(milestone('working', [], 's1')), 'work', 'its slices being written');
    assert.equal(milestoneStatus(milestone('done', [done])), 'done');
    assert.equal(milestoneStatus(milestone('waiting', [])), 'needs', 'needs planning');
  });
});

suite('The redesign: deleting old chats', () => {
  test('Older than a week picks chats not changed for a week with no agent at work; what deleting did is said', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 30 * day;
    const items = [
      { key: 'chat:old', kind: 'Past chat', status: 'done', title: 'Old', meta: '', at: now - 8 * day },
      { key: 'chat:busy', kind: 'Past chat', status: 'work', title: 'Busy', meta: '', at: now - 9 * day },
      { key: 'chat:new', kind: 'Past chat', status: 'idle', title: 'New', meta: '', at: now - day },
      { key: 'agent:Lead', kind: 'Agent', status: 'idle', title: 'Lead', meta: '' },
    ] as never;
    assert.deepEqual(oldChats(items, now), ['chat:old']);
    assert.deepEqual(deletedSaid({ deleted: 3, kept: [], problem: null }), { text: 'Deleted 3 chats.', bad: false });
    assert.deepEqual(deletedSaid({ deleted: 1, kept: ['PDF: Writer is still working in this chat. Stop it first.'], problem: null }), { text: 'Deleted 1 chat. Not deleted: PDF: Writer is still working in this chat. Stop it first.', bad: true });
    assert.equal(deletedSaid({ deleted: 0, kept: [], problem: null }), undefined, 'cancelled: nothing to say');
  });
});

suite("Relay's buttons", () => {
  test('one button with its variants and sizes; icon-only buttons always say what they do', () => {
    assert.equal(renderToStaticMarkup(<Button>Edit</Button>), '<button type="button" class="rb rb-secondary rb-sm">Edit</button>');
    assert.equal(
      renderToStaticMarkup(
        <Button variant="primary" size="md" icon="play">
          Build
        </Button>,
      ),
      '<button type="button" class="rb rb-primary rb-md"><span class="codicon codicon-play" aria-hidden="true"></span>Build</button>',
    );
    assert.equal(
      renderToStaticMarkup(
        <Button variant="link" className="job-line">
          Open
        </Button>,
      ),
      '<button type="button" class="rb rb-link job-line">Open</button>',
      'a link has no size',
    );
    assert.match(
      renderToStaticMarkup(
        <Button variant="danger" disabled>
          Delete
        </Button>,
      ),
      /class="rb rb-danger rb-sm" disabled=""/,
    );
    assert.equal(renderToStaticMarkup(<IconButton icon="close" label="Close this panel" tone="danger" />), '<button type="button" class="rb-icon rb-icon-danger rb-sm" aria-label="Close this panel" title="Close this panel"><span class="codicon codicon-close" aria-hidden="true"></span></button>');
  });
});
