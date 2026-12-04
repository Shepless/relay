import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { ChatView } from '../chat/ChatView';
import { KEPT } from '../chat/Deck';
import { ClockProvider } from '../ui';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import { Board } from './Board';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { ActivityEntry, SliceEvent, SliceNow, SliceStep } from '../../../src/shared/contracts/slices';
import { agentsAsking, asksOf, chatsAsking, chatsAtWork, milestoneStanding, needKindOf, needKinds, needsOf } from '../../../src/shared/needs';
import { feedOf, limitRow, startsAgain } from './acts';
import { matchCommands } from '../next/CommandBar';
import { chatNeeds } from '../next/Needs';
import { GitGraphView, layoutGraph, ownersOf, plainSubject } from '../next/GitGraph';
import type { GitCommit } from '../../../src/shared/contracts/git';
import { RoadmapList, sliceAction } from '../next/Roadmap';
import { MilestoneBox, mapLayout, openedOn, readingAt } from './Roadmap';
import { crosses, mapRoutes, pathOf } from './mapRoutes';
import { AllHome } from './AllHome';
import { AddProjectModal } from './AddProjectModal';
import { CommandBar } from '../next/CommandBar';
import { ActionCards, DoneRows, WorkingRows, homeActions, questionOf, sentKeyOf, withCode } from './Home';
import { QuestionDrawer } from './Questions';
import { DONE_SHOWN, ProjectPage, runSaid } from './Project';
import { ProjectSwitch, switchKey } from './ProjectSwitch';
import { RemoveChoices } from './Remove';
import { initialsOf } from '../projects';
import { AgentList, AgentSide, EarlierChats, FileHistory, FileModal, MilestonePage, ReadyRow, SettingsSection, TestsTab, TopicList, topicStanding } from './Sections';
import { movedFrom } from '../next/GitPanel';
import { BarActions, Changes, Disclosure, FileRow, FilterChip, KeyValue, MemoryRing, SegControl, SlideOver, splitActions } from '../kit';
import { Markdown } from '../Markdown';
import { starting, withSlice } from '../actions';
import { HowPage, ProductPage, type ProductPick } from './Product';
import type { ProductService, ProductStep } from '../../../src/shared/contracts/product';
import { CANVASED, EVERY_PROJECT, GLOBAL_SECTIONS, HOME_ACROSS, LISTED, NARROW_PX, PROJECT_SECTIONS, RelayRoot, SECTIONS, SHOWS_MODELS, commandsOf, milestoneRow, routeFromOpen, toastMs } from './Shell';
import { connect } from '../bridge';
import { webviewToHostSchema } from '../../../src/shared/contracts/webviewProtocol';
import { Activity, Inline, Timeline, NeedPage, SLICE_TABS, SliceCard, WordsBox, RevertDialog, SliceItem, notesKey, type SliceActions, SliceList, SlicePage, checkStanding, tokenCount, tokenRows, tokenSplit, tokensSaid, checkStandingOf, hasEvidenceTab, knowledgeByAgent } from './Slices';
import { serviceSaid, startAllOf, cellOf, countOf, doneThisWeek, milestoneLine, milestoneNow, projectLine, actionOf, boardColumnOf, boardMove, tagOf, listedKeys, markOf, agoOf, chatRows, checksOf, deletedSaid, entriesOf, firstSlice, groupOf, inGroup, numberOf, oldChats, onTheWay, PHASES, phaseOf, reachedAt, standingOf, withQuestions, worksOn, type SliceEntry, linksOf, replyLinkSaid } from './model';

const noop = () => undefined;
const MIN = 60_000;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();
const record = (state: 'building' | 'checking' | 'reviewing' | 'awaiting' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({ id: `rec-${state}`, project: '/w', specPath: 'x', state, reason: null, runId: `run-${state}`, mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: NOW - 60 * MIN, updatedAt: NOW - 3 * MIN, detail: '', tries: null, retry: null, ...extra });
const slice = (file: string, title: string, line: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${file}`, specFile: file, title, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 4 }, report: null, landing: null, noTests: false, runId: null, sessionId: null, line, ...extra });
const slices = [
  slice('01-core.md', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', { record: record('done', { mergeCommit: '3f2a91c', mergedInto: 'milestone/v1', mergedAt: NOW - 120 * MIN, updatedAt: NOW - 120 * MIN, workChat: { sessionId: 'chat-1', agent: 'Lead' } }) as never, chatId: 'chat-1' }),
  slice('02-queue.md', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', { record: record('merging', { detail: 'settling a clash in index.ts, then the tests again', updatedAt: NOW - 1 * MIN, workChat: { sessionId: 'coder-2', agent: 'Coder' } }) as never, chatId: 'chat-2' }),
  slice('03-grid.md', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', { record: record('failed', { reason: 'the tests still fail after 3 tries (npm test)', retry: 'build', tries: { n: 3, of: 3 }, updatedAt: NOW - 12 * MIN, workChat: { sessionId: 'coder-3', agent: 'Coder' } }) as never, chatId: 'chat-3' }),
  slice('04-prompts.md', 'Prompts', 'Plan · ready to build'),
  // (a plan never agreed, as plans once were: it gates nothing, and is built from as it is written)
  slice('05-arcs.md', 'Arcs', 'Plan · ready to build', { status: 'draft' }),
  slice('06-voices.md', 'Voices', 'Plan · waits for Prompts', { blockedOn: ['Prompts'] }),
  slice('07-timeline.md', 'Timeline', 'Build · try 2 of 3, fixing what the review asked for', { record: record('building', { detail: 'try 2 of 3, fixing what the review asked for', tries: { n: 2, of: 3 }, sentBack: [{ n: 1, at: NOW - 6 * MIN, why: 'review', by: [{ agent: 'Reviewer', said: 'Rename **it** to parse.' }, { agent: 'UIDesigner', said: null }], command: null, state: 'fixing' }], updatedAt: NOW - 5 * MIN }) as never }),
  slice('08-stitcher.md', 'Stitcher', 'Plan · waits for Timeline', { status: 'draft', blockedOn: ['Timeline'] }),
];
const milestone = (extra: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'v1', title: 'Foundation', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: slices.length, done: 1, canPlan: false, ready: ['.relay/milestones/v1/04-prompts.md'], serial: false, next: null, planning: null, slices, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null }, ...extra });
const plan = (m: PlanMilestone = milestone()): Plan => ({ title: 'WAN Editor roadmap', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: slices.length, done: 1, milestones: [m] });
const entries = entriesOf(plan());
const entry = (n: string) => entries.find((candidate) => candidate.n === n) as (typeof entries)[number];
const event = (seq: number, kind: SliceEvent['kind'], state: SliceEvent['state'], text: string, minutesAgo: number): SliceEvent => ({ seq, sliceId: 's', runId: 'r', at: NOW - minutesAgo * MIN, kind, state, text });
const history = [event(1, 'state', 'building', '', 40), event(2, 'state', 'checking', '', 20), event(2.5, 'state', 'reviewing', '', 15), event(3, 'state', 'merging', '', 10), event(4, 'clash', null, 'a clash in index.ts was settled by its builder', 8), event(5, 'state', 'failed', 'the tests fail once it is combined with what was merged before it', 6), event(6, 'retry', null, 'merging it was tried again', 4), event(7, 'state', 'merging', '', 4), event(8, 'state', 'done', 'merged into milestone/v1 as 3f2a91c', 2)];
const sliceAct = { retry: noop, openChat: noop, openFile: noop, openAgent: noop, remove: noop, fix: noop, settle: noop, setAside: noop, refine: noop };
const bridge = { host: async () => ({ ok: false }), request: async () => ({ ok: false }), onChanges: () => noop, on: () => noop } as never;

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
    assert.deepEqual(SLICE_TABS.map(([, label]) => label), ['Overview', 'Steps', 'Evidence', 'Changes', 'Git', 'Knowledge']);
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

suite('Toasts', () => {
  test('a toast is read and then goes: a few seconds, more for a problem and for more words, never more than twenty', () => {
    // A toast is read and then goes: a few seconds, more for a problem and for more words, never more than twenty
    assert.deepEqual([toastMs({ text: 'Plan agreed.', bad: false }), toastMs({ text: 'Plan agreed.', bad: true }), toastMs({ text: 'x'.repeat(1000), bad: true })], [5480, 9480, 20000]);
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

suite('The bar: what a page can do', () => {
  const act = (label: string, more: Record<string, unknown> = {}) => ({ label, run: noop, ...more });
  const names = (actions: Parameters<typeof splitActions>[0]) => ((split) => [split.shown.map((action) => action.label), split.more.map((action) => action.label)])(splitActions(actions));
  test('at most two buttons have words, the main one last; what is rare or cannot be undone is under More; More is never there for one thing alone', () => {
    // The main thing is last, with one other before it; the rest, and what cannot be undone, are under More
    assert.deepEqual(names([act('Open its chat'), act('Agree the plan', { primary: true }), act('Open its plan file', { rare: true }), act('Delete', { danger: true })]), [['Open its chat', 'Agree the plan'], ['Open its plan file', 'Delete']]);
    // One rare thing and room in the bar: it is a button, and there is no More
    assert.deepEqual(names([act('Open its chat'), act('Open its plan file', { rare: true })]), [['Open its plan file', 'Open its chat'], []]);
    assert.deepEqual(names([act('Delete', { danger: true })]), [['Delete'], []]);
    // What cannot be undone is never beside another button, even alone under More; and More is never the only thing in a bar
    assert.deepEqual(names([act('Plan its slices', { primary: true }), act('Delete', { danger: true })]), [['Plan its slices'], ['Delete']]);
    assert.deepEqual(names([act('Open its plan file', { rare: true }), act('Delete', { danger: true })]), [['Open its plan file'], ['Delete']]);
    // No room: the one thing stays under More, not as a third button
    assert.deepEqual(names([act('Quick check'), act('Read and edit it', { primary: true }), act('Research it', { rare: true })]), [['Quick check', 'Read and edit it'], ['Research it']]);
    // Three plain things: two are shown, the third is under More
    assert.deepEqual(names([act('One'), act('Two'), act('Three'), false, null]), [['One', 'Two'], ['Three']]);
    assert.deepEqual(names([]), [[], []]);
  });
});

suite('Git: a changed file', () => {
  test('a moved file says where it is now and where it was; lines added and removed are always green and red', () => {
    assert.deepEqual(movedFrom('.relay/{agents/Blender.agent.md => knowledge/blender/conventions.md}'), { path: '.relay/knowledge/blender/conventions.md', from: '.relay/agents/Blender.agent.md' });
    assert.deepEqual(movedFrom('a/{old => new}/file.ts'), { path: 'a/new/file.ts', from: 'a/old/file.ts' });
    assert.deepEqual(movedFrom('old.md => new.md'), { path: 'new.md', from: 'old.md' });
    assert.deepEqual(movedFrom('src/a.ts'), { path: 'src/a.ts' });
    const row = renderToStaticMarkup(<FileRow path=".relay/knowledge/backend/backend.md" added={47} removed={0} />);
    assert.match(row, /<span class="k-file-name" title="\.relay\/knowledge\/backend\/backend\.md">backend\.md<\/span><span class="k-delta"[^>]*><span class="k-delta-add">\+47<\/span><span class="k-delta-del k-delta-none">−0<\/span><\/span><span class="k-file-dir">\.relay\/knowledge\/backend<\/span>/);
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
    assert.deepEqual([...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`), ['Overview:true', 'Steps:false', 'Evidence:false', 'Changes:false', 'Git:false', 'Knowledge:false']);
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
    assert.deepEqual(tabsOf(html), ['Overview:true', 'Steps:false', 'Changes:false', 'Git:false', 'Knowledge:false']);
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
    assert.deepEqual(tabsOf(unbuilt), ['Overview:true', 'Steps:false', 'Changes:false', 'Git:false', 'Knowledge:false']);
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

suite('The full layout: getting around', () => {
  test('the rail separates top project sections (Lead, App Preview, Roadmap, Board, Knowledge, Git, Project Settings) from bottom global sections (Agents, Subscriptions, Settings)', () => {
    assert.deepEqual(
      PROJECT_SECTIONS.map(([, label]) => label),
      ['Lead', 'App Preview', 'Roadmap', 'Board', 'Knowledge', 'Git', 'Project Settings'],
    );
    assert.deepEqual(
      GLOBAL_SECTIONS.map(([, label]) => label),
      ['Agents', 'Subscriptions', 'Settings'],
    );
    assert.deepEqual(
      SECTIONS.map(([, label]) => label),
      ['Lead', 'App Preview', 'Roadmap', 'Board', 'Knowledge', 'Git', 'Project Settings', 'Agents', 'Subscriptions', 'Settings'],
    );
    // (the old names are nowhere on the rail; with every project together its first section is Home across them)
    assert.ok(!SECTIONS.some(([id, label]) => (id as string) === 'chats' || label === 'Chats' || label === 'Product' || label === 'Project' || label === 'Run' || label === 'Home'));
    assert.equal(HOME_ACROSS, 'Home');
    assert.deepEqual(LISTED, ['agents', 'usage', 'knowledge']);
    assert.deepEqual(CANVASED, ['slices', 'roadmap', 'board']);
    assert.deepEqual(EVERY_PROJECT, ['slices', 'agents', 'usage', 'settings']);
  });

  test('routeFromOpen resolves legacy boot and notification open strings into React Router routes', () => {
    assert.deepEqual(routeFromOpen(undefined, 'p1', false), { kind: 'project', projectId: 'p1', section: 'lead' });
    assert.deepEqual(routeFromOpen(undefined, undefined, true), { kind: 'all' });
    assert.deepEqual(routeFromOpen('product/how', 'p1'), { kind: 'project', projectId: 'p1', section: 'preview', preview: { page: 'how' } });
    assert.deepEqual(routeFromOpen('chat/s1', 'p1'), { kind: 'project', projectId: 'p1', section: 'chat', sessionId: 's1' });
    assert.deepEqual(routeFromOpen('milestone/M1', 'p1'), { kind: 'project', projectId: 'p1', section: 'roadmap', drawer: { kind: 'milestone', id: 'M1' } });
    assert.deepEqual(routeFromOpen('slice/changes/.relay/M1/01.md', 'p1'), {
      kind: 'project',
      projectId: 'p1',
      section: 'lead',
      drawer: { kind: 'slice', specPath: '.relay/M1/01.md', tab: 'changes' },
    });
    assert.deepEqual(routeFromOpen('usage', 'p1'), { kind: 'subscriptions', subscriptions: { view: 'index' } });
    assert.deepEqual(routeFromOpen('agents', 'p1'), { kind: 'agents', agents: { view: 'index' } });
    assert.deepEqual(routeFromOpen('settings/notifications', 'p1'), { kind: 'globalSettings', tab: 'notifications' });
    assert.deepEqual(routeFromOpen('settings/server', 'p1'), { kind: 'globalSettings', tab: 'server' });
    assert.deepEqual(routeFromOpen('settings/health', 'p1'), { kind: 'globalSettings', tab: 'health' });
    assert.deepEqual(routeFromOpen('settings', 'p1'), { kind: 'project', projectId: 'p1', section: 'settings', tab: 'general' });
    assert.deepEqual(routeFromOpen('settings/logs', undefined), { kind: 'globalSettings', tab: 'logs' });
    assert.deepEqual(routeFromOpen('settings', undefined), { kind: 'globalSettings', tab: 'general' });
  });

  test('the command bar: the slices under way, earlier chats, every section, and the window; each goes straight there; there is no New chat', () => {
    const went: unknown[] = [];
    const commands = commandsOf({
      entries,
      chats: [{ id: 's1', title: 'Plan the Foundation milestone' }],
      projectId: 'p1',
      go: (to) => went.push(to),
      full: () => went.push('full'),
      narrow: false,
    });
    assert.deepEqual(
      commands.map((command) => command.label),
      ['Slice v1 · 02: Job queue', 'Slice v1 · 03: Scrapbook grid', 'Slice v1 · 04: Prompts', 'Slice v1 · 07: Timeline', 'Chat: Plan the Foundation milestone', 'Lead', 'App Preview', 'Roadmap', 'Board', 'Knowledge', 'Git', 'Project Settings', 'Agents', 'Subscriptions', 'Settings', 'Collapse: put Relay beside your code'],
    );
    assert.deepEqual(matchCommands(commands, 'grid').map((command) => command.label), ['Slice v1 · 03: Scrapbook grid']);
    matchCommands(commands, 'slice 03')[0].run();
    matchCommands(commands, 'collapse')[0].run();
    assert.deepEqual(matchCommands(commands, 'new chat'), []);
    matchCommands(commands, 'plan the foundation')[0].run();
    assert.deepEqual(went, [
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'slice', specPath: '.relay/milestones/v1/03-grid.md', tab: 'overview' } },
      'full',
      { kind: 'project', projectId: 'p1', section: 'chat', sessionId: 's1' },
    ]);
    assert.equal(commandsOf({ entries: [], chats: [], go: noop, full: noop, narrow: true }).at(-1)?.label, 'Open full view');
    // Standalone app omits VS Code full-view / collapse command
    assert.equal(commandsOf({ entries: [], chats: [], go: noop, full: noop, narrow: true, inApp: true }).some((command) => /full view|Collapse/i.test(command.label)), false);
  });
});

suite('The full layout: the Roadmap as a list, and a milestone\'s page', () => {
  const noopPlan = { build: noop, tick: noop, open: noop, openChat: noop, planMilestone: noop, planRoadmap: noop };
  const more = { retry: noop, retryMilestone: noop, commitFirst: noop, deleteMilestone: noop, reviewMilestone: noop };

  test('the list marks what is open beside it: a slice, or a milestone', () => {
    const list = (selected: string | undefined) => renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} selected={selected} />);
    assert.match(list('.relay/milestones/v1/03-grid.md'), /<div class="rm-slice rm-failed rm-current">.*?Scrapbook grid/);
    assert.equal((list('.relay/milestones/v1/03-grid.md').match(/rm-current/g) ?? []).length, 1);
    assert.match(list('v1'), /<section class="k-panel k-panel-current" aria-label="Foundation" data-open="true">.*<button type="button" class="k-ph-title k-ph-link k-ph-name" aria-current="true" title="Open Foundation">Foundation<\/button><div class="k-ph-meta"><span class="rm-bar"/);
    assert.doesNotMatch(list(undefined), /rm-current/);
    // As the left list, a milestone is closed until asked for: its name, branch and progress, with its slices one click away
    const closed = renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} opened={new Set()} onToggle={noop} />);
    assert.match(closed, /<button type="button" class="k-ph-toggle" aria-expanded="false" aria-label="Open Foundation"[^>]*><span class="codicon codicon-chevron-right k-chev"/);
    assert.match(closed, /aria-label="1 of 8 slices done"/);
    assert.doesNotMatch(closed, /rm-slice |Each slice is merged into/);
    const opened = renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} opened={new Set(['v1'])} onToggle={noop} />);
    assert.match(opened, /aria-expanded="true".*codicon-chevron-down.*rm-slice rm-done.*Each slice is merged into <code>main<\/code> by itself/);
  });

  test('a milestone\'s page: what it is, how far, the one step asked of the owner, and its slices', () => {
    const page = (m: PlanMilestone, rows = entries) => renderToStaticMarkup(<MilestonePage milestone={m} entries={rows} actions={noopPlan} more={more} onSlice={noop} now={NOW} />);
    const open = page(milestone({ summary: ['The scrapbook and the queue.'] }));
    assert.match(open, /<h1 class="k-page-title">Milestone · v1<\/h1>.*>Delete<\/button>.*<span class="k-hint">v1<\/span><span class="k-chip k-chip-accent k-chip-work">Being built<\/span>.*<h1 class="k-heading">Foundation<\/h1><p class="k-lede">The scrapbook and the queue\.<\/p>/);
    assert.match(open, /<div class="rl-bar">.*<span>1 of 8 merged<\/span>/);
    assert.match(open, /class="k-disc" aria-expanded="false">.*More details/);
    assert.equal((open.match(/class="rl-item rl-item-slice/g) ?? []).length, 8, 'each of its slices, to open');
    // What can be built now is offered in the top bar
    assert.match(open, /<footer class="editor-actions">.*<button type="button" class="k-btn k-btn-primary"[^>]*>Build slice 04<\/button><\/footer>/);
    assert.doesNotMatch(page(milestone({ ready: [] })), /Build slice/);
    // How each stands is said the same way there: done, failed, at work, planned, or with no plan yet
    assert.deepEqual([...open.matchAll(/class="rl-item rl-item-slice rl-is-(\w+)" title="(.*?): /g)].map((m) => `${m[1]}:${m[2]}`), ['done:Done', 'work:Merging', 'bad:Failed', 'quiet:Planned', 'quiet:Planned', 'quiet:Planned', 'work:Building', 'quiet:Planned']);
    assert.deepEqual([standingOf({ ...entry('04'), slice: { ...slices[3], hasSpec: false } }), standingOf({ ...entry('05'), slice: { ...slices[4], status: 'drifted' } }), standingOf({ ...entry('07'), phase: 'test' }), standingOf({ ...entry('07'), phase: 'review' })], [{ word: 'No plan yet', tone: 'quiet' }, { word: 'Planned', tone: 'quiet' }, { word: 'Testing', tone: 'work' }, { word: 'Check', tone: 'work' }]);
    const waiting = page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'commit first: your uncommitted changes to notes.txt are in the way', mergeCommit: null, mergedAt: null, failure: { owner: 'commit', branch: null, again: 'Merges it again.', output: null, tried: [] } } }));
    assert.match(waiting, /<span class="k-chip k-chip-accent k-chip-bad">Not merged<\/span>.*Waiting on you.*<h3>Commit first: your uncommitted changes to notes\.txt are in the way\.<\/h3>.*>Commit and carry on<\/button>/);
    assert.match(page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'it clashes with main in a.txt', mergeCommit: null, mergedAt: null } })), /k-chip-bad">Not merged<\/span>.*k-box k-box-bad.*>Try again<\/button>/);
    // (merged: every slice of it done. One given a new slice after it was merged is not "Merged" as it stands)
    const allDone = slices.map((one) => ({ ...one, record: record('done') as never }));
    assert.match(page(milestone({ slices: allDone, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } }), entriesOf(plan(milestone({ slices: allDone })))), /k-chip-done">Merged<\/span>.*Merged into <code>main<\/code> as <code>abc1234<\/code>/);
    assert.doesNotMatch(page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: 1 } })), /k-chip-done">Merged<\/span>/);
    const unplanned = page(milestone({ slices: [], canPlan: true, record: null }), []);
    assert.match(unplanned, />Delete<\/button>.*Review plan<\/button><button type="button" class="k-btn k-btn-primary">Plan its slices<\/button><\/footer>.*<h3>Not broken into slices yet<\/h3>/);
    assert.doesNotMatch(unplanned, /Slices done|Its slices/);
    assert.match(page(milestone({ slices: [], planning: 's1', record: null }), []), />Open its chat<\/button><\/footer>.*Being broken into slices now/);
  });
});

suite('The full layout: chats, agents and knowledge', () => {
  const session = (id: string, more: Record<string, unknown> = {}) => ({ id, agentName: 'Lead', parentSessionId: null, state: 'idle', doneAt: null, updatedAt: NOW - 30 * MIN, runner: { title: `Chat ${id}` }, ...more }) as never;
  const dashboard = (more: Partial<Dashboard> = {}): Dashboard => ({ needsYou: [], yourTurn: [], now: [], recent: [], usage: [], ...more });
  const work = (sessionId: string, agent: string, state: string, children: unknown[] = []) => ({ sessionId, title: `Work in ${sessionId}`, root: { agent, state, children }, asks: false }) as never;

  test('Earlier chats is every conversation the owner started, newest first, one line each with no state; never the project’s own chat', () => {
    const asking = dashboard({ needsYou: [{ chatId: 'asks' } as never] });
    const rows = chatRows([session('chat-2', { updatedAt: NOW - 2 * MIN }), session('free', { updatedAt: NOW - MIN }), session('helper', { parentSessionId: 'free' }), session('asks', { updatedAt: NOW - 9 * 24 * 60 * MIN }), session('old', { doneAt: 1, updatedAt: NOW - 8 * 24 * 60 * MIN }), session('busy', { state: 'working', updatedAt: NOW - 10 * 24 * 60 * MIN })], entries, asking, needsOf(undefined, asking));
    assert.deepEqual(rows.map((row) => [row.id, row.slice?.n ?? null, row.state]), [['free', null, 'open'], ['chat-2', '02', 'open'], ['old', null, 'done'], ['asks', null, 'needs'], ['busy', null, 'work']]);
    assert.deepEqual(oldChats(rows, NOW), ['old'], 'older than a week, with no agent at work and nothing asked');
    // (the owner, 2026-11-29, screen A3: a row is a dot, its name and when; "is working" and "asks you" are in Needs
    // you and Working now, never on a row; there is no New chat)
    const html = renderToStaticMarkup(<EarlierChats rows={rows} onPick={noop} now={NOW} old={1} onDeleteOld={noop} />);
    assert.match(html, /^<div class="k-chatlist"><button type="button" class="k-ci"><span class="k-ci-dot" aria-hidden="true"><\/span><b>Chat free<\/b><span class="k-ci-at">[^<]+<\/span><\/button>/);
    assert.match(html, /<button type="button" class="k-ci"><span class="k-ci-dot" aria-hidden="true"><\/span><b>Chat asks<\/b><span class="k-ci-at">11 Nov<\/span><\/button>/);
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
    const agents = [{ name: 'Lead', description: 'Plans the work', runsOn: 'Antigravity', model: 'gemini-4-neon' }, { name: 'Coder', description: null, runsOn: 'Claude Code', model: 'fable' }, { name: 'Critic', description: 'Reviews', runsOn: 'Antigravity', model: null }] as never;
    const catalog = { 'Claude Code': { models: [{ id: 'fable', label: 'Fable 5.2' }], efforts: [], modes: [] }, Antigravity: { models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }], efforts: [], modes: [] } };
    const live = dashboard({ now: [work('s1', 'Lead', 'working', [{ agent: 'Coder', state: 'working', children: [] }])] });
    const html = renderToStaticMarkup(<AgentList agents={agents} catalog={catalog} dashboard={live} asking={new Set()} selected="Coder" onPick={noop} onNew={noop} onMap={noop} />);
    // (one line each, the owner 2026-11-29: a dot for whether it is at work, its name, its model by its tool's name; what it is for on hover; those at work first)
    assert.match(html, /title="Working: Plans the work"><span class="k-spin rl-dot" aria-hidden="true"><\/span><b>Lead<\/b><span class="rl-ago">Gemini 4 Neon<\/span><\/button>.*aria-current="true" title="Working"><span class="k-spin rl-dot" aria-hidden="true"><\/span><b>Coder<\/b><span class="rl-ago">Fable 5\.2<\/span>.*title="Reviews"><span class="rl-dot rl-dot-idle" aria-hidden="true"><\/span><b>Critic<\/b><span class="rl-ago">Antigravity<\/span><\/button>/);
    assert.doesNotMatch(html, /rl-ico|rl-sub|k-chip|Asks you/, 'no letter badges and no second line');
    // One Team map button, in the list's bar beside New agent
    assert.match(html, /^<header class="k-pagebar"><h2>Agents<\/h2><button[^>]*>Team map<\/button><button[^>]*>New agent<\/button><\/header>/);
    assert.equal(html.split('Team map').length - 1, 1);
    const asks = renderToStaticMarkup(<AgentList agents={agents} catalog={catalog} dashboard={live} asking={new Set(['Critic'])} selected={undefined} onPick={noop} onNew={noop} onMap={noop} />);
    assert.match(asks, /^.*?title="Asks you something: Reviews"><span class="rl-dot rl-dot-needs" aria-hidden="true"><\/span><b>Critic<\/b>.*<b>Lead<\/b>/, 'one that asks the owner comes first');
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
    assert.match(agentSide, /<span>Working on<\/span><b>1<\/b>.*Work in s1/);
    assert.doesNotMatch(agentSide, /Hands work to|Knows/);
    // (a topic has nothing beside it: how much it is used is in its page's sentences, the owner 2026-11-29)
    assert.deepEqual(topicStanding({ upkeep: { state: 'none' }, toCheck: [], verified: null } as never), { word: 'Up to date', tone: 'done' });
    assert.deepEqual(topicStanding({ upkeep: { state: 'none' }, toCheck: [{ text: 'prompts.ts changed.' }], verified: null } as never), { word: 'Out of date', tone: 'needs', why: 'prompts.ts changed.' });
  });
});

suite('Git: the branches as lines and nodes', () => {
  const commit = (hash: string, parents: string[], subject: string, refs: string[] = []): GitCommit => ({ hash, parents, at: NOW - 60_000, subject, refs });
  // main ← milestone/m4 (merged) ← two slices (merged); another slice still open on a second milestone
  const history = [
    commit('s9', ['m9'], 'M5 01: Graph window', ['slice/01-window']),
    commit('m9', ['M2'], 'Start M5', ['milestone/m5']),
    { ...commit('M2', ['r1', 'm3'], 'Milestone: History tape', ['main']), head: true },
    commit('r1', ['M1'], 'Relay: receipt for Tape model'),
    commit('m3', ['m2', 'b2'], 'M4 02: Clipboard'),
    commit('b2', ['b1'], 'clipboard tests'),
    commit('b1', ['m2'], 'clipboard'),
    commit('m2', ['M1', 'a1'], 'M4 01: Tape model'),
    commit('a1', ['M1'], 'tape model'),
    commit('M1', [], 'Start'),
  ];

  test('each commit is on its branch\'s line: your branch first, a milestone merged into it beside it, a slice merged into that beside that', () => {
    const layout = layoutGraph(history);
    const at = (hash: string) => ((placed) => [placed?.col, placed?.level, placed?.merge])(layout.commits.find((candidate) => candidate.hash === hash));
    assert.deepEqual([at('M2'), at('r1'), at('M1')], [[0, 0, true], [0, 0, false], [0, 0, false]], 'your branch runs down the first column');
    assert.deepEqual([at('m3'), at('m2')], [[1, 1, true], [1, 1, true]], 'the milestone that was merged into it');
    assert.deepEqual([at('b2'), at('b1'), at('a1')], [[2, 2, false], [2, 2, false], [2, 2, false]], 'its slices');
    // Branches not merged yet are placed by their names, clear of what runs beside them
    assert.deepEqual([at('m9')[1], at('s9')[1], at('m9')[0] !== at('s9')[0]], [1, 2, true]);
    assert.equal(layout.commits.map((placed) => placed.row).join(), '0,1,2,3,4,5,6,7,8,9');
    assert.equal(layout.cols >= 3, true);
  });

  test('lines join the nodes: along a branch, from a merge into what was merged, and from a branch\'s first commit back to where it started', () => {
    const { edges } = layoutGraph(history);
    const kind = (from: number, to: number) => edges.find((edge) => edge.from.row === from && edge.to.row === to)?.kind;
    assert.deepEqual([kind(2, 3), kind(2, 4), kind(7, 9), kind(8, 9), kind(4, 5), kind(5, 6)], ['straight', 'merge', 'fork', 'fork', 'merge', 'straight']);
    // A parent that is older than what was read is simply not drawn
    assert.deepEqual(layoutGraph([commit('x', ['gone'], 'Only one')]).edges, []);
    assert.deepEqual(layoutGraph([]), { commits: [], edges: [], cols: 1 });
  });

  test('the picture: a legend, a node and a line per commit, branch names where they end, Relay\'s own commits quieter', () => {
    const html = renderToStaticMarkup(<GitGraphView commits={history} now={NOW} />);
    assert.match(html, /Your branch.*A milestone.*A slice.*A merge/);
    assert.equal((html.match(/<circle /g) ?? []).length, 10);
    assert.equal((html.match(/<path /g) ?? []).length, 12);
    assert.match(html, /<li class="gg-row gg-is-merge"[^>]*><span class="gg-ref gg-l0">main<\/span><span class="gg-subject">Milestone: History tape<\/span><code class="gg-hash">M2<\/code><span class="gg-when">1m ago<\/span>/);
    assert.match(html, /<span class="gg-ref gg-l2">slice\/01-window<\/span>[^]*<span class="gg-ref gg-l1">milestone\/m5<\/span>/);
    assert.match(html, /<li class="gg-row gg-own"[^>]*><span class="gg-subject">Relay: receipt for Tape model/);
    assert.match(renderToStaticMarkup(<GitGraphView commits={[]} now={NOW} />), /Nothing has been committed/);
    assert.deepEqual([plainSubject("Merge commit 'bb1f989a3b' into slice/03-ans"), plainSubject('M4 03: Ans key')], ['Brought up to date with what was merged before it (slice/03-ans)', 'M4 03: Ans key']);
  });

  test('a commit can be picked, and says which slice or milestone it belongs to: the merge, the commits it merged, and a branch still open by its name', () => {
    const picked: string[] = [];
    const html = renderToStaticMarkup(<GitGraphView commits={history} now={NOW} selected="m3" onPick={(hash) => picked.push(hash)} />);
    assert.equal((html.match(/class="gg-row[^"]* gg-pick" /g) ?? []).length, 10);
    assert.match(html, /<li class="gg-row gg-is-merge gg-current gg-pick"[^>]*role="button" tabindex="0" aria-current="true"><span class="gg-subject">M4 02: Clipboard/);
    const owners = ownersOf(history, [{ commit: 'm3', owner: 'short id, ignored' }, { commit: 'm3xxxxx', owner: 'no such commit' }], [{ ref: 'milestone/m5', owner: 'milestone:m5' }]);
    assert.deepEqual([...owners], [['m9', 'milestone:m5']], 'a recorded id shorter than seven characters is not matched on');
    const long = history.map((entry) => ({ ...entry, hash: `${entry.hash}0000000`, parents: entry.parents.map((parent) => `${parent}0000000`) }));
    const found = ownersOf(long, [{ commit: 'm300000', owner: 'slice:02' }, { commit: 'm200000', owner: 'slice:01' }, { commit: 'M200000', owner: 'milestone:m4' }], [{ ref: 'milestone/m5', owner: 'milestone:m5' }]);
    const of = (hash: string) => found.get(`${hash}0000000`);
    // The merge and the branch it merged belong to the slice; the milestone's own line to the milestone; main's own commits to nothing
    assert.deepEqual([of('m3'), of('b2'), of('b1'), of('m2'), of('a1'), of('M2'), of('r1'), of('M1'), of('m9'), of('s9')], ['slice:02', 'slice:02', 'slice:02', 'slice:01', 'slice:01', 'milestone:m4', undefined, undefined, 'milestone:m5', undefined]);
  });
});

suite('Actions that answer at once', () => {
  test('Build shows the slice starting at once, on Home and the Roadmap alike, and nothing else changes', () => {
    const before = plan();
    const after = withSlice(before, '.relay/milestones/v1/04-prompts.md', (one) => starting(one, NOW));
    const shownNow = entriesOf(after).find((candidate) => candidate.n === '04') as SliceEntry;
    assert.equal(shownNow.phase, 'build');
    assert.equal(standingOf(shownNow).word, standingOf(entry('07')).word, 'the same word as a slice being built');
    assert.equal(after.milestones[0].slices[0], before.milestones[0].slices[0], 'the other slices are the same objects');
    assert.equal(before.milestones[0].slices[3].record, undefined, 'the plan itself is not changed');
  });
});

suite('Run (the approved design’s Product screens; named Run since 2026-11-29)', () => {
  const recipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://127.0.0.1:3000', content: ['data/app.db'] };
  const running = (state: 'running' | 'stopped' | 'failed', extra: Record<string, unknown> = {}) =>
    ({
      view: { recipe, problem: null, targets: [], backups: [], run: state === 'stopped' ? null : { target: 'main', state, url: recipe.url, reason: state === 'failed' ? 'port 3000 is in use' : null, copied: false, startedAt: NOW - 30 * MIN }, ...extra },
      now: { target: 'main', state },
      start: noop,
      stop: noop,
      open: noop,
      log: noop,
      setup: noop,
    }) as never;
  const act = { restart: async () => undefined, backupNow: async () => undefined, restore: async () => undefined, restartService: async () => undefined };
  const services = [
    { name: 'web', state: 'running' as const, port: 3000, exitCode: null },
    { name: 'db', state: 'running' as const, port: 5432, exitCode: null },
    { name: 'backup-trial', state: 'exited' as const, port: null, exitCode: 1 },
  ];
  const page = (run: never, picked: ProductPick = { page: 'overview' }, list: { name: string; state: 'running' | 'exited'; port: number | null; exitCode: number | null }[] = services) => renderToStaticMarkup(<ProductPage bridge={bridge} project="argus" running={run} services={list} picked={picked} onPick={noop} act={act} />);

  test('one page (the owner, 2026-11-29): its state once, as its name with its address, and Restart + Open in browser (with Stop under More); a stopped service said; its services one line each', () => {
    const html = page(running('running'));
    assert.match(html, /<footer class="editor-actions">.*>Stop<\/button>.*>Restart<\/button>.*>Open in browser<\/button><\/footer>/);
    assert.match(html, /<h1 class="k-page-title">Running<\/h1><span class="k-line"><code[^>]*>127\.0\.0\.1:3000<\/code><span class="rl-muted">since /);
    assert.doesNotMatch(html, /the running product|What’s in it/);
    assert.equal((html.match(/>Running</g) ?? []).length, 3, 'the product once, and its two services that run');
    assert.match(html, /<h3>backup-trial stopped<\/h3>.*See its log/);
    assert.match(html, /<span class="run-svc-name">web<\/span><span class="run-svc-port">:3000<\/span><span class="run-svc-word">Running<\/span>/);
    assert.match(html, /Your data.*No backups yet\..*>Backups<\/button>.*How it runs.*From your project folder, with its own start command, at 127\.0\.0\.1:3000\..*>Details<\/button>/);
  });

  test('stopped: Start is the one main button; a start that failed says why; what was added lately is not listed here (the owner, 2026-11-30)', () => {
    const stopped = page(running('stopped'));
    assert.match(stopped, /<h1 class="k-page-title">Not running<\/h1>.*Start it to try argus as it is now/);
    assert.match(stopped, /class="k-btn k-btn-primary"[^>]*>.*Start<\/button>/);
    assert.match(page(running('failed')), /<h3>It did not start: port 3000 is in use<\/h3>.*See what it printed/);
    // (running, stopped after a run, never run: no list of what was added, under any of its three names)
    const ranLater = running('stopped', { run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false, startedAt: NOW - 30 * 24 * 60 * MIN } });
    for (const html of [stopped, page(ranLater), page(running('running')), page(running('failed'))]) {
      assert.doesNotMatch(html, /Added in the last 7 days|New since it last ran|Added since it started|k-hrows|Core backend/);
      // (straight to what the page is for)
      assert.match(html, /Services.*Your data.*How it runs/);
    }
  });

  test('started outside Relay (the owner, 2026-11-30): it is running, and says so once; Open, Restart and Stop, never Start; a one-shot service that ended with exit code 0 is Finished, not a red Stopped', () => {
    // As tiktok was: started before Relay opened, every service up, the two -init jobs done
    const tiktok = [
      { name: 'backend', state: 'running' as const, port: 8001, exitCode: null },
      { name: 'db', state: 'running' as const, port: null, exitCode: null },
      { name: 'db-init', state: 'exited' as const, port: null, exitCode: 0 },
      { name: 'frontend', state: 'running' as const, port: 5175, exitCode: null },
      { name: 'frontend-init', state: 'exited' as const, port: null, exitCode: 0 },
    ];
    // (what the engine gives for it, `ProductRuns.view`: running, with no time it started)
    const outside = { view: { recipe, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: recipe.url, reason: null, copied: false, startedAt: 0, outside: true } }, now: { target: 'main', state: 'running' }, start: noop, stop: noop, open: noop, log: noop, setup: noop } as never;
    const html = page(outside, { page: 'overview' }, tiktok);
    assert.match(html, /<h1 class="k-page-title">Running<\/h1><span class="k-line"><code[^>]*>127\.0\.0\.1:3000<\/code><span class="rl-muted">started outside Relay<\/span><\/span>/);
    assert.match(html, /<footer class="editor-actions">.*>Stop<\/button>.*>Restart<\/button>.*>Open in browser<\/button><\/footer>/);
    assert.doesNotMatch(html, /Not running|Start it to try|>Start<|codicon-play|since \d/);
    assert.equal((html.match(/started outside Relay/g) ?? []).length, 1, 'said once');
    // Its services: three running, two finished; nothing red, and no box saying a service stopped
    assert.deepEqual([...html.matchAll(/<span class="rl-dot rl-dot-(\w+)"[^>]*><\/span><span class="run-svc-name">([\w-]+)<\/span><span class="run-svc-port">(?::\d+)?<\/span><span class="run-svc-word">([^<]+)<\/span>/g)].map((m) => `${m[2]} ${m[1]} ${m[3]}`), ['backend done Running', 'db done Running', 'db-init quiet Finished', 'frontend done Running', 'frontend-init quiet Finished']);
    assert.doesNotMatch(html, /k-box-bad|exit code|stopped<\/h3>/);
    // The one rule for a service's word (serviceSaid): finished, or what went wrong; its own page says the same
    assert.deepEqual([serviceSaid(tiktok[2]), serviceSaid({ state: 'exited', exitCode: 137 }), serviceSaid({ state: 'exited', exitCode: null }), serviceSaid({ state: 'stopped', exitCode: null })], [{ tone: 'quiet', word: 'Finished', failed: false }, { tone: 'bad', word: 'Stopped · exit code 137', failed: true }, { tone: 'bad', word: 'Stopped', failed: true }, { tone: 'quiet', word: 'Stopped', failed: false }]);
    const init = page(outside, { page: 'service', name: 'db-init' }, tiktok);
    assert.match(init, /State.*Finished/);
    assert.doesNotMatch(init, /k-box-bad|Its log below says why/);
    // The word and the pill: running, with a note that it was not Relay's start
    assert.deepEqual(runSaid({ state: 'running', url: 'http://localhost:5175/', outside: true }), { tone: 'done', word: 'Running', url: 'localhost:5175', note: 'started outside Relay' });
  });

  test('A project with no recipe asks Lead to set it up; Backups lists each with Restore; a service shows its log', () => {
    const none = renderToStaticMarkup(<ProductPage bridge={bridge} project="argus" running={{ view: { recipe: null, problem: null, targets: [], run: null }, now: { target: null, state: 'stopped' }, setup: noop } as never} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} />);
    assert.match(none, />Ask Lead to set it up<\/button>.*Relay doesn’t know how to run argus yet/);
    const backups = page(running('running', { backups: [{ id: 'b1', at: NOW - 60 * MIN, why: 'before "Fix the export" reaches the product', bytes: 48_000_000 }] }), { page: 'backups' });
    assert.match(backups, />Back up now<\/button>.*What is backed up.*data\/app\.db.*before &quot;Fix the export&quot; reaches the product · 48 MB.*>Restore<\/button>/);
    const service = page(running('running'), { page: 'service', name: 'backup-trial' });
    assert.match(service, /<h3>Stopped · exit code 1<\/h3>.*Log · newest last.*role="switch"/);
  });

});

suite('Run while it starts (docs/design/mockups/run-starting.html, signed off 2026-11-30): the markup of each state', () => {
  // tiktok's real start at 11:31, as the mock-up draws it
  const T0 = new Date(2026, 10, 30, 11, 31, 19).getTime();
  const S = 1000;
  const recipe = { start: 'docker compose -f docker-compose.yml -f docker-compose.native.yml up --build -d && docker compose run --rm backend alembic upgrade head', stop: 'docker compose down', url: 'http://localhost:5175', backup: 'make backup' };
  const LINES = {
    build: 'Image tiktok-backend-dev Built',
    db: '2026-11-30 11:31:52.773 UTC [1] LOG:  database system is ready to accept connections',
    enc: '{"native_encryptor_ipc_ready":true,"network_used":false}',
    sig: '{"native_auth_candidate_ipc_ready":true,"research_only":true,"network_used":false}',
    backendStart: 'INFO:     Started reloader process [1] using StatReload',
    backendNow: 'INFO:     Application startup complete.',
    frontendNow: '➜  Network: http://172.28.0.3:5173/',
    migrate: 'Container tiktok-dev-backend-run-4e03f3e87049 Created',
  };
  const step = (name: string, state: ProductStep['state'], from: number | null, to: number | null, more: Partial<ProductStep> = {}): ProductStep => ({ name, shown: null, state, startedAt: from === null ? null : T0 + from * S, endedAt: to === null ? null : T0 + to * S, line: null, services: false, ...more });
  const up = (frontend: string | null, backend: string): ProductService[] => [
    { name: 'db', state: 'running', port: null, exitCode: null, health: 'healthy', line: LINES.db, lineAt: T0 + 33 * S },
    { name: 'native-encryptor-init', state: 'exited', port: null, exitCode: 0, line: null },
    { name: 'native-signer-init', state: 'exited', port: null, exitCode: 0, line: null },
    { name: 'native-encryptor', state: 'running', port: null, exitCode: null, health: 'healthy', line: LINES.enc, lineAt: T0 + 36 * S },
    { name: 'native-signer', state: 'running', port: null, exitCode: null, health: 'healthy', line: LINES.sig, lineAt: T0 + 36 * S },
    { name: 'backend', state: 'running', port: 8001, exitCode: null, line: backend, lineAt: T0 + 60 * S },
    { name: 'frontend', state: 'running', port: 5175, exitCode: null, line: frontend, lineAt: frontend ? T0 + 45 * S : T0 + 40 * S },
  ];
  const act = { restart: async () => undefined, backupNow: async () => undefined, restore: async () => undefined, restartService: async () => undefined };
  const backups = [{ id: 'b1', at: T0 - 4 * 60 * S, why: 'Backed up when you asked', bytes: 1000 }];
  const page = (state: 'starting' | 'failed' | 'running' | 'stopped', run: Record<string, unknown> | null, services: ProductService[], now: number) =>
    renderToStaticMarkup(
      <ProductPage
        bridge={bridge}
        project="tiktok"
        running={{ view: { recipe, problem: null, targets: [], backups, run: run && { target: 'main', url: recipe.url, reason: null, copied: false, startedAt: T0, ...run } }, now: { target: 'main', state }, start: noop, stop: noop, open: noop, log: noop, setup: noop } as never}
        services={services}
        picked={{ page: 'overview' }}
        onPick={noop}
        act={act}
        now={now}
      />,
    ).replace(/<!-- -->/g, '');
  const STEPS_START = [step('Build its images', 'done', 0, 30, { line: LINES.build }), step('Start its services', 'done', 30, 40, { services: true })];
  const svc = (dot: string, name: string, port: string, word: string, line: string) => `<div class="run-svc" role="button" tabindex="0" title="Its state and live log">${dot}<span class="run-svc-name">${name}</span><span class="run-svc-port">${port}</span><span class="run-svc-word${word === 'Unhealthy' ? ' bad' : ''}">${word}</span>${line}</div>`;
  const dot = (tone: string) => `<span class="rl-dot rl-dot-${tone}" aria-hidden="true"></span>`;
  const said = (text: string) => `<span class="run-line" title="${text.replace(/"/g, '&quot;')}">${text.replace(/"/g, '&quot;')}</span>`;
  const none = (text: string) => `<span class="run-line run-line-none">${text}</span>`;

  test('Starting, 0:42 in: the clock and the last start\'s time; what it is doing now; the steps with their times; the services under the step that starts them, each with its latest line', () => {
    const start = { beganAt: T0, lastGoodMs: 46 * S, tookMs: null, failure: null, note: null, steps: [...STEPS_START, step('Update the database', 'now', 40, null, { shown: 'alembic upgrade head', line: LINES.migrate }), step('Wait for localhost:5175 to answer', 'ahead', null, null, { address: true })] };
    const html = page('starting', { state: 'starting', start }, up(null, LINES.backendStart), T0 + 42 * S);
    assert.match(html, /<h1 class="k-page-title">Starting<\/h1><span class="k-line"><span class="k-spin" aria-hidden="true"><\/span><span class="run-clock">0:42<\/span><span class="rl-muted">last start took 46 s<\/span><\/span>/);
    assert.match(html, /<footer class="editor-actions"><button type="button" class="k-btn" title="Stops it with its stop command"><span class="codicon codicon-debug-stop" aria-hidden="true"><\/span>Stop<\/button><\/footer>/);
    assert.match(html, /<p class="run-intro">Relay is starting tiktok from your project folder\. Now: <b>updating the database<\/b>\. It is running once localhost:5175 answers\.<\/p><ol class="run-steps" aria-label="The start, step by step">/);
    assert.ok(html.includes(`<li class="run-step run-step-done"><span class="run-ico run-ico-done"><span class="codicon codicon-check" aria-hidden="true"></span></span><span class="run-step-name">Build its images</span><span class="run-step-time">30 s</span><div class="run-step-sub">${said(LINES.build)}</div></li>`), html);
    assert.ok(html.includes(`<span class="run-step-name">Start its services</span><span class="run-step-time">10 s</span><div class="run-svcs">${svc(dot('done'), 'db', '', 'Running', said(LINES.db))}${svc(dot('quiet'), 'native-encryptor-init', '', 'Finished', none('Printed nothing'))}`));
    assert.ok(html.includes(svc(dot('done'), 'backend', ':8001', 'Running', said(LINES.backendStart)) + svc(dot('done'), 'frontend', ':5175', 'Running', none('Printed nothing yet'))));
    assert.ok(html.includes(`<li class="run-step run-step-now"><span class="run-ico"><span class="k-spin" aria-hidden="true"></span></span><span class="run-step-name">Update the database<code class="k-code">alembic upgrade head</code></span><span class="run-step-time">0:02</span><div class="run-step-sub">${said(LINES.migrate)}</div><div class="run-step-sub"><span class="run-wait"><span class="k-spin" aria-hidden="true"></span>waiting for it to finish</span></div></li>`));
    assert.ok(html.includes('<li class="run-step run-step-ahead"><span class="run-ico run-ico-ahead"></span><span class="run-step-name">Wait for localhost:5175 to answer</span><span class="run-step-time"></span></li></ol><div class="run-rest"><div class="k-label"><span>Your data</span></div><div class="k-line"><span class="rl-muted">1 backup kept'));
    // (a healthy service just runs: the word is never "healthy"; and it is not yet said to run)
    assert.doesNotMatch(html, /healthy|run-slow|k-box-bad|>Running<\/h1>|Open in browser/);
  });

  test('Slow, 1:31 in: one line above the steps says what it still waits for, and opens the quiet service\'s output; nothing else changes', () => {
    const start = { beganAt: T0, lastGoodMs: 46 * S, tookMs: null, failure: null, note: null, steps: [...STEPS_START, step('Update the database', 'done', 40, 46, { shown: 'alembic upgrade head', line: LINES.migrate }), step('Wait for localhost:5175 to answer', 'now', 46, null, { address: true })] };
    const html = page('starting', { state: 'starting', start }, up(null, LINES.backendNow), T0 + 91 * S);
    assert.match(html, /<span class="run-clock">1:31<\/span><span class="rl-muted">last start took 46 s<\/span>/);
    assert.match(html, /<p class="run-intro">Relay is starting tiktok from your project folder\. Now: <b>waiting for localhost:5175 to answer<\/b>\.<\/p><div class="run-slow"><span class="rl-dot rl-dot-needs" aria-hidden="true"><\/span><span>Slower than last time\. Still waiting for <b>localhost:5175<\/b> to answer: frontend serves it, and has printed nothing for 51 s\.<\/span><button type="button" class="k-btn k-btn-quiet k-btn-sm">frontend’s output<\/button><\/div><ol class="run-steps"/);
    assert.match(html, /<span class="run-step-name">Update the database<code class="k-code">alembic upgrade head<\/code><\/span><span class="run-step-time">6 s<\/span>/);
    assert.match(html, /<li class="run-step run-step-now">.*?<span class="run-step-name">Wait for localhost:5175 to answer<\/span><span class="run-step-time">0:45<\/span><div class="run-step-sub"><span class="run-wait"><span class="k-spin" aria-hidden="true"><\/span>localhost:5175 does not answer yet<\/span><\/div><\/li>/);
  });

  test('Failed, a service never became healthy: Stop stays at the top (it left services running); what failed, at which step, what Lead found, its last lines, and buttons that say what they do', () => {
    const failure = { kind: 'service', what: 'native-signer never became healthy, so backend and frontend did not start.', at: T0 + 72 * S, step: 1, service: 'native-signer', waiting: ['backend', 'frontend'], lines: 'Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so\ndependency failed to start: container tiktok-dev-native-signer-1 is unhealthy', found: 'It stops while loading its native library, so its health check never passes.', looking: false, holder: null };
    const start = { beganAt: T0, lastGoodMs: 46 * S, tookMs: null, failure, note: null, steps: [step('Build its images', 'done', 0, 30, { line: LINES.build }), step('Start its services', 'failed', 30, 72, { services: true }), step('Update the database', 'skipped', null, null, { shown: 'alembic upgrade head' }), step('Wait for localhost:5175 to answer', 'skipped', null, null, { address: true })] };
    const services: ProductService[] = [
      ...up(null, '').slice(0, 4),
      { name: 'native-signer', state: 'running', port: null, exitCode: null, health: 'unhealthy', line: 'Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so' },
      { name: 'backend', state: 'waiting', port: 8001, exitCode: null, line: null, waits: { on: 'native-signer', healthy: true } },
      { name: 'frontend', state: 'waiting', port: 5175, exitCode: null, line: null, waits: { on: 'backend', healthy: false } },
    ];
    const html = page('failed', { state: 'failed', reason: 'native-signer never became healthy, so backend and frontend did not start', start }, services, T0 + 80 * S);
    assert.match(html, /<h1 class="k-page-title">Could not start<\/h1><span class="rl-muted">after 1:12<\/span><footer class="editor-actions"><button type="button" class="k-btn" title="Stops the 3 services this start left running"><span class="codicon codicon-debug-stop" aria-hidden="true"><\/span>Stop<\/button><\/footer>/);
    assert.match(html, /<section class="k-box k-box-bad rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-bad">Failed<\/span><span class="k-hint">at step 2 of 4 · at \d\d:\d\d<\/span><\/div><h3>native-signer never became healthy, so backend and frontend did not start\.<\/h3><div class="rl-tried"><div class="k-label"><span>What Lead found<\/span><\/div><div class="rl-tried-row"><b>Lead<\/b><p>It stops while loading its native library, so its health check never passes\.<\/p><\/div><\/div><details class="k-fold" open=""><summary><b>The output<\/b><span class="rl-muted">the last lines native-signer printed<\/span><\/summary><pre class="rl-out">Exception in thread &quot;main&quot; java\.lang\.UnsatisfiedLinkError/);
    assert.match(html, /<\/details><div class="k-line"><button type="button" class="k-btn k-btn-primary" title="Lead finds what stops it and sends the fix through a slice, then starts tiktok again">Let Lead fix it, then start again<\/button><button type="button" class="k-btn" title="Runs its start command again, unchanged">Start it again as it is<\/button><button type="button" class="k-btn k-btn-quiet">Open the full output<\/button><\/div><\/section><ol class="run-steps"/);
    assert.ok(html.includes(`<li class="run-step run-step-bad"><span class="run-ico run-ico-bad"><span class="codicon codicon-close" aria-hidden="true"></span></span><span class="run-step-name">Start its services</span><span class="run-step-time">0:42</span><div class="run-svcs">`));
    assert.ok(html.includes(svc(dot('bad'), 'native-signer', '', 'Unhealthy', said('Exception in thread "main" java.lang.UnsatisfiedLinkError: /runtime/natives/libunicorn.so'))));
    assert.ok(html.includes(svc(dot('open'), 'backend', ':8001', 'Waiting', none('Not started: waits for native-signer to be healthy')) + svc(dot('open'), 'frontend', ':5175', 'Waiting', none('Not started: waits for backend'))));
    assert.match(html, /<span class="run-step-name">Update the database<code class="k-code">alembic upgrade head<\/code><\/span><span class="run-step-time">not reached<\/span>/);
    assert.doesNotMatch(html, />Retry<|>Try again<|Start it to try/);
    // While Lead reads it, the owner is not asked yet: no buttons
    const reading = page('failed', { state: 'failed', start: { ...start, failure: { ...failure, found: null, looking: true } } }, services, T0 + 80 * S);
    assert.match(reading, /<b>Lead<\/b><p class="k-line"><span class="k-spin" aria-hidden="true"><\/span>Reading what it printed…<\/p>/);
    assert.doesNotMatch(reading, /Let Lead fix it|Start it again as it is/);
  });

  test('Failed, port 5175 in use by another program: before anything started; the program and its process named by Relay; the owner decides; no Stop, since nothing runs', () => {
    const at = new Date();
    at.setHours(11, 30, 51, 0);
    const failure = { kind: 'port', what: 'Port 5175 is already in use by another program.', at: at.getTime(), step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder: { port: 5175, pid: '4242', command: 'node' } };
    const start = { beganAt: at.getTime(), lastGoodMs: 46 * S, tookMs: null, failure, note: null, steps: [step('Check localhost:5175 is free', 'failed', null, 0), step('Build its images', 'skipped', null, null), step('Start its services', 'skipped', null, null, { services: true }), step('Update the database', 'skipped', null, null, { shown: 'alembic upgrade head' }), step('Wait for localhost:5175 to answer', 'skipped', null, null, { address: true })] };
    const html = page('failed', { state: 'failed', start }, [], at.getTime() + 5 * S);
    assert.match(html, /<h1 class="k-page-title">Could not start<\/h1><span class="rl-muted">today 11:30[^<]*<\/span><footer class="editor-actions"><\/footer>/);
    assert.match(html, /<span class="k-hint">before anything started · at \d\d:\d\d<\/span><\/div><h3>Port 5175 is already in use by another program\.<\/h3><p class="rl-muted">Relay looks at the port before it starts anything, so nothing of tiktok was started\.<\/p><div class="rl-tried"><div class="k-label"><span>What Relay found<\/span><\/div><div class="rl-tried-row"><b>Relay<\/b><p>The program on port 5175 is node, process 4242\.<\/p><\/div><\/div><div class="k-line"><button type="button" class="k-btn k-btn-primary" title="Lead checks what the program is and stops it only if it belongs to tiktok; otherwise it says so">Let Lead free the port, then start<\/button><button type="button" class="k-btn" title="Once you have closed that program">Start it again<\/button><\/div><\/section>/);
    assert.match(html, /<li class="run-step run-step-bad"><span class="run-ico run-ico-bad">.*?<\/span><\/span><span class="run-step-name">Check localhost:5175 is free<\/span><span class="run-step-time"><\/span><\/li><li class="run-step run-step-ahead"><span class="run-ico run-ico-ahead"><\/span><span class="run-step-name">Build its images<\/span><span class="run-step-time">not reached<\/span><\/li>/);
  });

  test('Running: the steps fold away; the title keeps when it started and how long it took; the services in the same rows, each with its latest line', () => {
    const start = { beganAt: T0, lastGoodMs: 40 * S, tookMs: 46 * S, failure: null, note: null, steps: [] };
    const html = page('running', { state: 'running', startedAt: T0 + 46 * S, start }, up(LINES.frontendNow, LINES.backendNow), T0 + 10 * 60 * S);
    assert.match(html, /<h1 class="k-page-title">Running<\/h1><span class="k-line"><code class="k-code">localhost:5175<\/code><span class="rl-muted">since 11:32[^<]* · started in 46 s<\/span><\/span><footer class="editor-actions"><span class="k-menu">.*?aria-label="More".*?>Stop<\/button><\/span><\/span><button type="button" class="k-btn" title="Stops it with its stop command, then starts it again from your project">Restart<\/button><button type="button" class="k-btn k-btn-primary"><span class="codicon codicon-link-external" aria-hidden="true"><\/span>Open in browser<\/button><\/footer>/);
    assert.ok(html.includes(`<div class="k-label"><span>Services</span></div><div class="run-svcs run-svcs-plain">${svc(dot('done'), 'db', '', 'Running', said(LINES.db))}`));
    assert.ok(html.includes(svc(dot('done'), 'frontend', ':5175', 'Running', said(LINES.frontendNow))));
    assert.doesNotMatch(html, /run-steps|run-intro|k-spin/);
  });

  test('Relay\'s own run found stopped outside Relay (the owner, 2026-11-30): Stopped, with when it was last seen up, and Start; no failure, since nothing failed', () => {
    const html = page('stopped', { state: 'stopped', goneAt: T0 + 60 * S }, [], T0 + 120 * 60 * S);
    assert.match(html, /<h1 class="k-page-title">Stopped<\/h1><span class="rl-muted">it was stopped outside Relay at about 11:32[^<]*<\/span>/);
    assert.match(html, /class="k-btn k-btn-primary"[^>]*><span class="codicon codicon-play"[^>]*><\/span>Start<\/button>/);
    assert.doesNotMatch(html, /k-box-bad|Could not start|outside Relay<\/span><\/span>/);
    assert.deepEqual(runSaid({ state: 'stopped', url: null, goneAt: T0 + 60 * S }).word, 'Stopped');
  });

  test('How it runs: Edit changes it in place, with Start, Stop and Address, and Backup when it has one; Save and Cancel; a refusal said under its field in one line', () => {
    const running = { view: { recipe, problem: null, targets: [], run: null }, now: { target: null, state: 'running' }, setup: noop } as never;
    const shown = renderToStaticMarkup(<HowPage project="tiktok" recipe={recipe} running={running} act={act} />);
    assert.match(shown, /<footer class="editor-actions">.*>Change with Lead<\/button>.*>Edit<\/button><\/footer>/);
    const html = renderToStaticMarkup(<HowPage project="tiktok" recipe={recipe} running={running} act={act} editing refusedAtFirst={{ field: 'start', problem: 'Docker Compose cannot read it: open missing.yml: no such file or directory.' }} />);
    assert.match(html, /<footer class="editor-actions">.*>Cancel<\/button>.*class="k-btn k-btn-primary"[^>]*>Save<\/button><\/footer>/);
    assert.deepEqual([...html.matchAll(/<span class="k-field-name">([^<]+)<\/span>/g)].map((match) => match[1]), ['Start', 'Stop', 'Address', 'Backup', 'After a merge']);
    assert.ok(html.includes(`<label class="k-field"><span class="k-field-name">Start</span><input class="k-input" type="text" aria-label="Start" value="${recipe.start.replace(/&&/g, '&amp;&amp;')}"/><span class="run-refused">Docker Compose cannot read it: open missing.yml: no such file or directory.</span></label>`), html);
    assert.equal((html.match(/run-refused/g) ?? []).length, 1, 'under its own field only');
  });

  test('How it runs › After a merge: one more field under Details, one rule a line; shown as each rule\'s paths and what it does; the Run page says the refresh in one quiet line, and a failed one in the failure box', () => {
    const rules = [
      { when: 'backend/scripts/*.py', run: 'scripts/dev/reload-daemons.sh --rebuild', what: 'reloaded the Blender daemons' },
      { when: ['backend/scripts/*.py', 'physics/**'], restart: ['physics'] },
    ];
    const withRules = { ...recipe, refresh: rules };
    const running = (extra: Record<string, unknown> = {}) => ({ view: { recipe: withRules, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: recipe.url, reason: null, copied: false, startedAt: NOW - 30 * MIN }, ...extra }, now: { target: 'main', state: 'running' }, setup: noop, start: noop, stop: noop, open: noop, log: noop }) as never;
    const html = renderToStaticMarkup(<HowPage project="wan-editor" recipe={withRules} running={running()} act={act} editing />);
    assert.ok(
      html.includes(
        '<label class="k-field"><span class="k-field-name">After a merge</span><textarea class="k-input" rows="3" aria-label="After a merge" placeholder="backend/scripts/*.py: run scripts/dev/reload-daemons.sh # reloaded the daemons">backend/scripts/*.py: run scripts/dev/reload-daemons.sh --rebuild # reloaded the Blender daemons\nbackend/scripts/*.py, physics/**: restart physics</textarea><span class="k-field-help">Done by itself to the running product after each merge that changes those files. One rule a line: the paths, then run a command, restart services, or restart all; after #, what it does in a few words.</span></label>',
      ),
      html,
    );
    const shown = renderToStaticMarkup(<HowPage project="wan-editor" recipe={withRules} running={running()} act={act} />);
    assert.match(shown, /<dt>After a merge<\/dt><dd><span class="k-stack"><span class="k-line"><code class="k-code">backend\/scripts\/\*\.py<\/code><span>reloaded the Blender daemons<\/span><\/span><span class="k-line"><code class="k-code">backend\/scripts\/\*\.py, physics\/\*\*<\/code><span>restarted physics<\/span><\/span><\/span><\/dd>/);
    assert.match(renderToStaticMarkup(<HowPage project="wan-editor" recipe={recipe} running={running()} act={act} />), /<dt>After a merge<\/dt><dd>not set yet: Lead works it out the first time a merge changes files while it runs<\/dd>/);
    assert.match(renderToStaticMarkup(<HowPage project="wan-editor" recipe={{ ...recipe, refresh: [] }} running={running()} act={act} />), /<dt>After a merge<\/dt><dd>nothing: it reloads by itself<\/dd>/);
    // The Run page: the one quiet line once it is done
    const line = 'Refreshed after 03 merged: reloaded the Blender daemons, restarted physics · 12 s';
    const done = { state: 'done', after: '03', beganAt: NOW - 1 * MIN, at: NOW - 1 * MIN + 12_000, did: ['reloaded the Blender daemons', 'restarted physics'], line, failure: null };
    const overview = renderToStaticMarkup(<ProductPage bridge={bridge} project="wan-editor" running={running({ refresh: done })} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} />);
    assert.ok(overview.includes(`<p class="rl-muted run-refreshed">${line}</p>`), overview);
    // A failed one: the failure box, Lead's reading first, buttons that say what they do
    const what = 'Refreshing it after 03 merged failed: `scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1.';
    const failed = { ...done, state: 'failed', did: [], line: what, failure: { what, lines: 'Not restarting: 1 generation job(s) still running.', found: 'A generation job was still running.', looking: false } };
    const box = renderToStaticMarkup(<ProductPage bridge={bridge} project="wan-editor" running={running({ refresh: failed })} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} />);
    assert.match(box, /<section class="k-box k-box-bad rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-bad">Failed<\/span><span class="k-hint">the refresh after 03 merged<\/span><\/div><h3>Refreshing it after 03 merged failed: /);
    assert.match(box, /What Lead found.*<p>A generation job was still running\.<\/p>.*>Let Lead fix the refresh<\/button>.*>Restart it instead<\/button>/);
    assert.doesNotMatch(box, /run-refreshed|>Retry</);
  });
});

suite('The Board and the Roadmap canvas (the owner, 2026-11-27)', () => {
  test('a slice started from a chat is a compact card in the reply: how it stands, where it belongs and its title on one line, its steps, and its checks folded into one line (Change the plan and Stop under the fold)', () => {
    const calls: string[] = [];
    const act = { refine: (specPath: string) => calls.push(`refine ${specPath}`), stop: (specPath: string) => calls.push(`stop ${specPath}`) } as unknown as SliceActions;
    const html = renderToStaticMarkup(<SliceCard entry={entry('07')} act={act} now={NOW} onOpen={() => undefined} />);
    assert.match(html, /^<section class="k-ccard" aria-label="Timeline"><div class="k-ccard-top"><button type="button" class="k-ccard-head" title="Open Timeline"><span class="k-chip k-chip-work">Building<\/span><span class="k-ccard-where">v1 · 07<\/span><b class="k-ccard-title">Timeline<\/b><\/button><div class="k-ccard-strip"><ol class="rl-steps"/);
    assert.match(html, /<button type="button" class="k-ccard-fold" aria-expanded="false"><span>\d+ checks? · [^<]+<\/span>/);
    // (folded: no check and no button shows)
    assert.doesNotMatch(html, /k-ccard-row|>Stop<|>Change the plan</);
  });

  test('a milestone is shown by the short tag the plan gives it, never worked out by a screen; Side Requests is Side', () => {
    assert.deepEqual([tagOf({ id: 'a-pose-character-pipeline-rest-angle-rigging-migration', tag: 'M5' }), tagOf({ id: 'side-requests', tag: 'Side' }), tagOf({ id: 'M1', tag: 'M1' })], ['M5', 'Side', 'M1']);
    // (a plan from before tags were given: as it was shown then)
    assert.deepEqual([tagOf({ id: 'side-requests' }), tagOf({ id: 'M1' })], ['Side', 'M1']);
    // Home, the Board and the Roadmap all read it: the long id is on none of them
    const long = milestone({ id: 'a-pose-character-pipeline-rest-angle-rigging-migration', tag: 'M5', title: 'A-Pose' });
    const shown = entriesOf(plan(long));
    const [card] = homeActions(shown, [], { retry: noop, open: noop });
    assert.match(card.where, /^M5 · \d\d$/);
  });

  test('a card says Failed once, with why', () => {
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={entries} act={{} as never} />);
    const card = (title: string) => html.split('k-bcard-title').find((part) => part.startsWith(`">${title}`)) ?? '';
    const failed = html.slice(html.lastIndexOf('<', html.indexOf('>Scrapbook grid<') - 400), html.indexOf('>Scrapbook grid<') + 300);
    assert.equal((failed.match(/>Failed</g) ?? []).length, 1, failed);
    assert.match(card('Scrapbook grid'), /the tests still fail after 3 tries \(npm test\)/);
  });

  test('the Board has four columns: To do, In progress, Failed, Done; each slice is in one, read from where it stands; there is no "In review", and no plan to agree on a card', () => {
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={entries} act={{} as never} />);
    assert.deepEqual([...html.matchAll(/<header class="k-bcol-head"><b>([^<]+)<\/b><span class="k-bcol-n">(\d+)<\/span>/g)].map((m) => `${m[1]} ${m[2]}`), ['To do 4', 'In progress 2', 'Failed 1', 'Done 1']);
    assert.doesNotMatch(html, /In review|Agree the plan|Plan to agree|approve/i);
    assert.match(html, /Drag a card to build, stop or try again\. Relay moves the rest\./);
    assert.deepEqual(
      entries.map((one) => [one.n, boardColumnOf(one)]),
      [['01', 'done'], ['02', 'progress'], ['03', 'failed'], ['04', 'todo'], ['05', 'todo'], ['06', 'todo'], ['07', 'progress'], ['08', 'todo']],
    );
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'stopped' }), 'todo');
    // (being merged is a machine step: In progress, until it is in)
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'merging' }), 'progress');
    // (Failed only while its failure is unsettled: tried again it is In progress, merged it is Done)
    assert.equal(boardColumnOf({ ...entry('03'), phase: 'build' }), 'progress');
  });

  test('"Start all", at the top of To do (the owner, 2026-11-30): every planned slice the column shows, in the order they can be built, each through Build; hidden with nothing planned, or all of it queued', async () => {
    // What it starts is one rule (startAllOf): planned, with a plan, not queued; never done, failed, at work or stopped
    assert.deepEqual(startAllOf(entries).map((one) => one.n), ['04', '05', '06', '08']);
    // In the order they can be built: a slice after those it needs, whatever the plan's order
    const needing = (n: string, needs: string[]) => ({ ...entry(n), slice: { ...entry(n).slice, needs: needs.map((other) => entry(other).slice.specPath) } });
    const tangled = entries.map((one) => (one.n === '04' ? needing('04', ['08']) : one.n === '08' ? needing('08', ['06']) : one));
    assert.deepEqual(startAllOf(tangled).map((one) => one.n), ['06', '08', '04', '05']);
    // (a loop in what needs what is not followed for ever)
    assert.equal(startAllOf(entries.map((one) => (one.n === '04' ? needing('04', ['05']) : one.n === '05' ? needing('05', ['04']) : one))).length, 4);
    const queued = (list: typeof entries, which: string[]) => list.map((one) => (which.includes(one.n) ? { ...one, slice: { ...one.slice, queued: true } } : one));
    assert.deepEqual(startAllOf(queued(entries, ['04', '06'])).map((one) => one.n), ['05', '08']);
    assert.deepEqual(startAllOf(queued(entries, ['04', '05', '06', '08'])), []);
    assert.deepEqual(startAllOf([{ ...entry('07'), phase: 'stopped' }, { ...entry('04'), slice: { ...entry('04').slice, hasSpec: false } }]), [], 'never one the owner stopped, nor one with no plan');
    // The button: the kit's small one, in To do's header only, and only while it has something to start
    const draw = (list: typeof entries) => renderToStaticMarkup(<Board milestones={[milestone()]} entries={list} act={{} as never} />);
    const head = (html: string, name: string) => html.slice(html.indexOf(`<header class="k-bcol-head"><b>${name}</b>`), html.indexOf('</header>', html.indexOf(`<header class="k-bcol-head"><b>${name}</b>`)));
    assert.match(head(draw(entries), 'To do'), /<button type="button" class="k-btn k-btn-sm" title="Builds the 4 planned slices shown here, in the order they can be built\. One that needs another first waits its turn\.">Start all<\/button>$/);
    assert.equal((draw(entries).match(/Start all/g) ?? []).length, 1);
    for (const name of ['In progress', 'Failed', 'Done']) {
      assert.doesNotMatch(head(draw(entries), name), /<button/);
    }
    assert.doesNotMatch(draw(queued(entries, ['04', '05', '06', '08'])), /Start all/, 'everything planned is queued already');
    assert.doesNotMatch(draw(entries.filter((one) => one.phase !== 'plan')), /Start all/, 'nothing is planned');
  });

  test('the Board\'s columns share the page\'s whole width: as many equal columns as there are, never a fixed count with an empty track', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'kit', 'kit.css'), 'utf8');
    const board = /\n\.k-board \{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(board, /grid-auto-flow: column;\s*grid-auto-columns: minmax\(180px, 1fr\);/);
    assert.doesNotMatch(board, /grid-template-columns|repeat\(/);
  });

  test('what the owner has to do about a slice, by kind, each in its own colour: a question or a failure, and nothing else', () => {
    assert.deepEqual(
      entries.map((one) => [one.n, actionOf(one)]),
      [['01', null], ['02', null], ['03', 'failed'], ['04', null], ['05', null], ['06', null], ['07', null], ['08', null]],
    );
    assert.equal(actionOf({ ...entry('07'), phase: 'merging' }), null);
    assert.equal(actionOf({ ...entry('07'), question: { key: 'q', title: 'Which?', actions: [] } }), 'question');
  });

  test('a drag is one of the owner\'s own actions (build, stop, try again), or it is refused and says why', () => {
    assert.deepEqual(boardMove(entry('04'), 'progress'), { do: 'build' });
    // (a plan nobody agreed builds like any other)
    assert.deepEqual(boardMove(entry('05'), 'progress'), { do: 'build' });
    // (one that waits for another is built when ready: queued, and started by itself; asked twice, it says so)
    assert.deepEqual(boardMove(entry('06'), 'progress'), { do: 'build' });
    assert.deepEqual(boardMove({ ...entry('06'), slice: { ...entry('06').slice, queued: true } }, 'progress'), { no: 'Already queued: it starts by itself when Prompts is in.' });
    assert.deepEqual(boardMove(entry('07'), 'todo'), { do: 'stop' });
    assert.deepEqual(boardMove(entry('03'), 'progress'), { do: 'retry' });
    for (const to of ['done', 'failed', 'todo'] as const) {
      assert.deepEqual(boardMove({ ...entry('07'), phase: 'merging' }, to), { no: 'It is being merged now: it moves to Done when that finishes.' });
    }
    assert.deepEqual(boardMove(entry('04'), 'todo'), { no: null }, 'put back where it was: nothing to say');
    for (const [n, to] of [['07', 'done'], ['04', 'done'], ['04', 'failed'], ['01', 'todo'], ['03', 'todo']] as const) {
      const move = boardMove(entry(n), to);
      assert.ok('no' in move && move.no, `${n} → ${to} is refused, with why`);
    }
  });

  test('the canvas: a milestone a band, its slices left to right by what they wait for; a folded one and one not planned yet are one line each', () => {
    const one = (file: string, needs: string[] = []) => ({ ...slices[3], specPath: file, specFile: file, needs });
    const m1 = milestone({ id: 'A', slices: [one('a'), one('b', ['a']), one('c', ['a', 'b']), one('d')] });
    const m2 = milestone({ id: 'B', slices: [one('e')] });
    const { bands, at } = mapLayout([m1, m2]);
    assert.deepEqual(['a', 'b', 'c', 'd'].map((id) => (at.get(id) as { x: number }).x), [20, 286, 552, 20]);
    assert.ok((at.get('a') as { y: number }).y < (at.get('d') as { y: number }).y, 'two that need nothing: one under the other');
    assert.deepEqual(bands.map((band) => [band.id, band.kind]), [['A', 'open'], ['B', 'open']]);
    assert.ok(bands[1].y >= bands[0].y + bands[0].h, 'the next milestone is under the last');
    // Folded: one line, as wide as every other line, none of its slices placed; what is under it moves up
    const m3 = milestone({ id: 'C', slices: [] });
    const m4 = milestone({ id: 'D', slices: [] });
    const folded = mapLayout([m1, m2, m3, m4], new Set(['A']));
    assert.deepEqual(folded.bands.map((band) => [band.id, band.kind, band.w, band.h]), [['A', 'folded', 782, 46], ['B', 'open', 782, bands[1].h], ['C', 'line', 782, 46], ['D', 'line', 782, 46]]);
    assert.deepEqual([...folded.at.keys()], ['e']);
    assert.ok(folded.bands[1].y < bands[1].y, 'the milestone under a folded one is nearer the top');
    // (lines sit close together; an open milestone has more room around it)
    const gaps = folded.bands.slice(1).map((band, index) => band.y - (folded.bands[index].y + folded.bands[index].h));
    assert.deepEqual(gaps, [28, 28, 12]);
    // A milestone with no slices is a line whether or not it is said to be folded; an open one is never narrower than a line
    assert.deepEqual(mapLayout([m3], new Set()).bands.map((band) => band.kind), ['line']);
    assert.ok(bands.every((band) => band.w >= 782));
    // Folding changes no slice's place inside its own milestone
    assert.deepEqual(folded.at.get('e'), at.get('e'));
  });

  test('the arrows go around the boxes, never over one (the owner, 2026-11-30): out at the right edge, through the gaps between columns and rows, in at the left edge; arrows that share a gap are apart', () => {
    const one = (file: string, needs: string[] = []) => ({ ...slices[3], specPath: file, specFile: file, title: file, needs });
    // A real-shaped milestone: twelve slices in five columns, with arrows to the next column and long ones that skip columns
    const real = milestone({
      id: 'A',
      slices: [
        one('01'), one('02', ['01', '04']), one('03', ['02']), one('04'), one('05', ['02']), one('06', ['03', '05', '01', '08']),
        one('07', ['06', '12', '11', '01', '10']), one('08'), one('09', ['08']), one('10', ['01']), one('11'), one('12', ['03', '05', '04']),
      ],
    });
    // (and under it: a milestone that needs a slice of the first, and one with a loop in what needs what)
    const other = milestone({ id: 'B', slices: [one('b1', ['07', '01']), one('b2', ['b1'])] });
    const loop = milestone({ id: 'C', slices: [one('c1', ['c3']), one('c2', ['c1']), one('c3', ['c2']), one('c4', ['c4x']), one('c5', ['c2', 'c1'])] });
    const check = (milestones: PlanMilestone[], folded: string[] = []) => {
      const places = mapLayout(milestones, new Set(folded));
      const routes = mapRoutes(milestones, places);
      const bandOf = (id: string) => places.bands.find((band) => milestones.find((m) => m.id === band.id)?.slices.some((slice) => slice.specPath === id)) as (typeof places.bands)[number];
      const boxes = [...places.at.entries()].map(([id, at]) => ({ id, x: bandOf(id).x + at.x, y: bandOf(id).y + at.y, w: 210, h: 90 }));
      const box = (id: string) => boxes.find((candidate) => candidate.id === id) as (typeof boxes)[number];
      const runs = routes.flatMap((route) => route.points.slice(1).map((point, index) => ({ route, a: route.points[index], b: point })));
      for (const route of routes) {
        const [from, to, first, last] = [box(route.from), box(route.to), route.points[0], route.points.at(-1) as { x: number; y: number }];
        // Out at the right edge, in at the left, each within its box's height; out to the right and in from the left
        assert.deepEqual([first.x, last.x], [from.x + from.w, to.x], route.id);
        assert.ok(first.y > from.y + 10 && first.y < from.y + from.h - 10 && last.y > to.y + 10 && last.y < to.y + to.h - 10, `${route.id}: its ends are on its boxes' sides`);
        assert.ok(route.points[1].x > first.x && (route.points.at(-2) as { x: number }).x < last.x && last.x - (route.points.at(-2) as { x: number }).x >= 16, `${route.id}: room for its head`);
      }
      for (const { route, a, b } of runs) {
        assert.ok(a.x === b.x || a.y === b.y, `${route.id}: every run is straight across or straight down`);
        assert.ok(a.x !== b.x || a.y !== b.y, `${route.id}: no run of no length`);
        // THE rule: no run is over, or within 2px of, any box but the arrow's own two; and it only touches those at its ends
        for (const other of boxes) {
          const own = other.id === route.from || other.id === route.to;
          assert.equal(crosses(a, b, other, own ? -0.5 : 2), false, `${route.id} passes over ${other.id}: ${JSON.stringify([a, b])} over ${JSON.stringify(other)}`);
        }
      }
      // Two arrows never lie on top of one another along a gap: each has a place of its own in it
      for (const [index, one] of runs.entries()) {
        for (const two of runs.slice(index + 1)) {
          if (one.route === two.route) {
            continue;
          }
          const along = one.a.x === one.b.x && two.a.x === two.b.x && one.a.x === two.a.x ? 'y' : one.a.y === one.b.y && two.a.y === two.b.y && one.a.y === two.a.y ? 'x' : null;
          if (along) {
            const overlap = Math.min(Math.max(one.a[along], one.b[along]), Math.max(two.a[along], two.b[along])) - Math.max(Math.min(one.a[along], one.b[along]), Math.min(two.a[along], two.b[along]));
            assert.ok(overlap <= 0, `${one.route.id} and ${two.route.id} lie on one another`);
          }
        }
      }
      return { places, routes, box, bandOf };
    };
    const { routes, places, box } = check([real]);
    assert.equal(routes.length, 18, 'an arrow for each slice a slice needs');
    // (inside its milestone an arrow stays under the heading, and inside the milestone's box)
    const band = places.bands[0];
    assert.ok(routes.every((route) => route.points.every((point) => point.y > band.y + 46 + 2 && point.y < band.y + band.h - 2 && point.x > band.x && point.x < band.x + band.w)));
    // To the next column, in one row: straight across, or down the one gap between the two columns and across
    const next = routes.find((route) => route.id === '02->03') as (typeof routes)[number];
    assert.ok(next.points.length <= 4 && next.points.every((point) => point.x >= box('02').x + 210 && point.x <= box('03').x));
    // A long one (01 → 07, four columns on) is not a line across: it turns through the gaps, and passes no box (above)
    const long = routes.find((route) => route.id === '01->07') as (typeof routes)[number];
    assert.ok(long.points.length >= 4, JSON.stringify(long.points));
    // Other shapes of plan: another milestone's slice needed (the arrow leaves one milestone and enters the other, over
    // no slice), a loop in what needs what, a slice needed that is not on the plan, and a folded milestone (no arrows)
    assert.equal(check([real, other, loop]).routes.length, 18 + 3 + 5);
    assert.deepEqual(check([real, other, loop], ['A']).routes.map((route) => route.id).filter((id) => /0\d|1\d/.test(id)), [], 'none into or out of a milestone on one line');
    assert.equal(check([milestone({ id: 'A', slices: [one('a'), one('b', ['a']), one('c', ['a', 'b']), one('d')] })]).routes.length, 3);
    // The line the canvas draws is those corners, rounded inside each corner
    assert.equal(pathOf([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 40 }, { x: 60, y: 40 }]), 'M 0 0 L 14 0 Q 20 0 20 6 L 20 34 Q 20 40 26 40 L 60 40');
    assert.equal(pathOf([{ x: 0, y: 5 }, { x: 60, y: 5 }]), 'M 0 5 L 60 5');
  });

  test('a milestone\'s heading on the canvas is two controls: an arrow that folds a finished one to a line, and its name; a line says Done and how many, or Not planned yet', () => {
    const one = (file: string) => ({ ...slices[3], specPath: file, specFile: file, needs: [], checked: true, record: record('done') as never });
    const done = milestone({ id: 'a-pose-character-pipeline-rest-angle-rigging-migration', tag: 'M5', title: 'A-Pose', slices: [one('a'), one('b')] });
    const box = (kind: 'open' | 'folded' | 'line', folds: boolean, m = done) => renderToStaticMarkup(<MilestoneBox data={{ milestone: m, current: false, kind, folds }} width={782} height={46} />);
    assert.equal(
      box('folded', true),
      '<div class="k-map-ms k-map-ms-line" style="width:782px;height:46px"><div class="k-map-msh"><button type="button" class="k-map-fold" aria-expanded="false" aria-label="Show its slices" title="Show its slices"><svg class="k-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6"></path></svg></button><button type="button" class="k-map-name" title="Open A-Pose"><span class="k-map-id">M5</span><b>A-Pose</b></button><span class="k-map-prog"><span class="k-map-dot k-map-dot-done" aria-hidden="true"></span>Done · 2 slices</span></div></div>',
    );
    // Unfolded: the arrow folds it again, and its bar is back
    assert.match(box('open', true), /^<div class="k-map-ms" [^>]*><div class="k-map-msh"><button type="button" class="k-map-fold" aria-expanded="true" aria-label="Fold it to one line".*<span class="k-map-track"><i style="width:100%"><\/i><\/span>2 \/ 2<\/span>/);
    // One under way has no arrow; one not planned yet is a line that says so
    assert.match(box('open', false), /<div class="k-map-msh"><span class="k-map-nofold"><\/span><button type="button" class="k-map-name"/);
    assert.match(box('line', false, milestone({ id: 'voices', tag: 'M12', title: 'Voices', slices: [] })), /k-map-ms-line.*<span class="k-map-nofold"><\/span>.*<span class="k-map-id">M12<\/span><b>Voices<\/b><\/button><span class="k-map-prog">Not planned yet<\/span>/);
    assert.doesNotMatch(box('folded', true), /a-pose-character-pipeline/, 'its long id is nowhere on it');
  });

  test('the Roadmap opens at 100% on the milestone under way: what is above it stays in view when both fit, else it starts under the window\'s top', () => {
    const one = (file: string, done: boolean) => ({ ...slices[3], specPath: file, specFile: file, needs: [], checked: done, record: done ? (record('done') as never) : null });
    const done1 = milestone({ id: 'A', slices: [one('a', true)] });
    const done2 = milestone({ id: 'B', slices: [one('b', true)] });
    const now = milestone({ id: 'C', slices: [one('c', true), one('d', false)] });
    const later = milestone({ id: 'D', slices: [] });
    const all = [done1, done2, now, later];
    const shown = entriesOf({ ...plan(), milestones: all } as Plan);
    assert.equal(openedOn(all, shown)?.id, 'C');
    // (every slice in: the next to plan; nothing left at all: the last)
    assert.equal(openedOn([done1, later], shown)?.id, 'D');
    assert.equal(openedOn([done1, done2], shown)?.id, 'B');
    const { bands } = mapLayout(all, new Set(['A', 'B']));
    const c = bands[2];
    assert.deepEqual(readingAt(bands, 'C', 900), { x: 28, y: 20, zoom: 1 }, 'the folded lines above it are in view');
    assert.deepEqual(readingAt(bands, 'C', c.h + 60), { x: 28, y: 20 - c.y, zoom: 1 }, 'a short window: it starts just under the top');
    assert.deepEqual(readingAt(bands, 'nowhere', 900), { x: 28, y: 20, zoom: 1 });
  });

  test('Needs you: one card each, the stuck first, then a usage limit that stopped work, then questions; each with buttons that name what they do', () => {
    const asked: string[] = [];
    const act = { fix: (p: string) => void asked.push(`fix ${p}`), retry: (p: string) => void asked.push(`retry ${p}`), open: noop };
    const limit = limitRow({ runnerKind: 'claude', tool: 'Claude Code', agents: ['Lead', 'Coder'], sessions: ['s1', 's2'], resetsAt: new Date(2026, 10, 20, 19, 30).getTime() }, { carryOnLimit: (kind) => void asked.push(`carry on ${kind}`), openUsage: () => void asked.push('usage') }, NOW);
    const question = { key: 'need:c9:q1', status: 'needs' as const, title: 'Lead asks', meta: 'Which colour?', actions: [{ label: 'Blue', run: noop }] };
    const list = homeActions(entries, [question, limit], act);
    assert.deepEqual(list.map((action) => [action.kind, action.where, action.title]), [['failed', 'v1 · 03', 'Scrapbook grid'], ['limit', 'AI tool', 'Claude Code is out of usage'], ['question', 'Chat', 'Lead asks']]);
    // A failure: never a bare Retry. Lead looks first; trying again is named
    assert.deepEqual(list[0].buttons.map((button) => button.label), ['Fix it with Lead', 'Try again']);
    list[0].buttons.forEach((button) => button.run());
    // A usage limit: which tool, who stopped, when it starts again, and what Relay does then
    assert.equal(list[1].why, 'Lead and Coder stopped part-way, with nothing else to run on. Its usage starts again at 19:30: Relay carries on by itself then.');
    assert.deepEqual(list[1].buttons.map((button) => button.label), ['Carry on now', 'See usage']);
    list[1].buttons.forEach((button) => button.run());
    assert.deepEqual(asked, ['fix .relay/milestones/v1/03-grid.md', 'retry .relay/milestones/v1/03-grid.md', 'carry on claude', 'usage']);
    // (a tool that does not say when: said, and left to the owner)
    assert.equal(limitRow({ runnerKind: 'agy', tool: 'Antigravity', agents: ['Coder'], sessions: ['s3'], resetsAt: null }, {}, NOW).meta, 'Coder stopped part-way, with nothing else to run on. Antigravity does not say when its usage starts again: carry on when it is back.');
    assert.equal(startsAgain(new Date(2026, 10, 24, 9, 5).getTime(), NOW), 'on Tuesday at 09:05');
    const html = renderToStaticMarkup(<ActionCards actions={list} />);
    assert.match(html, /<article class="k-acard k-act k-act-limit" aria-label="Usage limit: Claude Code is out of usage"><div class="k-acard-head"><span class="k-actpill k-act-limit">Usage limit<\/span>/);
    assert.doesNotMatch(html, /Plan to agree|Ready to approve|Approve|Agree the plan|Ask for changes/);
  });
});

suite('Release is the last step, and pull requests (docs/plans/relay-core.md, rule 7 and decision 6)', () => {
  const done = slices.map((one) => ({ ...one, record: record('done', { mergedAt: NOW - 30 * MIN, updatedAt: NOW - 30 * MIN }) as never }));
  const release = (more: Partial<NonNullable<PlanMilestone['release']>> = {}): NonNullable<PlanMilestone['release']> => ({ state: 'ready', version: null, notes: '# M5 · Foundation\n\n## New\n- The sum of two numbers is shown.\n\n## Fixed\n- Totals round to two places.', runs: 'Runs npm run release in the project\'s folder. It can push to GitHub.', notYet: false, found: null, safe: null, already: null, output: null, releasedAt: null, ...more });
  const finished = (more: Partial<NonNullable<PlanMilestone['release']>> = {}) => milestone({ tag: 'M5', slices: done, record: null, release: release(more) });
  const calls: string[] = [];
  const more = { retry: noop, retryMilestone: noop, commitFirst: noop, release: (id: string) => void calls.push(`release ${id}`), releaseNotYet: (id: string) => void calls.push(`not yet ${id}`), fixRelease: (id: string) => void calls.push(`fix ${id}`) };
  const cards = (m: PlanMilestone) => {
    const { entries: drawn, others } = feedOf(plan(m), undefined, new Proxy({}, { get: () => noop }) as never, more);
    return homeActions(drawn, others, { retry: noop, open: noop });
  };

  test('a milestone whose every slice is merged is ready to release: one card, "Release", with its notes folded, what will run in one plain line, and Release or Not yet', () => {
    const ready = finished();
    assert.deepEqual(needsOf(plan(ready), undefined).map((need) => [need.key, need.why]), [['release:v1', 'release']]);
    assert.deepEqual(needKinds(needsOf(plan(ready), undefined)), { failed: 0, question: 0, limit: 0, release: 1 });
    const [card] = cards(ready);
    assert.deepEqual([card.key, card.kind, card.where, card.title, card.why, card.buttons.map((button) => button.label)], ['release:v1', 'release', 'Milestone', 'M5 · Foundation is ready to release', 'Runs npm run release in the project\'s folder. It can push to GitHub.', ['Release', 'Not yet']]);
    card.buttons.forEach((button) => button.run());
    assert.deepEqual(calls.splice(0), ['release v1', 'not yet v1']);
    const html = renderToStaticMarkup(<ActionCards actions={[card]} />);
    assert.match(html, /<article class="k-acard k-act k-act-release" aria-label="Release: M5 · Foundation is ready to release"><div class="k-acard-head"><span class="k-actpill k-act-release">Release<\/span><span class="k-acard-where">Milestone<\/span><\/div>/);
    assert.match(html, /<p class="k-acard-why">Runs npm run release in the project&#x27;s folder\. It can push to GitHub\.<\/p><details class="k-fold"><summary><b>Release notes<\/b><\/summary>.*<h2[^>]*>New<\/h2>.*The sum of two numbers is shown\..*<\/details><div class="k-acard-do"><button type="button" class="k-btn k-btn-primary k-btn-sm">Release<\/button><button type="button" class="k-btn k-btn-sm">Not yet<\/button><\/div>/);
    // A tagged release says the version it would be
    assert.equal(cards(finished({ version: 'v1.4.0', runs: 'Tags v1.4.0 and pushes main and the tag to GitHub.' }))[0].why, 'It would be v1.4.0. Tags v1.4.0 and pushes main and the tag to GitHub.');
    // Not before its last slice is merged, and never once it is released or put off
    assert.deepEqual([cards(milestone({ release: null })).filter((one) => one.kind === 'release'), cards(finished({ notYet: true })), cards(finished({ state: 'released', version: 'v1.4.0', releasedAt: NOW - 120 * MIN })), cards(finished({ state: 'releasing' }))], [[], [], [], []]);
  });

  test('how a milestone\'s release stands is one word on every screen: Ready to release, Releasing, Released with its version, Release failed', () => {
    const said = (m: PlanMilestone) => [milestoneStanding(m), milestoneLine(m, entriesOf(plan(m)), NOW)];
    assert.deepEqual(said(finished()), [{ word: 'Ready to release', tone: 'needs' }, 'Ready to release']);
    assert.deepEqual(said(finished({ notYet: true })), [{ word: 'Ready to release', tone: 'quiet' }, 'Ready to release']);
    assert.deepEqual(said(finished({ state: 'releasing' })), [{ word: 'Releasing', tone: 'work' }, 'Releasing']);
    assert.deepEqual(said(finished({ state: 'released', version: 'v1.4.0', releasedAt: NOW - 120 * MIN })), [{ word: 'Released v1.4.0', tone: 'done' }, 'Released v1.4.0 · 2h ago']);
    assert.deepEqual(said(finished({ state: 'failed' })), [{ word: 'Release failed', tone: 'bad' }, 'Release failed']);
    // (a milestone with a slice still to come is never any of these, whatever an old release of it says)
    assert.equal(milestoneStanding(milestone({ release: release({ state: 'released', version: 'v1.3.0' }) })).word, 'Being built');
    // The Roadmap's folded line says it too
    assert.match(renderToStaticMarkup(<MilestoneBox data={{ milestone: finished({ state: 'released', version: 'v1.4.0' }), current: false, kind: 'folded', folds: true }} />), /Released v1\.4\.0 · 8 slices/);
  });

  test('the milestone\'s page: Ready to release with what will run, its notes and Release; "Not yet" keeps it there, quietly; Released says its version and when', () => {
    const page = (m: PlanMilestone) => renderToStaticMarkup(<MilestonePage milestone={m} entries={entriesOf(plan(m))} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={more} onSlice={noop} now={NOW} />);
    assert.match(page(finished()), /<span class="k-chip k-chip-accent k-chip-release">Ready to release<\/span>.*<section class="k-box k-box-release" aria-label="Its release"><h3>Ready to release<\/h3><p class="rl-muted">Runs npm run release in the project&#x27;s folder\. It can push to GitHub\.<\/p><details class="k-fold"><summary><b>Release notes<\/b><\/summary>.*<\/details><div class="k-line"><button type="button" class="k-btn k-btn-primary">Release<\/button><button type="button" class="k-btn">Not yet<\/button><\/div><\/section>/);
    const quiet = page(finished({ notYet: true }));
    assert.match(quiet, /<section class="k-box" aria-label="Its release"><h3>Ready to release<\/h3>.*<button type="button" class="k-btn k-btn-primary">Release<\/button><\/div><\/section>/);
    assert.doesNotMatch(quiet, />Not yet</);
    assert.match(page(finished({ state: 'released', version: 'v1.4.0', releasedAt: NOW - 120 * MIN })), /<span class="k-chip k-chip-accent k-chip-done">Released v1\.4\.0<\/span>.*<section class="k-box" aria-label="Its release"><div class="k-line">.*<b>Released v1\.4\.0<\/b><span class="k-hint">2h ago<\/span><\/div><details class="k-fold">/);
    assert.doesNotMatch(page(milestone()), /Its release/);
  });

  test('a release that failed: what Lead found and what was already done, with buttons that name what they do; never a bare Retry, and no trying again where it is not safe', () => {
    const failed = finished({ state: 'failed', version: 'v1.4.0', found: 'The remote refused the push: this computer is not signed in.', safe: false, already: 'The tag v1.4.0 was made here, but is not on GitHub.', output: 'remote: Permission denied' });
    const [card] = cards(failed);
    assert.deepEqual([card.kind, card.word, card.title, card.why, card.buttons.map((button) => button.label)], ['release', 'Release failed', 'The release of M5 · Foundation failed', 'The remote refused the push: this computer is not signed in. The tag v1.4.0 was made here, but is not on GitHub.', ['Ask Lead to fix the release', 'Not yet']]);
    card.buttons.forEach((button) => button.run());
    assert.deepEqual(calls.splice(0), ['fix v1', 'not yet v1']);
    // Safe to try again (or not known): trying again is offered, by name
    assert.deepEqual(cards(finished({ state: 'failed', found: 'The network dropped.', safe: true }))[0].buttons.map((button) => button.label), ['Try the release again', 'Ask Lead to fix the release', 'Not yet']);
    const html = renderToStaticMarkup(<ActionCards actions={[card]} />) + renderToStaticMarkup(<MilestonePage milestone={failed} entries={entriesOf(plan(failed))} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={more} onSlice={noop} now={NOW} />);
    assert.match(html, /<span class="k-actpill k-act-release">Release failed<\/span>/);
    assert.match(html, /<section class="k-box k-box-bad" aria-label="Its release"><h3>The release failed<\/h3><p>The remote refused the push: this computer is not signed in\.<\/p><p class="rl-muted">The tag v1\.4\.0 was made here, but is not on GitHub\.<\/p><details class="k-fold"><summary><b>The output<\/b>.*<pre class="rl-out">remote: Permission denied<\/pre><\/details><div class="k-line"><button type="button" class="k-btn k-btn-primary">Ask Lead to fix the release<\/button><\/div><\/section>/);
    assert.doesNotMatch(html, />Retry<|>Try again</);
  });

  test('pull-request mode: a slice whose pull request is open says so and waits on nobody; closed without being merged, it offers Build it again or Drop the slice', () => {
    const put = slice('11-pr.md', 'Export', 'Merging', { record: record('merging', { pullRequest: { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'open' } }) as never });
    const open = entriesOf(plan(milestone({ slices: [put] })))[0];
    assert.deepEqual([standingOf(open), open.group, boardColumnOf(open), needsOf(plan(milestone({ slices: [put] })), undefined)], [{ word: 'Pull request open', tone: 'work' }, 'active', 'progress', []]);
    assert.match(renderToStaticMarkup(<SlicePage bridge={bridge} entry={open} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />), /<span class="k-chip k-chip-work">Pull request open<\/span>.*class="k-disc" aria-expanded="false">.*More details/);
    const closed = slice('11-pr.md', 'Export', 'Failed', { record: record('failed', { reason: 'its pull request #7 was closed without being merged', retry: 'build', pullRequest: { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'closed' }, failure: { owner: 'closed', branch: null, again: '', output: null, tried: [] } }) as never });
    const entry = entriesOf(plan(milestone({ slices: [closed] })))[0];
    const asked: string[] = [];
    const [card] = homeActions([entry], [], { retry: (p) => void asked.push(`build ${p}`), drop: (p) => void asked.push(`drop ${p}`), open: noop });
    assert.deepEqual([card.kind, card.word, card.why, card.buttons.map((button) => button.label)], ['failed', 'Pull request closed', 'Its pull request #7 was closed without being merged.', ['Build it again', 'Drop the slice']]);
    card.buttons.forEach((button) => button.run());
    assert.deepEqual(asked, ['build .relay/milestones/v1/11-pr.md', 'drop .relay/milestones/v1/11-pr.md']);
    const page = renderToStaticMarkup(<SlicePage bridge={bridge} entry={entry} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.match(page, /<h3>Its pull request #7 was closed without being merged\.<\/h3>.*<button type="button" class="k-btn k-btn-primary">Build it again<\/button><button type="button" class="k-btn">Drop the slice<\/button>/);
    assert.doesNotMatch(page, />Try again<|Fix it with Lead/);
  });
});

suite('A project\'s Home, Home across projects, and the switcher (the owner, 2026-11-27)', () => {
  test('where the milestone under way stands, in one line, from the same entries as the Board', () => {
    // (what the owner has to do in it is a question or a failure: there is no plan to agree and nothing to review)
    assert.deepEqual(countOf(entries), { total: 8, done: 1, working: 2, question: 0, failed: 1 });
    const line = projectLine([milestone()], entries);
    assert.equal(line.milestone?.id, 'v1');
    assert.equal(line.text, 'is under way: 1 of 8 slices in, 2 being built and 1 failed.');
    assert.equal(milestoneLine(milestone(), entries, NOW), '1 of 8 in · 2 being built · 1 failed');
    // Every slice in: said so, with how many; no milestone under way
    const done = milestone({ slices: [slices[0]] });
    assert.equal(milestoneNow([done]), undefined);
    assert.equal(projectLine([done], entriesOf(plan(done))).text, 'Every planned slice is in: 1 of 1 across 1 milestone. Nothing is being built.');
    assert.equal(milestoneLine(done, entriesOf(plan(done)), NOW), 'Done · 2h ago');
    // A milestone with no slices yet, or being planned
    assert.equal(milestoneLine(milestone({ slices: [], canPlan: true }), [], NOW), 'Not planned yet');
    assert.equal(milestoneLine(milestone({ slices: [], planning: 'chat-9' }), [], NOW), 'Lead is planning it');
    assert.equal(projectLine([milestone({ slices: [], canPlan: true })], []).text, 'is next, and not planned yet.');
    assert.equal(projectLine([], []).text, 'No roadmap yet.');
    // While Relay moves the project to its new core, the line says so (the one sentence, `movingSaid`), in place of "nothing is being built"
    const moving = 'Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far';
    assert.equal(projectLine([done], entriesOf(plan(done)), { needs: 0, chats: 0, moving }).text, `Every planned slice is in: 1 of 1 across 1 milestone. ${moving}.`);
    assert.equal(projectLine([milestone()], entries, { needs: 0, chats: 0, moving }).text, `is under way: 1 of 8 slices in, 2 being built and 1 failed. ${moving}.`);
    // On Home, with nothing needing the owner and nothing at work, the line says so once (Home then shows no empty parts)
    assert.equal(projectLine([done], entriesOf(plan(done)), { needs: 0, chats: 0 }).text, 'Every planned slice is in: 1 of 1 across 1 milestone. Nothing needs you, and nothing is being built.');
    assert.equal(projectLine([done], entriesOf(plan(done)), { needs: 1, chats: 0 }).text, 'Every planned slice is in: 1 of 1 across 1 milestone. Nothing is being built.');
  });

  test('a milestone\'s bar has a square per slice, in the colour of where it stands; what was done counts for a week', () => {
    assert.deepEqual(entries.map(cellOf), ['done', 'work', 'failed', 'quiet', 'quiet', 'quiet', 'work', 'quiet']);
    assert.deepEqual(doneThisWeek(entries, NOW).map((one) => one.n), ['01']);
    assert.deepEqual(doneThisWeek(entries, NOW + 8 * 24 * 60 * MIN), [], 'older than a week: not on the Project page');
  });

  /** The Project page as the shell draws it, with a stand-in for the conversation (the chat itself is tested with the chats). */
  const page = (more: Partial<Parameters<typeof ProjectPage>[0]> = {}) => (
    <ProjectPage
      project={{ id: 'abc', name: 'wan-editor', root: '/Users/someone/Development/wan-editor' }}
      milestones={[milestone()]}
      entries={entries}
      actions={homeActions(entries, [], { retry: noop, open: noop })}
      chats={[]}
      product={{ state: 'running', url: 'http://127.0.0.1:8765/' }}
      lead="Lead"
      conversation={<div className="rl-chat">the chat</div>}
      now={NOW}
      onEarlier={noop}
      onSlice={noop}
      onChat={noop}
      onMilestone={noop}
      onRoadmap={noop}
      onBoard={noop}
      onRun={noop}
      {...more}
    />
  );

  test('the Project page (Approach B): centered conversation with Lead beside a slim context strip showing Needs you, Building now, and Open more…', () => {
    const html = renderToStaticMarkup(page());
    // No legacy header banner on Lead: top command bar is in the shell
    assert.doesNotMatch(html, /k-proj-head|~\/Development\/wan-editor|Product/);
    // Left: the conversation, headed by who it is with and "Earlier chats"; right: the slim context strip
    assert.match(html, /^<div class="k-proj"><div class="k-proj-body"><section class="k-conv" aria-label="The conversation with Lead"><div class="k-conv-head"><span class="k-av" aria-hidden="true">L<\/span><b>Lead<\/b><span class="k-conv-sub">· the project’s one conversation<\/span><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-quiet k-btn-sm">Earlier chats<\/button><\/div><div class="rl-chat">the chat<\/div><\/section><aside class="k-side" aria-label="Where the project is">/);
    // While Relay moves the project to its new core, the status banner appears quietly in the conversation column
    const moving = renderToStaticMarkup(page({ core: { on: false, switching: true, main: null, baseline: { state: 'none', running: true, doing: { step: 'test', since: NOW - 70_000 }, recipe: null, at: null, tookMs: null, commit: null, tail: null, missing: [], hooks: [] }, need: null, outside: [] } }));
    assert.match(moving, /<div class="k-conv-note" role="status">.*Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far\.<\/div>/);
    // Right strip: ONLY Needs you and Building now (one line each, 2px progress line under active builds) plus Open more…
    assert.deepEqual([...html.matchAll(/<section class="k-st-sec" aria-label="([^"]+)">/g)].map((match) => match[1]), ['Needs you', 'Building now']);
    assert.match(html, /<h2 class="k-st-head">Needs you<span class="k-st-n k-st-needs">1<\/span><\/h2>/);
    assert.match(html, /<h2 class="k-st-head">Building now<span class="k-st-n">2<\/span><button type="button" class="k-st-link">Board →<\/button><\/h2>/);
    assert.match(html, /<span class="k-st-t"><b>v1 · 02<\/b>Job queue<\/span>.*<span class="k-st-pl" aria-hidden="true"><i style="width:/);
    assert.match(html, /<button type="button" class="k-disc" aria-expanded="false">.*<span>Open more…<\/span><\/button>/);
    // Secondary sections stay behind Open more… by default
    assert.doesNotMatch(html, /Done this week|Milestones|Up next|New chat|Merged as/);
  });

  test('whether the product runs is said in a word on the Project page’s top line; the whole of it is on Run', () => {
    assert.deepEqual(runSaid({ state: 'running', url: 'http://localhost:3000/' }), { tone: 'done', word: 'Running', url: 'localhost:3000' });
    assert.deepEqual([runSaid({ state: 'starting', url: null }), runSaid({ state: 'stopping', url: null }), runSaid({ state: 'failed', url: null })], [{ tone: 'work', word: 'Starting' }, { tone: 'work', word: 'Stopping' }, { tone: 'bad', word: 'Could not start' }]);
    assert.deepEqual([runSaid({ state: 'stopped', url: null }), runSaid(undefined)], [{ tone: 'quiet', word: 'Not running' }, { tone: 'quiet', word: 'Not running' }]);
  });

  test('Done in the last 7 days constant stays at five and narrow mobile Lead shows the 40px status bar trigger', () => {
    assert.equal(DONE_SHOWN, 5);
    const mobile = renderToStaticMarkup(page({ narrow: true }));
    assert.match(mobile, /^<div class="k-proj k-proj-narrow">/);
    assert.match(mobile, /<button type="button" class="k-ctx-line" aria-haspopup="dialog" aria-expanded="false"><b>1 need you<\/b><span class="k-ctx-sep" aria-hidden="true">·<\/span><span class="k-spin" aria-hidden="true"><\/span><span>2 being built<\/span>/);
  });

  test('a quiet Project page shows only the quiet message plus Open more…; withCode formats backticks; empty roadmap stays in the strip', () => {
    const done = milestone({ slices: [slices[0], slice('09-revert.md', 'Revert Core backend', 'Done', { reverts: slices[0].specPath, record: record('done') as never })] });
    const all = entriesOf(plan(done));
    const html = renderToStaticMarkup(page({ milestones: [done], entries: all, actions: [], product: undefined }));
    assert.match(html, /<p class="k-st-quiet">Nothing needs you, and nothing is being built\.<\/p>/);
    assert.deepEqual([...html.matchAll(/<section class="k-st-sec" aria-label="([^"]+)">/g)].map((match) => match[1]), [], 'no empty active/needs sections');
    // (what is in backticks in a sentence is shown as code)
    assert.match(renderToStaticMarkup(<>{withCode('Adds the `Ans` key and `Copy`.')}</>), /^Adds the <code class="k-code">Ans<\/code> key and <code class="k-code">Copy<\/code>\.$/);
    // With no roadmap, the empty roadmap message renders cleanly inside the strip alongside Open more…
    const none = renderToStaticMarkup(page({ milestones: [], entries: [], actions: [], empty: <div className="k-box">This project has no roadmap yet.</div> }));
    assert.match(none, /<aside class="k-side" aria-label="Where the project is"><div class="k-box">This project has no roadmap yet\.<\/div>/);
    assert.match(none, /Open more…/);
  });

  test('a project\'s square has two letters that tell projects apart; ⌘ and a digit picks a project', () => {
    assert.deepEqual(['relay-sandbox', 'relay-sandbox-notes', 'relay-sandbox-habits', 'argus', 'wan editor'].map(initialsOf), ['RS', 'RN', 'RH', 'AR', 'WE']);
    const row = (id: string) => ({ id, name: id, root: `/p/${id}`, up: true, needs: 0, working: 0, problem: null });
    const now = { shown: 'a', project: 'a', projects: [row('a'), row('b'), row('c')] };
    assert.deepEqual(['0', '1', '3', '4', 'k'].map((key) => switchKey(key, now)), ['all', 'a', 'c', undefined, undefined]);
    assert.equal(switchKey('0', { ...now, projects: [row('a')] }), undefined, 'one project: no All projects');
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

  test('Settings › Tests: the full run against its budget with its bar, when it was last timed and with what, the budget, and the effort switch', () => {
    const html = renderToStaticMarkup(<TestsTab bridge={bridge} now={NOW} initial={{ last: { id: 't', project: '/w', command: 'node --test notes/', startedAt: NOW - 120 * MIN, endedAt: NOW - 120 * MIN + 100_000, passed: 42, failed: 0, slowest: [] }, budgetMinutes: 3, command: 'node --test notes/', over: false, effortFollowsSize: true }} />);
    assert.match(html, /<b>Test command<\/b><span>Runs before each slice merges: node --test notes\/<\/span><\/div><div class="k-line"><code class="k-code">node --test notes\/<\/code><button type="button" class="k-btn k-btn-sm">Change<\/button><\/div>/);
    assert.match(html, /<b>Full test run: 1 min 40 s of 3 min<\/b><span>Timed by Relay when nothing is being built, at most once a day and after each milestone is done\. Last timed 2h ago, with node --test notes\/: 42 passed\.<\/span>/);
    assert.match(html, /<span class="k-bar" role="img" aria-label="1 min 40 s of 3 min" title="1 min 40 s of 3 min"><i style="width:56%"><\/i><\/span>/);
    assert.match(html, /<b>Time budget for the full run<\/b>/);
    assert.match(html, /<b>Effort follows the check’s size<\/b>.*?role="switch" class="k-switch" aria-checked="true"/);
    // BarActions forwards disabled to overflow menu items
    const barHtml = renderToStaticMarkup(<BarActions actions={[{ label: 'Save', primary: true, run: noop }, { label: 'Edit', run: noop }, { label: 'Delete', danger: true, disabled: true, run: noop }]} />);
    assert.match(barHtml, /role="menuitem" class="k-menu-item k-menu-danger" disabled="">Delete<\/button>/);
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

suite("Relay's window draws only what changed (docs/plans/performance.md, item 11)", () => {
  test('the time is read by the pages that print it, from one clock: the window itself holds none, and a page given a time uses that one', () => {
    // (the window is not drawn again every 20 seconds: it reads no clock of its own)
    const shell = fs.readFileSync(path.resolve(__dirname, '../../../../../webview/app/shell/Shell.tsx'), 'utf8');
    assert.doesNotMatch(shell, /useNow\(/);
    assert.match(shell, /<ClockProvider>/);
    const old = new Date(2026, 9, 3, 12, 0).getTime();
    const list = (at: number, now?: number) => <EarlierChats rows={[{ id: 'a', title: 'Dashboard', agent: 'Lead', at, slice: undefined, state: 'open' as const }]} onPick={noop} now={now} old={0} onDeleteOld={noop} />;
    // Given a time, that one
    assert.match(renderToStaticMarkup(list(old, new Date(2026, 10, 27, 15, 0).getTime())), /<span class="k-ci-at">3 Oct<\/span>/);
    // Given none: the shared clock's, and outside Relay's window the time it is (a day 40 days back reads the same either way)
    const before = Date.now() - 40 * 24 * 60 * MIN;
    const said = renderToStaticMarkup(list(before, Date.now()));
    assert.equal(renderToStaticMarkup(<ClockProvider>{list(before)}</ClockProvider>), said);
    assert.equal(renderToStaticMarkup(list(before)), said);
  });

  test('what the window reads from the plan is read once: the feed made from slices and needs already read is the same feed', () => {
    const acts = { openChat: noop, answer: noop, decide: noop, carryOn: noop };
    const more = { retry: noop, retryMilestone: noop, commitFirst: noop };
    const without = { ...plan(), check: null, offerTests: true };
    const afresh = feedOf(without, undefined, acts, more);
    const known = feedOf(without, undefined, acts, more, undefined, { entries: entriesOf(without), needs: needsOf(without, undefined) });
    assert.deepEqual(known.entries, afresh.entries);
    assert.deepEqual(known.others.map((row) => [row.key, row.title, row.actions.map((action) => action.label)]), afresh.others.map((row) => [row.key, row.title, row.actions.map((action) => action.label)]));
  });

  test('a chat is drawn again only for what is its own, not each time the window around it is', () => {
    assert.equal((ChatView as unknown as { $$typeof: symbol }).$$typeof, Symbol.for('react.memo'));
  });
});

suite('Removing a project from Relay (question-cards.html, B)', () => {
  const view = {
    name: 'tiktok',
    folder: '/Users/someone/Development/tiktok',
    branch: 'main',
    kept: '~/.relay/projects/d494e1f757c4',
    milestones: 14,
    slices: 72,
    merged: 19,
    chats: 72,
    knowledge: 55,
    backups: 10,
    unfinished: [
      { specPath: '.relay/milestones/M1/19-presence.md', where: 'M1 · 19', title: 'Show recorded presence bursts and live packets separately on the Instagram account card', kind: 'building' as const },
      { specPath: '.relay/milestones/M2/01-worker.md', where: 'M2 · 01', title: 'Worker tables, credential vault split schema, and database roles', kind: 'built' as const },
    ],
    sizes: { store: 69 * 1024 ** 2, records: 6.8 * 1024 ** 2, backups: 157 * 1024 ** 2, logs: 8.1 * 1024 ** 2, copies: 257 * 1024 ** 2, data: 241 * 1024 ** 2, total: 498 * 1024 ** 2 },
  };

  test('each project in the project menu has its own "…" with "Remove from Relay…", where its shortcut is; removed projects with their data kept are listed last, each with "Add it again"', () => {
    const now = { shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'tiktok', root: '/w/tiktok', up: true, needs: 0, working: 0, problem: null }, { id: 'p2', name: 'wan-editor', root: '/w/wan-editor', up: true, needs: 0, working: 1, problem: null }], removed: [{ id: 'p3', name: 'calculator', root: '/w/calculator' }] };
    const html = renderToStaticMarkup(<ProjectSwitch now={now} onSwitch={noop} onAdd={noop} onRemove={noop} onAddAgain={noop} opened />);
    assert.match(html, /<div class="rm-row"><button type="button" role="menuitemradio" aria-checked="true" class="k-pswitch-item">.*?tiktok.*?<kbd>⌘1<\/kbd><\/button><span class="k-menu"><button type="button" class="k-btn k-btn-quiet k-btn-icon" aria-label="More for tiktok" title="More for tiktok" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis" aria-hidden="true"><\/span><\/button><span class="k-menu-list" role="menu" hidden=""><button type="button" role="menuitem" class="k-menu-item">Remove from Relay…<\/button><\/span><\/span><\/div>/);
    assert.match(html, /aria-label="More for wan-editor"/);
    // (no "Remove from Relay…" at the foot of the menu: the owner turned that down)
    assert.equal((html.match(/Remove from Relay…/g) ?? []).length, 2);
    assert.match(html, /Add a project…<\/span><\/button><hr\/><div class="rm-menu-sep">Removed · data kept<\/div><div class="k-pswitch-item rm-gone" title="\/w\/calculator"><span class="k-pmark k-pmark-\d k-pmark-sm" aria-hidden="true">CA<\/span><span class="k-pswitch-name">calculator<\/span><button type="button" class="k-btn k-btn-sm">Add it again<\/button><\/div>/);
  });

  test('the drawer says before anything happens what will: never touched, stopped first with the three choices, removed either way, and Relay’s data kept unless the name is typed (B2)', () => {
    const html = renderToStaticMarkup(<RemoveChoices view={view} onClose={noop} onGo={noop} />);
    assert.match(html, /<div class="rm-part"><div class="k-label"><span>Never touched<\/span><\/div><div class="rm-safe"><svg[^>]*>.*?<\/svg><b class="rm-path">\/Users\/someone\/Development\/tiktok<\/b><span>Nothing in the folder’s files changes\. Everything already merged stays: 19 slices, on main\. Relay removes its own build branches from the project’s git\.<\/span><\/div><\/div>/);
    assert.match(html, /<div class="rm-li"><span><span class="rm-n">M1 · 19<\/span>Show recorded presence bursts.*?<\/span><small>Being built\. It stops where it is\. It is not finished, so there is nothing of it to merge\.<\/small><\/div><div class="rm-li"><span><span class="rm-n">M2 · 01<\/span>Worker tables.*?<\/span><small>Built and tested, not merged yet\.<\/small><\/div>/);
    assert.match(html, /<button type="button" role="radio" class="k-choice" aria-checked="true"><span class="k-choice-dot" aria-hidden="true"><\/span><b>Keep it for later<\/b><span>Relay saves the work of both slices with its data\. Add tiktok again and they carry on from where they stopped\.<\/span><\/button>/);
    assert.match(html, /<b>Merge what is finished first<\/b><span>M2 · 01 is merged into the folder, then tiktok is removed\. M1 · 19 goes back to Planned\. If the merge fails, nothing is removed and Relay says why\.<\/span>/);
    assert.match(html, /<b>Discard it<\/b>/);
    assert.match(html, /<div class="rm-li"><span>Build copies<\/span><span class="rm-size">257 MB<\/span><small>The copies of the project that slices are built and merged in\. Relay makes them again when it needs them\.<\/small><\/div>/);
    assert.match(html, /<div class="k-label"><span>Relay’s own data for tiktok<\/span><span><b>241 MB<\/b><\/span><\/div>/);
    assert.match(html, /<small>14 milestones, 72 slices \(19 merged\), 72 chats<\/small>/);
    assert.match(html, /<footer class="k-slide-foot"><span class="k-slide-foot-says">Kept in ~\/\.relay\/projects\/d494e1f757c4\. Nothing in the folder’s files changes\.<\/span><span class="k-grow"><\/span><button type="button" class="k-btn">Cancel<\/button><button type="button" class="k-btn k-btn-primary">Remove from Relay<\/button><\/footer>/);
    assert.doesNotMatch(html, /rm-type/);
    // Deleting: Keep for later goes (merge is what is chosen), the name must be typed, the button is the red outline one
    const deleting = renderToStaticMarkup(<RemoveChoices view={view} onClose={noop} onGo={noop} initial={{ data: 'delete', work: 'merge' }} />);
    assert.doesNotMatch(deleting, /Keep it for later/);
    assert.match(deleting, /aria-checked="true"><span class="k-choice-dot" aria-hidden="true"><\/span><b>Merge what is finished first<\/b>/);
    assert.match(deleting, /<div class="rm-type"><label for="rm-type">Type <b>tiktok<\/b> to delete Relay’s data for it<\/label><input class="k-input" id="rm-type" type="text" autoComplete="off" spellCheck="false" placeholder="tiktok" value=""\/><\/div>/);
    assert.match(deleting, /Deletes 498 MB\. Nothing in the folder’s files changes\..*<button type="button" class="k-btn k-btn-danger" disabled="">Remove and delete Relay’s data<\/button>/);
    assert.match(renderToStaticMarkup(<RemoveChoices view={view} onClose={noop} onGo={noop} initial={{ data: 'delete', work: 'merge', typed: 'tiktok' }} />), /<button type="button" class="k-btn k-btn-danger">Remove and delete Relay’s data<\/button>/);
    // Nothing unfinished: said in a line, and no choices
    assert.match(renderToStaticMarkup(<RemoveChoices view={{ ...view, unfinished: [] }} onClose={noop} onGo={noop} />), /<p class="rm-none">Nothing is being built, and no finished work is waiting to be merged\.<\/p>/);
  });

  test('a link under a reply reads now, from the one rule of each thing: a slice by its tag and number with its word; a milestone with how far it is; gone, none', () => {
    const milestones = [milestone({ tag: 'M1' } as never)];
    const all = entriesOf(plan(milestones[0]));
    assert.deepEqual(replyLinkSaid({ to: 'slice', specPath: '.relay/milestones/v1/07-timeline.md' }, milestones, all), { label: 'M1 · 07', word: 'Building', tone: 'work' });
    assert.deepEqual(replyLinkSaid({ to: 'slice', specPath: '07-timeline.md' }, milestones, all)?.label, 'M1 · 07');
    assert.deepEqual(replyLinkSaid({ to: 'slice', specPath: '.relay/milestones/v1/99-gone.md' }, milestones, all), undefined);
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'M1' }, milestones, all), { label: 'M1 Foundation', word: '1 of 8 in', tone: 'work' });
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'nope' }, milestones, all), undefined);
    assert.deepEqual(replyLinkSaid({ to: 'board' }, milestones, all), { label: 'Board' });
  });

  test('a milestone link says "Done" only by `milestoneStanding`: every slice in but its merge failed reads "Not merged"; merged reads "Merged"', () => {
    const allIn = slices.map((one) => ({ ...one, record: null, checked: true }));
    const failed = milestone({ tag: 'M1', slices: allIn, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'conflict', mergeCommit: null, mergedAt: null } } as never);
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'M1' }, [failed], entriesOf(plan(failed))), { label: 'M1 Foundation', word: 'Not merged', tone: 'bad' });
    const merged = milestone({ tag: 'M1', slices: allIn, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc', mergedAt: 1 } } as never);
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'M1' }, [merged], entriesOf(plan(merged))), { label: 'M1 Foundation', word: 'Merged', tone: 'done' });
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
    assert.deepEqual([...a.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`), ['Overview:false', 'Steps:true', 'Changes:false', 'Git:false', 'Knowledge:false']);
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

suite('Spatial Focus kit primitives, responsive desktop/mobile frame, and Esc layer ordering', () => {
  test('renders tokenized Spatial Focus kit primitives (k-fchip, k-disc, k-seg, k-kv, k-ring, bottom-sheet SlideOver)', () => {
    const fchip = renderToStaticMarkup(<FilterChip active count={3} onClick={noop}>Active</FilterChip>);
    assert.match(fchip, /<button type="button" class="k-fchip" aria-pressed="true"><span>Active<\/span><span class="k-fchip-n">3<\/span><\/button>/);

    const disc = renderToStaticMarkup(<Disclosure open label="Open more…" openLabel="Show less"><div>Extra</div></Disclosure>);
    assert.match(disc, /<button type="button" class="k-disc" aria-expanded="true">.*Show less.*<div>Extra<\/div>/s);

    const seg = renderToStaticMarkup(<SegControl label="Plan view" value="board" options={[{ value: 'board', label: 'Board' }, { value: 'roadmap', label: 'Roadmap' }]} onChange={noop} full />);
    assert.match(seg, /class="k-seg k-seg-full".*aria-pressed="true">Board<\/button>.*aria-pressed="false">Roadmap<\/button>/);

    const kv = renderToStaticMarkup(<KeyValue rows={[['Branch', 'main'], ['Node', '22.11']]} />);
    assert.match(kv, /<dl class="k-kv"><div style="display:contents"><dt>Branch<\/dt><dd>main<\/dd><\/div><div style="display:contents"><dt>Node<\/dt><dd>22\.11<\/dd><\/div><\/dl>/);

    const ringNormal = renderToStaticMarkup(<MemoryRing percent={42} label="42% memory" />);
    assert.match(ringNormal, /class="k-ring".*aria-label="42% memory"/);
    const ringWarn = renderToStaticMarkup(<MemoryRing percent={80} />);
    assert.match(ringWarn, /class="k-ring k-ring-needs"/);
    const ringBad = renderToStaticMarkup(<MemoryRing percent={95} />);
    assert.match(ringBad, /class="k-ring k-ring-bad"/);

    const drawer = renderToStaticMarkup(
      <SlideOver label="Sheet" auto sheet onClose={noop} foot={<><button type="button" className="k-btn">Cancel</button><button type="button" className="k-btn k-btn-primary">Save</button></>}>
        {() => <div>Body</div>}
      </SlideOver>,
    );
    assert.match(drawer, /class="k-scrim k-scrim-sheet"/);
    assert.match(drawer, /class="k-slide k-slide-auto k-sheet"/);
    assert.match(drawer, /class="k-slide-grab"/);
    assert.match(drawer, /class="k-slide-foot"/);
  });

  function createSpatialDom(width: number, height: number) {
    class SNode {
      nodeType: number;
      nodeName: string;
      tagName: string;
      parentNode: SNode | null = null;
      childNodes: SNode[] = [];
      ownerDocument: SDoc;
      style: Record<string, string> = {};
      attrs = new Map<string, string>();
      dataset: Record<string, string> = {};
      listeners = new Map<string, { fn: (event: any) => void; capture: boolean }[]>();
      disabled = false;
      hidden = false;
      type = '';
      scrollTop = 0;
      scrollHeight = 0;
      clientHeight = height;
      selectionStart = 0;
      selectionEnd = 0;
      private _text = '';
      private _value = '';
      constructor(tag: string, doc: SDoc, nodeType = 1) {
        this.nodeType = nodeType;
        this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : nodeType === 11 ? '#document-fragment' : tag.toUpperCase();
        this.tagName = this.nodeName;
        this.ownerDocument = doc;
      }
      get firstChild(): SNode | null {
        return this.childNodes[0] ?? null;
      }
      get lastChild(): SNode | null {
        return this.childNodes[this.childNodes.length - 1] ?? null;
      }
      get nextSibling(): SNode | null {
        if (!this.parentNode) {
          return null;
        }
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
      }
      get namespaceURI(): string {
        return 'http://www.w3.org/1999/xhtml';
      }
      get nodeValue(): string {
        return this._text;
      }
      set nodeValue(v: string) {
        this._text = v ?? '';
      }
      get textContent(): string {
        return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        if (this.nodeType === 3 || this.nodeType === 8) {
          this._text = String(v ?? '');
          return;
        }
        this.childNodes.forEach((c) => {
          c.parentNode = null;
        });
        this.childNodes = [];
        if (v) {
          this.appendChild(this.ownerDocument.createTextNode(String(v)));
        }
      }
      get value(): string {
        return this._value;
      }
      set value(v: string) {
        this._value = String(v ?? '');
      }
      get className(): string {
        return this.attrs.get('class') ?? '';
      }
      set className(v: string) {
        this.attrs.set('class', v);
      }
      get classList() {
        return {
          contains: (cls: string) => this.className.split(/\s+/).includes(cls),
        };
      }
      appendChild(c: SNode): SNode {
        return this.insertBefore(c, null);
      }
      insertBefore(c: SNode, ref: SNode | null): SNode {
        if (c.nodeType === 11) {
          for (const one of [...c.childNodes]) {
            this.insertBefore(one, ref);
          }
          return c;
        }
        if (c.parentNode) {
          c.parentNode.removeChild(c);
        }
        c.parentNode = this;
        if (!ref) {
          this.childNodes.push(c);
        } else {
          const i = this.childNodes.indexOf(ref);
          if (i >= 0) {
            this.childNodes.splice(i, 0, c);
          } else {
            this.childNodes.push(c);
          }
        }
        return c;
      }
      removeChild(c: SNode): SNode {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) {
          this.childNodes.splice(i, 1);
          c.parentNode = null;
        }
        return c;
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, String(v));
        if (k === 'disabled') {
          this.disabled = true;
        }
      }
      removeAttribute(k: string): void {
        this.attrs.delete(k);
        if (k === 'disabled') {
          this.disabled = false;
        }
      }
      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      focus(): void {
        this.ownerDocument.activeElement = this;
      }
      getBoundingClientRect() {
        return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 };
      }
      closest(selector: string): SNode | null {
        const parts = selector.split(',').map((s) => s.trim());
        if (parts.some((p) => this.matches(p))) {
          return this;
        }
        return this.parentNode ? this.parentNode.closest(selector) : null;
      }
      matches(selector: string): boolean {
        if (selector.startsWith('.')) {
          return this.className.split(/\s+/).includes(selector.slice(1));
        }
        const attr = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(selector);
        if (attr) {
          return this.getAttribute(attr[1]) === attr[2];
        }
        return this.tagName.toLowerCase() === selector.toLowerCase();
      }
      contains(other: SNode | null): boolean {
        let cur = other;
        while (cur) {
          if (cur === this) {
            return true;
          }
          cur = cur.parentNode;
        }
        return false;
      }
      addEventListener(type: string, fn: (e: any) => void, options?: boolean | { capture?: boolean }): void {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (e: any) => void, options?: boolean | { capture?: boolean }): void {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.listeners.get(type);
        if (list) {
          this.listeners.set(type, list.filter((e) => e.fn !== fn || e.capture !== capture));
        }
      }
      dispatchEvent(event: Record<string, any>): boolean {
        const chain: SNode[] = [this];
        let cur: SNode | null = this.parentNode;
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
        const call = (n: SNode, cap: boolean) => {
          for (const entry of [...(n.listeners.get(String(evt.type)) ?? [])].filter((i) => i.capture === cap)) {
            evt.currentTarget = n;
            entry.fn(evt);
            if (stopped) {
              break;
            }
          }
        };
        for (const n of chain) {
          if (stopped) {
            break;
          }
          call(n, true);
        }
        if (evt.bubbles !== false) {
          for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
            call(chain[i], false);
          }
        }
        return !evt.defaultPrevented;
      }
      findAll(pred: (n: SNode) => boolean): SNode[] {
        const out: SNode[] = [];
        const walk = (n: SNode) => {
          for (const c of n.childNodes) {
            if (c.nodeType === 1 && pred(c)) {
              out.push(c);
            }
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string): SNode | null {
        const parts = sel.split(',').map((s) => s.trim());
        return this.findAll((n) => parts.some((p) => n.matches(p)))[0] ?? null;
      }
    }
    class SDoc extends SNode {
      body: SNode;
      documentElement: SNode;
      activeElement: SNode | null = null;
      defaultView: any = null;
      title = 'Relay';
      oninput: any = null;
      onchange: any = null;
      constructor() {
        super('#document', null as unknown as SDoc, 9);
        this.ownerDocument = this;
        this.documentElement = new SNode('html', this);
        this.body = new SNode('body', this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(t: string): SNode {
        return new SNode(t, this, 1);
      }
      createElementNS(_ns: string, t: string): SNode {
        return new SNode(t, this, 1);
      }
      createTextNode(t: string): SNode {
        const n = new SNode('#text', this, 3);
        n.nodeValue = t;
        return n;
      }
      createComment(t: string): SNode {
        const n = new SNode('#comment', this, 8);
        n.nodeValue = t;
        return n;
      }
      createDocumentFragment(): SNode {
        return new SNode('#document-fragment', this, 11);
      }
      getElementById(): SNode | null {
        return null;
      }
    }
    const saved = {
      window: (globalThis as any).window, document: (globalThis as any).document, Node: (globalThis as any).Node,
      Element: (globalThis as any).Element, HTMLElement: (globalThis as any).HTMLElement, HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
      localStorage: (globalThis as any).localStorage,
      sessionStorage: (globalThis as any).sessionStorage, requestAnimationFrame: (globalThis as any).requestAnimationFrame,
      cancelAnimationFrame: (globalThis as any).cancelAnimationFrame, IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
      ResizeObserver: (globalThis as any).ResizeObserver, getComputedStyle: (globalThis as any).getComputedStyle,
      fetch: (globalThis as any).fetch,
    };
    const doc = new SDoc();
    const localMap = new Map<string, string>();
    const sessMap = new Map<string, string>();
    let rafId = 1;
    const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const raf = (cb: (t: number) => void) => {
      const id = rafId++;
      rafTimers.set(id, setTimeout(() => {
        rafTimers.delete(id);
        cb(Date.now());
      }, 0));
      return id;
    };
    const caf = (id: number) => {
      const t = rafTimers.get(id);
      if (t) {
        clearTimeout(t);
        rafTimers.delete(id);
      }
    };
    const win: any = {
      document: doc,
      location: { protocol: 'vscode-webview:', pathname: '/', search: '', origin: 'http://localhost', assign: noop },
      history: { pushState: noop, replaceState: noop },
      localStorage: { getItem: (k: string) => localMap.get(k) ?? null, setItem: (k: string, v: string) => localMap.set(k, v), removeItem: (k: string) => localMap.delete(k) },
      sessionStorage: { getItem: (k: string) => sessMap.get(k) ?? null, setItem: (k: string, v: string) => sessMap.set(k, v), removeItem: (k: string) => sessMap.delete(k) },
      innerWidth: width,
      innerHeight: height,
      Node: SNode,
      Element: SNode,
      HTMLElement: SNode,
      HTMLIFrameElement: class {},
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: doc.addEventListener.bind(doc),
      removeEventListener: doc.removeEventListener.bind(doc),
      dispatchEvent: doc.dispatchEvent.bind(doc),
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      matchMedia: () => ({ matches: false }),
      getSelection: () => null,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, lines: [], files: [], totalBytes: 0, engines: [], coldBackups: [], cliHealth: [], projects: [] }),
      }),
    };
    doc.defaultView = win;
    (globalThis as any).window = win;
    (globalThis as any).document = doc;
    (globalThis as any).Node = SNode;
    (globalThis as any).Element = SNode;
    (globalThis as any).HTMLElement = SNode;
    (globalThis as any).HTMLIFrameElement = win.HTMLIFrameElement;
    (globalThis as any).localStorage = win.localStorage;
    (globalThis as any).sessionStorage = win.sessionStorage;
    (globalThis as any).requestAnimationFrame = raf;
    (globalThis as any).cancelAnimationFrame = caf;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    (globalThis as any).getComputedStyle = win.getComputedStyle;
    (globalThis as any).fetch = win.fetch;
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    return {
      doc, win, container, localMap,
      restore() {
        for (const t of rafTimers.values()) {
          clearTimeout(t);
        }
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

  function makeShellTestBridge(extra: { plan?: Plan; dashboard?: Partial<Dashboard>; requests?: string[] } = {}) {
    const samplePlan = extra.plan ?? plan();
    const views: Record<string, unknown> = {
      plan: samplePlan,
      dashboard: {
        needsYou: [{ kind: 'answer', text: 'Pick?', question: 'Keep strip per project?', own: true, agent: 'Coder', sessionId: 's-q', chatId: 's-q', runId: 'r-q', questionId: 'q1', gateId: null, at: NOW - MIN, options: [{ id: 'a', label: 'Yes' }] }],
        yourTurn: [], now: [], recent: [], usage: [],
        ...extra.dashboard,
      },
      proposals: [],
      sessions: [{ id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/w', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true }],
      projectChat: { sessionId: 'lead-1', agent: 'Lead', problem: null },
      adding: null,
      productServices: [],
      product: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: 'http://127.0.0.1:3000', reason: null, copied: false } },
      git: { branch: 'main', main: 'main', ahead: 0, behind: 0, dirty: [], commits: [] },
      knowledge: { topics: [] },
      team: { runners: [], topics: [], agents: [], catalog: {} },
      subs: [],
      health: { now: [], earlier: [], checkedAt: NOW, file: null },
    };
    const b = {
      request: async (name: string) => {
        extra.requests?.push(name);
        if (name === 'session.transcript') {
          return { ok: true, value: { session: { id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/w', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null }, turns: [], items: [], draft: '', nextBefore: null } };
        }
        if (name === 'session.workers') {
          return { ok: true, value: [] };
        }
        if (name === 'session.work') {
          return { ok: true, value: { sessionId: 'lead-1', title: 'Lead', runId: null, active: false, root: { sessionId: 'lead-1', agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] }, loops: [], updatedAt: NOW, stage: 'your_turn', why: '', asks: false, asking: [], startedAt: NOW, endedAt: null } };
        }
        if (name === 'agents.list') {
          return { ok: true, value: [{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }] };
        }
        return { ok: true, value: {} };
      },
      host: async (name: HostRequestName, params: any) => {
        if (name === 'host.window.get') {
          return { ok: true, value: {} };
        }
        if (name === 'host.setup.get') {
          return { ok: true, value: { root: '/w', open: false, openedAt: 0, hidden: false, items: [] } };
        }
        if (name === 'host.run.get') {
          return { ok: true, value: views.product };
        }
        if (name === 'host.viewer.inRelay') {
          return { ok: true, value: { file: params?.path ?? 'a.ts', src: 'const x = 1;', pdfWorker: '' } };
        }
        if (name === 'host.team.get') {
          return { ok: true, value: { runners: ['Claude Code'], agents: [{ name: 'Lead', runsOn: 'Claude Code', model: null, fallbacks: [] }], catalog: {} } };
        }
        if (name === 'host.app.get') {
          return { ok: true, value: { startAtLogin: true, notify: true, newCore: true } };
        }
        if (name === 'host.theme.get') {
          return { ok: true, value: { theme: 'original' } };
        }
        return { ok: true, value: {} };
      },
      peekView: (v: string) => views[v],
      watchView: (v: string, fn: (val: unknown) => void) => {
        if (v !== 'none' && v in views) {
          fn(views[v]);
        }
        return noop;
      },
      onChanges: () => noop, onStream: () => noop, on: () => noop, onRefresh: () => noop,
      onShow: () => noop, onShowFile: () => noop, onShowSection: () => noop, onShowSlice: () => noop,
      onSay: () => noop, onAsk: () => noop, onSettled: () => noop, wantModels: noop,
    };
    return b as never;
  }

  test('desktop (>=900px) renders Spatial Focus collapsible rail, 48px command header, full-bleed canvas, and persisted strip toggle', async () => {
    assert.equal(NARROW_PX, 900);
    const dom = createSpatialDom(1400, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    dom.win.relayApp = {
      projects: {
        get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w/relay', up: true, needs: 2, working: 2, problem: null }, { id: 'p2', name: 'second', root: '/w/second', up: true, needs: 0, working: 0, problem: null }] }),
        on: () => noop, switchTo: noop, add: noop,
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentPath = '';
    function Probe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }
    const flush = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1']}>
            <Probe />
            <RelayRoot bridge={makeShellTestBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });

      const app = dom.container.querySelector('.sf-app');
      assert.ok(app, 'renders .sf-app');
      assert.ok(!app!.className.includes('sf-mobile'), 'desktop does not have .sf-mobile');
      assert.ok(!app!.className.includes('sf-wide'), 'rail starts collapsed (56px)');
      assert.equal(dom.container.findAll((n) => n.className.split(/\s+/).includes('rl-list')).length, 0, 'no shell list column');
      assert.ok(dom.container.querySelector('.sf-rail'), 'renders .sf-rail');
      assert.ok(dom.container.querySelector('.sf-head'), 'renders .sf-head');
      assert.ok(dom.container.querySelector('.sf-canvas'), 'renders .sf-canvas');

      // Command header pieces: project pill, crumb, cmdk trigger, Preview dot, Needs indicator, active builds indicator, Lead strip toggle
      assert.ok(dom.container.querySelector('.sf-crumb')?.textContent.includes('/ Lead'));
      assert.ok(dom.container.querySelector('.sf-cmdk-trig')?.textContent.includes('⌘K'));
      assert.ok(dom.container.querySelector('.sf-live-done'), 'live preview dot');
      assert.ok(dom.container.querySelector('.sf-hd-needs'), 'amber needs indicator');
      assert.ok(dom.container.querySelector('.sf-hd-work'), 'blue active builds indicator');
      const stripToggle = dom.container.querySelector('[aria-label="Hide the context strip"]');
      assert.ok(stripToggle, 'Lead context-strip toggle present on Lead');

      // Toggling rail expands to 204px (.sf-wide) and persists
      const railToggle = dom.container.querySelector('.sf-rail-toggle')!;
      await act(async () => {
        click(railToggle);
        await flush();
      });
      assert.ok(dom.container.querySelector('.sf-app')!.className.includes('sf-wide'));
      assert.equal(dom.localMap.get('relay.railWide'), '1');

      // Toggling strip hides context strip and persists
      await act(async () => {
        click(stripToggle);
        await flush();
      });
      assert.ok(dom.container.querySelector('.sf-canvas')!.className.includes('sf-strip-hidden'));
      assert.equal(dom.localMap.get('relay.leadStrip:p1'), '0');

      // Clicking amber Needs indicator navigates to /p/p1/needs
      await act(async () => {
        click(dom.container.querySelector('.sf-hd-needs'));
        await flush();
      });
      assert.equal(currentPath, '/p/p1/needs');
      assert.ok(dom.container.querySelector('.sf-crumb')?.textContent.includes('/ Needs you'));
      assert.ok(!dom.container.querySelector('[aria-label="Hide the context strip"], [aria-label="Show the context strip"]'), 'strip toggle hidden off Lead');
      assert.deepEqual(routeFromOpen('needs', 'p1', false), { kind: 'project', projectId: 'p1', section: 'needs' }, 'routeFromOpen handles needs');

      // Listed desktop section (Knowledge) fills edge-to-edge (.rl-centre-fill + .sf-split) without .rl-av fallback class
      assert.ok(!dom.container.querySelector('.sf-proj .rl-av'), 'uses k-pmark rather than obsolete rl-av');
      const knowledgeNav = dom.container.findAll((n) => n.className.split(/\s+/).includes('rl-rb') && n.textContent.includes('Knowledge'))[0];
      assert.ok(knowledgeNav, 'Knowledge rail button present');
      await act(async () => {
        click(knowledgeNav);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/knowledge');
      assert.ok(dom.container.querySelector('.sf-canvas')!.className.includes('rl-centre-fill'), 'desktop split fills canvas edge-to-edge');
      assert.ok(dom.container.querySelector('.sf-split'), 'desktop split rendered inside filled canvas');
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete dom.win.relayApp;
      registerHostAdapter(null);
      dom.restore();
    }
  });

  test('mobile (<900px) renders 52px header, 4-tab bottom dock, Switch Project & More bottom sheets, and Esc closes top layer in order', async () => {
    const dom = createSpatialDom(390, 844);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    dom.win.relayApp = {
      projects: {
        get: () => ({ shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'relay', root: '/w/relay', up: true, needs: 2, working: 1, problem: null }, { id: 'p2', name: 'storefront', root: '/w/storefront', up: true, needs: 0, working: 0, problem: null }] }),
        on: () => noop, switchTo: noop, add: noop,
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    let currentPath = '';
    function Probe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }
    const flush = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };
    const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1?file=src%2Findex.ts']}>
            <Probe />
            <RelayRoot bridge={makeShellTestBridge()} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });

      const app = dom.container.querySelector('.sf-app');
      assert.ok(app!.className.includes('sf-mobile'), 'mobile class active at 390px');
      assert.ok(!dom.container.querySelector('.sf-rail'), 'no desktop rail on mobile');
      assert.ok(dom.container.querySelector('.sf-head'), '52px mobile header');
      assert.ok(dom.container.querySelector('[aria-label="App Preview"]'), 'preview dot button in mobile header');
      assert.ok(dom.container.querySelector('[aria-label="Search"]'), 'search button in mobile header');

      const dockBtns = dom.container.findAll((n) => n.className.split(/\s+/).includes('sf-dk'));
      assert.deepEqual(dockBtns.map((b) => b.findAll((c) => c.tagName === 'SPAN' && !c.className)[0]?.textContent), ['Lead', 'Needs', 'Plan', 'More']);
      assert.ok(dockBtns[1].querySelector('.sf-bdg'), 'Needs tab has badge');

      // Esc order with FileModal + More sheet + ⌘K open at once: ⌘K -> sheet -> file viewer
      await act(async () => {
        click(dockBtns[3]);
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-sheet'), 'More sheet open over FileModal');
      assert.ok(dom.container.querySelector('.k-fmodal'), 'FileModal open');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'k', metaKey: true, bubbles: true });
        await flush();
      });
      assert.ok(dom.container.querySelector('.cmd-wrap'), '⌘K opened');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.cmd-wrap'), '1st Esc closed ⌘K');
      assert.ok(dom.container.querySelector('.k-sheet'), 'More sheet stays open');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-sheet'), '2nd Esc closed More sheet');
      assert.ok(dom.container.querySelector('.k-fmodal'), 'FileModal stays open after sheet closed');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-fmodal'), '3rd Esc closed FileModal');

      // Tap Plan -> Board, then tap Plan again -> Roadmap (with Board/Roadmap segmented control in page bar)
      await act(async () => {
        click(dockBtns[2]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/board');
      assert.ok(dom.container.querySelector('.k-seg'), 'Board/Roadmap segmented control in mobile page bar');
      await act(async () => {
        click(dockBtns[2]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1/roadmap');

      // Tap project pill in mobile header -> opens Switch Project bottom sheet
      await act(async () => {
        click(dom.container.querySelector('.sf-proj'));
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-sheet')?.textContent.includes('storefront'), 'Switch Project sheet lists projects');

      // Tap More dock button -> opens More bottom sheet with project switcher, 4 tiles, Agents, Subscriptions, Settings, All Projects
      await act(async () => {
        click(dockBtns[3]);
        await flush();
      });
      const sheetText = dom.container.querySelector('.k-sheet')?.textContent ?? '';
      for (const expected of ['Switch project', 'App Preview', 'Knowledge', 'Git', 'Project Settings', 'Agents', 'Subscriptions', 'Settings', 'All Projects']) {
        assert.ok(sheetText.includes(expected), `More sheet includes ${expected}`);
      }
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-sheet'));

      // Open ?earlier=1 drawer and verify clicking .k-scrim-sheet closes ONLY the sheet while leaving drawer open, then Esc closes drawer
      await act(async () => {
        click(dockBtns[0]);
        await flush();
      });
      assert.equal(currentPath, '/p/p1');
      const earlierBtn = dom.container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Earlier chats')[0];
      assert.ok(earlierBtn, 'Earlier chats button present');
      await act(async () => {
        click(earlierBtn);
        await flush();
      });
      assert.equal(currentPath, '/p/p1?earlier=1');
      assert.ok(dom.container.querySelector('.k-slide'), 'Earlier chats drawer opened');
      await act(async () => {
        click(dockBtns[3]);
        await flush();
      });
      const sheetScrim = dom.container.querySelector('.k-scrim-sheet');
      assert.ok(sheetScrim && dom.container.querySelector('.k-sheet'), 'More sheet scrim opened over drawer');
      await act(async () => {
        sheetScrim!.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10, bubbles: true });
        sheetScrim!.dispatchEvent({ type: 'pointerup', clientX: 10, clientY: 10, bubbles: true });
        await flush();
      });
      assert.ok(!dom.container.querySelector('.k-sheet'), 'scrim tap closed sheet');
      assert.equal(currentPath, '/p/p1?earlier=1', 'underlying drawer stays open after sheet scrim tap');
      assert.ok(dom.container.querySelector('.k-slide'), 'Earlier chats drawer still mounted');
      await act(async () => {
        dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.equal(currentPath, '/p/p1');
      assert.ok(!dom.container.querySelector('.k-slide'), '4th Esc closed drawer');
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete dom.win.relayApp;
      registerHostAdapter(null);
      dom.restore();
    }
  });

  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  };
  const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

  test('Needs page (needs-page-spatial): hairline left-accent cards, keptSentNeeds filtering decrements header count, and clean empty state', async () => {
    const dom = createSpatialDom(1440, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const reqs: string[] = [];
    const oneQuestionBridge = makeShellTestBridge({
      plan: plan(milestone({ slices: [slices[0], slices[3]] })),
      requests: reqs,
    });
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1/needs']}>
            <RelayRoot bridge={oneQuestionBridge} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-acards'), 'renders vertical stack .k-acards');
      assert.equal(dom.container.findAll((n) => n.matches('.k-acard')).length, 1, 'one left-accent card before answering');
      assert.ok(dom.container.textContent.includes('1 thing only you can decide'), 'header count matches unfiltered cards');
      const qCard = dom.container.querySelector('.k-acard');
      assert.ok(qCard, 'question card present');
      await act(async () => {
        click(qCard);
        await flush();
      });
      const answerBtn = dom.container.findAll((n) => n.matches('[role="radio"]') && n.textContent.includes('Yes'))[0];
      assert.ok(answerBtn, 'plain-English answer radio option present inside QuestionDrawer');
      await act(async () => {
        click(answerBtn);
        await flush();
      });
      assert.ok(reqs.includes('session.answer'), 'answer dispatched');
      assert.equal(dom.container.findAll((n) => n.matches('.k-acard')).length, 0, 'answered card removed via keptSentNeeds');
      assert.ok(dom.container.textContent.includes('Nothing needs you right now'), 'empty state shown when zero cards remain');
    } finally {
      await act(async () => {
        root.unmount();
      });
      registerHostAdapter(null);
      dom.restore();
    }
  });

  test('Slice and Milestone drawers (slice-and-milestone-drawers): SlicePage header hierarchy, More details toggle, MilestonePage Dependency graph & Release box, and mobile footer portal', async () => {
    const dom = createSpatialDom(1440, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const richSlice = entriesOf(
      plan(
        milestone({
          slices: [
            slice('01-core.md', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', {
              needs: ['.relay/milestones/v1/00-init.md'],
              record: record('done', {
                mergeCommit: '3f2a91c',
                mergedInto: 'milestone/v1',
                mergedAt: NOW - 10 * MIN,
                pullRequest: { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'merged' },
                tokens: { input: 900_000, cacheRead: 600_000, output: 50_000, total: 950_000, byRole: { build: { input: 700_000, cacheRead: 500_000, output: 40_000, total: 740_000 }, review: { input: 200_000, cacheRead: 100_000, output: 10_000, total: 210_000 } } },
              }) as never,
            }),
          ],
        }),
      ),
    )[0];
    try {
      await act(async () => {
        root.render(
          <SlicePage
            bridge={makeShellTestBridge()}
            entry={richSlice}
            tab="overview"
            onTab={noop}
            act={{ openChat: noop, build: noop, retry: noop, stop: noop, replan: noop, seen: noop } as never}
            history={[]}
            now={NOW}
          />,
        );
        await flush();
      });
      const disc = dom.container.findAll((n: any) => n.className === 'k-disc' && n.textContent.includes('More details'))[0];
      assert.ok(disc, 'More details disclosure rendered');
      assert.equal(disc.getAttribute('aria-expanded'), 'false', 'starts closed so technical facts do not clutter header');
      assert.ok(!dom.container.textContent.includes('github.com/owner/project/pull/7'), 'PR URL hidden before opening More details');
      assert.ok(!dom.container.textContent.includes('Build tokens'), 'token breakdown hidden before opening More details');
      await act(async () => {
        click(disc);
        await flush();
      });
      assert.equal(disc.getAttribute('aria-expanded'), 'true', 'disclosure opens on click');
      assert.ok(dom.container.querySelector('.k-kv'), 'KeyValue table rendered inside More details');
      assert.ok(dom.container.textContent.includes('github.com/owner/project/pull/7'), 'PR URL visible inside More details');
      assert.ok(dom.container.textContent.includes('3f2a91c'), 'merge commit visible inside More details');
      assert.ok(dom.container.textContent.includes('.relay/milestones/v1/01-core.md'), 'plan path visible inside More details');
      assert.ok(dom.container.textContent.includes('950k tokens · 900k in (600k from cache) · 50k out'), 'the job\'s token total inside More details');
      assert.ok(dom.container.textContent.includes('Build tokens740k tokens · 700k in (500k from cache) · 40k out'), 'the build\'s tokens inside More details');
      assert.ok(dom.container.textContent.includes('Check tokens210k tokens · 200k in (100k from cache) · 10k out'), 'the check\'s tokens inside More details');

      const depsDisc = dom.container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('Dependency graph'))[0];
      assert.equal(depsDisc, undefined, 'no Dependency graph on SlicePage');

      // MilestonePage: ReleaseBox teal card + closed Dependency graph & More details disclosures open on click
      const relMilestone = milestone({
        slices: slices.map((one, idx) => ({ ...one, ...(idx === 1 ? { needs: [slices[0].specPath] } : {}), record: record('done') as never })),
        record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: NOW - 5 * MIN },
        release: { command: 'npm run release', notes: '## New\n- Release v1', version: null, state: 'ready', releasedAt: null, output: null, found: null, safe: null, already: null, canRetry: false, canFix: false, canReset: false, why: null, notYet: false } as never,
      });
      await act(async () => {
        root.render(
          <MilestonePage
            milestone={relMilestone}
            entries={entriesOf(plan(relMilestone))}
            actions={{ planMilestone: noop, openChat: noop, build: noop } as never}
            more={{ retry: noop, retryMilestone: noop, commitFirst: noop, release: noop, notYetRelease: noop } as never}
            onSlice={noop}
            now={NOW}
          />,
        );
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-box-release'), 'Milestone ReleaseBox uses .k-box-release');
      assert.ok(dom.container.querySelector('.k-chip-release'), 'Milestone standing uses .k-chip-release');
      const mDepsDisc = dom.container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('Dependency graph'))[0];
      const mMoreDisc = dom.container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('More details'))[0];
      assert.ok(mDepsDisc && mMoreDisc, 'MilestonePage renders Dependency graph and More details disclosures');
      assert.equal(mMoreDisc.getAttribute('aria-expanded'), 'false', 'Milestone More details starts closed');
      await act(async () => {
        click(mDepsDisc);
        click(mMoreDisc);
        await flush();
      });
      assert.equal(mDepsDisc.getAttribute('aria-expanded'), 'true', 'Dependency graph opens on click');
      assert.equal(mMoreDisc.getAttribute('aria-expanded'), 'true', 'Milestone More details opens on click');
      assert.ok(dom.container.textContent.includes('milestone/v1'), 'Milestone branch revealed inside More details');

      // Mobile SlideOver footer portal check at 390px
      const mobileDom = createSpatialDom(390, 844);
      const mobileRoot: Root = createRoot(mobileDom.container as unknown as Element);
      try {
        await act(async () => {
          mobileRoot.render(
            <MemoryRouter initialEntries={['/p/p1/roadmap?slice=.relay%2Fmilestones%2Fv1%2F04-prompts.md']}>
              <RelayRoot bridge={makeShellTestBridge()} projectId="p1" />
            </MemoryRouter>,
          );
          await flush();
        });
        const foot = mobileDom.container.querySelector('.k-slide-foot');
        assert.ok(foot, 'mobile SlideOver renders .k-slide-foot');
        assert.ok(foot!.textContent.includes('Build'), 'mobile footer receives primary Build action');
      } finally {
        await act(async () => {
          mobileRoot.unmount();
        });
        mobileDom.restore();
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      registerHostAdapter(null);
      dom.restore();
    }
  });

  test('Question deck drawer (question-deck-drawer): deck dots, radio rows, preserving custom answer across dot jumps, and mobile thumb footer', async () => {
    const dom = createSpatialDom(390, 844);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const sent: Record<string, unknown>[] = [];
    const deckQuestion = {
      key: 'deck-test',
      who: 'Lead',
      where: 'v1 · 03',
      title: 'Two questions',
      at: NOW - 5 * MIN,
      kind: 'question',
      deck: {
        key: 'deck-test',
        who: 'Lead',
        questions: [
          { id: 'q1', text: 'First question?', options: [{ id: 'o1', label: 'Option A' }] },
          { id: 'q2', text: 'Second question?', options: [{ id: 'o2', label: 'Option B' }] },
        ],
        send: async (answers: any) => {
          sent.push(answers);
          return true;
        },
      },
    };
    try {
      await act(async () => {
        root.render(<QuestionDrawer question={deckQuestion as never} now={NOW} onClose={noop} onSent={noop} />);
        await flush();
      });
      const dotsBox = dom.container.querySelector('.deck-dots');
      const dots = dotsBox ? dotsBox.findAll((n) => n.tagName === 'BUTTON') : [];
      assert.equal(dots.length, 2, '2 question dots rendered');
      assert.equal(dots[0].getAttribute('aria-current'), 'step', 'first dot active');
      assert.equal(dom.container.findAll((n) => n.matches('[role="radio"]')).filter((n) => Boolean(n.querySelector('.k-ask-rad'))).length, 1, 'radio ring rendered inside role=radio button');
      const foot = dom.container.querySelector('.k-slide-foot');
      assert.ok(foot?.textContent.includes('Not now'), 'mobile footer has Not now');
      assert.ok(foot?.textContent.includes('Skip'), 'mobile footer has Skip when unanswered');

      // Type custom text into q1 textarea, then click dot 2 directly -> custom text must be saved on review screen
      const input = dom.container.querySelector('[id="q-own"]') as any;
      assert.ok(input, 'deck custom input present');
      await act(async () => {
        input.attachEvent = noop;
        input.detachEvent = noop;
        input.focus();
        input.dispatchEvent({ type: 'focusin', bubbles: true });
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
        if (setter) {
          setter.call(input, 'Keep drafts locally');
        } else {
          input.value = 'Keep drafts locally';
        }
        input.dispatchEvent({ type: 'input', bubbles: true });
        input.dispatchEvent({ type: 'keyup', bubbles: true });
        input.dispatchEvent({ type: 'change', bubbles: true });
        await flush();
      });
      await act(async () => {
        click(dots[1]);
        await flush();
      });
      assert.equal(dots[1].getAttribute('aria-current'), 'step', 'dot jump moves to second question');
      const skipBtn = foot!.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Skip')[0];
      assert.ok(skipBtn, 'Skip button present in mobile footer on second question');
      await act(async () => {
        click(skipBtn);
        await flush();
      });
      assert.ok(dom.container.textContent.includes('Keep drafts locally'), 'typed answer preserved across dot jump onto review step');
    } finally {
      await act(async () => {
        root.unmount();
      });
      KEPT.clear();
      dom.restore();
    }
  });

  test('Viewer, Modals and AllHome parity (viewer-modals-allhome-parity): FileModal grabber, AddProjectModal tab order, Remove drawer auto sheet, and AllHome hairline list', () => {
    const fileHtml = renderToStaticMarkup(<FileModal bridge={makeShellTestBridge()} path="README.md" onFile={noop} onClose={noop} />);
    assert.match(fileHtml, /class="k-fmodal".*class="k-slide-grab"/);

    const addHtml = renderToStaticMarkup(<AddProjectModal onClose={noop} onSelectFolder={noop} onCloned={noop} />);
    assert.match(addHtml, /class="k-dialog rl-addm"[^>]*>.*?class="k-slide-grab"/);
    assert.match(addHtml, /A folder on the server.*Clone from git/, 'server folder option precedes clone option in SegControl');
    assert.doesNotMatch(addHtml, /style="/, 'no inline styles in AddProjectModal');

    const removeHtml = renderToStaticMarkup(
      <RemoveChoices
        view={{
          name: 'relay',
          folder: '/w/relay',
          branch: 'main',
          kept: '~/.relay/projects/p1',
          milestones: 1,
          slices: 2,
          merged: 1,
          chats: 1,
          knowledge: 0,
          backups: 0,
          unfinished: [],
          sizes: { store: 0, records: 0, backups: 0, logs: 0, copies: 0, data: 0, total: 0 },
        }}
        onClose={noop}
        onGo={noop}
      />,
    );
    assert.match(removeHtml, /class="k-slide k-slide-auto" role="dialog" aria-label="Remove relay from Relay"/);

    const allHtml = renderToStaticMarkup(
      <AllHome
        rows={[
          { id: 'p1', name: 'active-proj', root: '/w/active', up: true, needs: 1, working: 1, problem: null },
          { id: 'p2', name: 'idle-proj', root: '/w/idle', up: true, needs: 0, working: 0, problem: null },
          { id: 'p3', name: 'broken-proj', root: '/w/broken', up: false, needs: 0, working: 0, problem: 'crash' },
        ]}
        feedback={{ ask: noop, say: noop, fail: noop, confirm: async () => false } as never}
        now={NOW}
        onOpen={noop}
        onAdd={noop}
      />,
    );
    assert.match(allHtml, /<h1 class="k-page-title">Home<\/h1>.*Add project<\/button>/);
    assert.equal((allHtml.match(/class="k-row"/g) ?? []).length, 3, 'single-column hairline .k-row per project');
    assert.doesNotMatch(allHtml, /k-pcards|k-pcard/, 'no dense card grid on AllHome');
    assert.doesNotMatch(allHtml, /k-mark-done/, 'active/idle/problem projects do not render done checkmark on AllHome');
  });

  test('CommandBar keyboard flow: ArrowDown updates aria-activedescendant, Enter invokes selected command, Escape closes and stops propagation', async () => {
    const dom = createSpatialDom(1440, 900);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const ran: string[] = [];
    let closed = 0;
    let bubbledEsc = 0;
    dom.container.addEventListener('keydown', (e: any) => {
      if (e.key === 'Escape') {
        bubbledEsc += 1;
      }
    });
    const cmds = [
      { label: 'First', hint: 'Go to', icon: 'map', run: () => void ran.push('first') },
      { label: 'Second', hint: 'Go to', icon: 'bell', run: () => void ran.push('second') },
    ];
    try {
      await act(async () => {
        root.render(<CommandBar open commands={cmds} onClose={() => void (closed += 1)} />);
        await flush();
      });
      const input = dom.container.querySelector('[id="relay-command"]');
      assert.ok(input, 'command input mounted');
      assert.equal(input!.getAttribute('aria-activedescendant'), 'relay-cmd-0');
      await act(async () => {
        input!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true });
        await flush();
      });
      assert.equal(input!.getAttribute('aria-activedescendant'), 'relay-cmd-1');
      await act(async () => {
        input!.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.equal(closed, 1, 'Escape calls onClose');
      assert.equal(bubbledEsc, 0, 'Escape stops propagation');
      await act(async () => {
        input!.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
        await flush();
      });
      assert.deepEqual(ran, ['second'], 'Enter runs active second command');
      assert.equal(closed, 2, 'Enter closes command bar');
    } finally {
      await act(async () => {
        root.unmount();
      });
      KEPT.clear();
      dom.restore();
    }
  });
});

suite('Token spend: one quiet phrase on a slice\'s page, what it is made of under More details', () => {
  const spent = { input: 16_500_000, cacheRead: 15_000_000, output: 477_000, total: 16_977_000, byRole: { build: { input: 12_000_000, cacheRead: 10_000_000, output: 400_000, total: 12_400_000 }, review: { input: 4_500_000, cacheRead: 5_000_000, output: 77_000, total: 4_577_000 } } };
  const page = (tokens?: unknown) => {
    const made = entriesOf(plan(milestone({ slices: [slice('11-spend.md', 'Spend', 'Build', { record: record('building', tokens ? { tokens } : {}) as never })] })))[0];
    return renderToStaticMarkup(<SlicePage bridge={bridge} entry={made} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
  };

  test('counts are short: 950, 477k, 17.0M, 1.2B', () => {
    assert.deepEqual([0, 950, 999, 1_000, 476_600, 999_499, 999_500, 16_977_000, 1_234_000_000].map(tokenCount), ['0', '950', '999', '1k', '477k', '999k', '1.0M', '17.0M', '1.2B']);
    assert.equal(tokensSaid(spent), '17.0M tokens');
    assert.equal(tokenSplit(spent), '16.5M in (15.0M from cache) · 477k out');
    assert.equal(tokenSplit({ input: 900, cacheRead: 0, output: 40, total: 940 }), '900 in · 40 out');
  });

  test('a slice with recorded spend says it once, by where it belongs, with what it is made of a hover away', () => {
    const html = page(spent);
    assert.match(html, /· <span title="16\.5M in \(15\.0M from cache\) · 477k out">17\.0M tokens<\/span>/);
    assert.equal(html.match(/tokens</g)?.length, 1, 'said once on the page');
    assert.doesNotMatch(html, /style="/, 'no style written by hand');
  });

  test('More details holds the whole and its build and its check; a slice with none says nothing of tokens', () => {
    assert.deepEqual(tokenRows(spent as never), [
      ['Tokens', '17.0M tokens · 16.5M in (15.0M from cache) · 477k out'],
      ['Build tokens', '12.4M tokens · 12.0M in (10.0M from cache) · 400k out'],
      ['Check tokens', '4.6M tokens · 4.5M in (5.0M from cache) · 77k out'],
    ]);
    assert.deepEqual(tokenRows({ input: 10, cacheRead: 0, output: 5, total: 15 }), [['Tokens', '15 tokens · 10 in · 5 out']]);
    assert.deepEqual(tokenRows(undefined), []);
    assert.doesNotMatch(page(), /tokens/);
  });
});
