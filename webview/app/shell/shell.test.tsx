import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Board } from './Board';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import { agentsAsking, chatsAsking, chatsAtWork, needsOf, workToAdd } from '../../../src/shared/needs';
import { matchCommands } from '../next/CommandBar';
import { RunControl, runningOf, type Asked } from '../next/RunControl';
import { chatNeeds } from '../next/Needs';
import { GitGraphView, layoutGraph, ownersOf, plainSubject } from '../next/GitGraph';
import type { GitCommit } from '../../../src/shared/contracts/git';
import { RoadmapList, sliceAction } from '../next/Roadmap';
import { mapLayout } from './Roadmap';
import { HomePage, homeActions } from './Home';
import { switchKey } from './ProjectSwitch';
import { initialsOf } from '../projects';
import { AgentList, AgentSide, ChatList, MilestonePage, TopicList, TopicSide } from './Sections';
import { movedFrom } from '../next/GitPanel';
import { FileRow, splitActions } from '../kit';
import { Markdown } from '../Markdown';
import { starting, withSlice } from '../actions';
import { ProductList, ProductPage, type ProductPick } from './Product';
import { CANVASED, LISTED, SECTIONS, START, commandsOf, go, milestoneRow, shown, toastMs, type Place, type View } from './Shell';
import { Inline, NeedPage, SLICE_TABS, SliceItem, SliceList, SlicePage, SliceSide, checkStanding, knowledgeByAgent } from './Slices';
import { cellOf, countOf, doneThisWeek, milestoneLine, milestoneNow, projectLine, upNext, actionOf, boardColumnOf, boardMove, tagOf, listedKeys, markOf, agentsOf, agoOf, chatRows, checksOf, deletedSaid, entriesOf, firstSlice, groupOf, inGroup, numberOf, oldChats, onTheWay, pathFor, phaseOf, reachedAt, standingOf, tasksFor, tasksOf, timelineOf, withQuestions, worksOn, type SliceEntry } from './model';

const noop = () => undefined;
const MIN = 60_000;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();
const record = (state: 'building' | 'checking' | 'reviewing' | 'awaiting' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({ id: `rec-${state}`, project: '/w', specPath: 'x', state, reason: null, runId: `run-${state}`, mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: NOW - 60 * MIN, updatedAt: NOW - 3 * MIN, detail: '', tries: null, retry: null, ...extra });
const slice = (file: string, title: string, line: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${file}`, specFile: file, title, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 4 }, report: null, landing: null, noTests: false, runId: null, sessionId: null, line, ...extra });
const slices = [
  slice('01-core.md', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', { record: record('done', { mergeCommit: '3f2a91c', mergedInto: 'milestone/v1', mergedAt: NOW - 120 * MIN, updatedAt: NOW - 120 * MIN }) as never, chatId: 'chat-1' }),
  slice('02-queue.md', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', { record: record('merging', { detail: 'settling a clash in index.ts, then the tests again', updatedAt: NOW - 1 * MIN }) as never, chatId: 'chat-2' }),
  slice('03-grid.md', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', { record: record('failed', { reason: 'the tests still fail after 3 tries (npm test)', retry: 'build', tries: { n: 3, of: 3 }, updatedAt: NOW - 12 * MIN }) as never, chatId: 'chat-3' }),
  slice('04-prompts.md', 'Prompts', 'Plan · agreed, ready to build'),
  slice('05-arcs.md', 'Arcs', 'Plan · to agree', { status: 'draft' }),
  slice('06-voices.md', 'Voices', 'Plan · waits for Prompts', { blockedOn: ['Prompts'] }),
  slice('07-timeline.md', 'Timeline', 'Build · try 2 of 3, fixing what the review asked for', { record: record('building', { detail: 'try 2 of 3, fixing what the review asked for', tries: { n: 2, of: 3 }, sentBack: [{ n: 1, at: NOW - 6 * MIN, why: 'review', by: [{ agent: 'Reviewer', said: 'Rename **it** to parse.' }, { agent: 'UIDesigner', said: null }], command: null, state: 'fixing' }], updatedAt: NOW - 5 * MIN }) as never }),
  slice('08-stitcher.md', 'Stitcher', 'Plan · to agree', { status: 'draft', blockedOn: ['Timeline'] }),
];
const milestone = (extra: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'v1', title: 'Foundation', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: slices.length, done: 1, canPlan: false, ready: ['.relay/milestones/v1/04-prompts.md'], serial: false, next: null, planning: null, slices, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null }, ...extra });
const plan = (m: PlanMilestone = milestone()): Plan => ({ title: 'WAN Editor roadmap', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: slices.length, done: 1, milestones: [m] });
const entries = entriesOf(plan());
const entry = (n: string) => entries.find((candidate) => candidate.n === n) as (typeof entries)[number];
const event = (seq: number, kind: SliceEvent['kind'], state: SliceEvent['state'], text: string, minutesAgo: number): SliceEvent => ({ seq, sliceId: 's', runId: 'r', at: NOW - minutesAgo * MIN, kind, state, text });
const history = [event(1, 'state', 'building', '', 40), event(2, 'state', 'checking', '', 20), event(2.5, 'state', 'reviewing', '', 15), event(3, 'state', 'merging', '', 10), event(4, 'clash', null, 'a clash in index.ts was settled by its builder', 8), event(5, 'state', 'failed', 'the tests fail once it is combined with what was merged before it', 6), event(6, 'retry', null, 'merging it was tried again', 4), event(7, 'state', 'merging', '', 4), event(8, 'state', 'done', 'merged into milestone/v1 as 3f2a91c', 2)];
const node = (id: string, kind: 'lead' | 'agent' | 'tests', agent: string, title: string, word: string, tone: 'done' | 'working' | 'waiting' | 'failed' | 'idle', activity = '') => ({ id, kind, agent, title, role: 'build', state: 'working', word, tone, attempt: 1, loopId: null, sessionId: null, startedAt: 0, endedAt: null, activity, detail: {} }) as never;
const job = { runId: 'r', title: 'Job queue', nodes: [node('n0', 'lead', 'Lead', '', 'Working', 'working'), node('n1', 'agent', 'Coder', 'Build the queue', 'Built', 'done'), node('n2', 'tests', '', 'npm test', 'Checked', 'done'), { ...(node('n3', 'agent', 'Critic', 'Review the queue', 'Reviewing', 'working', 'Reading queue.service.ts') as object), role: 'review' }], edges: [] } as unknown as JobView;
const sliceAct = { agree: noop, retry: noop, openChat: noop, openFile: noop, openAgent: noop, remove: noop, approve: noop, requestChanges: noop, fix: noop, settle: noop, setAside: noop, refine: noop };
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

  test('it is listed once: needing you (failed, or its plan is next to agree), active, up next, done, or waiting its turn', () => {
    assert.deepEqual(entries.map((candidate) => [candidate.n, candidate.group]), [['01', 'done'], ['02', 'active'], ['03', 'needs'], ['04', 'next'], ['05', 'needs'], ['06', 'later'], ['07', 'active'], ['08', 'needs']]);
    // Approved with merging by itself turned off: it waits for the owner
    assert.equal(groupOf(slice('x.md', 'X', '', { record: record('merging', { detail: 'waiting for you: merging by itself is turned off', mergeWaits: true }) as never }), milestone()), 'needs');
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

suite('The full layout: a slice\'s history, tasks and agents', () => {
  test('the timeline is its history, earliest first, in plain words', () => {
    assert.deepEqual(timelineOf(history).map((item) => [item.title, item.tone, item.detail]), [
      ['Moved to Build', 'plain', ''],
      ['Moved to Test', 'plain', ''],
      ['Moved to Code Review', 'plain', ''],
      ['Moved to Merging', 'plain', ''],
      ['Clash settled', 'plain', 'A clash in index.ts was settled by its builder.'],
      ['Failed', 'bad', 'The tests fail once it is combined with what was merged before it.'],
      ['Retried', 'plain', 'Merging it was tried again.'],
      ['Moved to Merging', 'plain', ''],
      ['Done', 'ok', 'Merged into milestone/v1 as 3f2a91c.'],
    ]);
    // What an agent in a chat asked Relay to do with it is told, with who
    assert.deepEqual(timelineOf([event(1, 'asked', null, 'Lead, in the chat "Fix parser", asked for it to be tried again', 1)]).map((item) => [item.title, item.detail]), [['Asked for by an agent', 'Lead, in the chat "Fix parser", asked for it to be tried again.']]);
    // The slice page's tabs, and the knowledge its agents were given, one group for each agent of each build
    assert.deepEqual(SLICE_TABS.map(([, label]) => label), ['Overview', 'Evidence', 'Changes', 'History', 'Git', 'Knowledge']);
    const given = (sessionId: string, agent: string, topic: string, runId = 'r2') => ({ sessionId, agent, role: 'build' as const, task: null, runId, current: runId === 'r2', topic, full: true, hash: 'h', at: 1, characters: 400, notResent: 0 });
    assert.deepEqual(knowledgeByAgent([given('s1', 'Coder', 'old', 'r1'), given('s2', 'Coder', 'queue'), given('s3', 'Reviewer', 'queue'), given('s2', 'Coder', 'media')]).map((group) => [group.agent, group.current, group.rows.map((row) => row.topic)]), [
      ['Coder', false, ['old']],
      ['Coder', true, ['queue', 'media']],
      ['Reviewer', true, ['queue']],
    ]);
    assert.deepEqual(timelineOf([event(1, 'state', 'building', 'built again', 1), event(2, 'clash', null, 'a clash in a.ts could not be settled', 0)]).map((item) => [item.title, item.tone]), [['Build started again', 'plain'], ['Clash not settled', 'bad']]);
    assert.deepEqual(timelineOf([]), []);
    // Back in Build from its review or its tests: said as what happened, with who sent it back and the try that began
    assert.deepEqual(
      timelineOf([event(1, 'state', 'building', 'sent back by its review (Reviewer, UIDesigner): try 2 of 3', 2), event(2, 'state', 'building', 'sent back by its tests: try 3 of 3', 1), event(3, 'state', 'building', 'sent back: try 2 of 3', 0)]).map((item) => [item.title, item.detail]),
      [['The review asked for changes', 'Reviewer and UIDesigner sent it back. Try 2 of 3 started.'], ['The tests failed', 'Try 3 of 3 started.'], ['Sent back to be built again', 'Try 2 of 3 started.']],
    );
    // Work on a slice after it was merged is said to be a follow-up, with what it is for
    assert.deepEqual(timelineOf([event(9, 'state', 'building', 'a follow-up after it was merged: Clear button font size', 1)]).map((item) => [item.title, item.detail]), [['A follow-up was started', 'After it was merged: Clear button font size.']]);
    assert.deepEqual(reachedAt(history), { build: NOW - 40 * MIN, test: NOW - 20 * MIN, review: NOW - 15 * MIN, merging: NOW - 4 * MIN, failed: NOW - 6 * MIN, done: NOW - 2 * MIN });
  });

  test('"on the way here" gives its tries, a clash and its retries; nothing when there was none', () => {
    assert.equal(onTheWay(slices[2], history), '3 tries of 3. A clash in index.ts was settled by its builder. Retried once.');
    assert.equal(onTheWay(slices[3], []), '');
  });

  test('tasks are what its job handed out, with who has each; agents are listed once with what they are doing', () => {
    assert.deepEqual(tasksOf(job).map((task) => [task.title, task.who, task.state]), [['Build', 'Coder', 'done'], ['Run the tests', 'Relay', 'done'], ['Code review', 'Critic', 'work']]);
    // A job's work is named by what kind it is, not by the slice's title again; the title as written is kept beside it
    const named = (role: string, title: string, kind = 'agent') => ({ ...(node('x', kind as never, 'A', title, 'Did', 'done') as object), role });
    assert.deepEqual(
      tasksOf({ runId: 'r', title: 't', edges: [], nodes: [named('build', 'M4 05: Ans key, Copy and Paste on screen'), named('other', 'node --test calculator/', 'tests'), named('review', 'Review: M4 05: Ans key (round 1)'), named('build', 'M4 05: Ans key, Copy and Paste on screen'), named('review', 'Review: M4 05: Ans key (round 2)'), named('other', 'Knowledge: quick check of Basic Mathematics'), named('check', 'M4 04: Browser audit of the tape panel'), named('other', 'Settle a clash: the milestone M4')] } as unknown as JobView).map((task) => task.title),
      ['Build', 'Run the tests', 'Code review', 'Fix what the review found', 'Code review, try 2', 'Update the knowledge', 'Browser audit of the tape panel', 'Settle a merge clash'],
    );
    assert.equal(tasksOf(job)[0].full, 'Build the queue');
    assert.deepEqual(agentsOf(job), [{ name: 'Lead', line: 'Running the job', working: true, sessionId: null }, { name: 'Coder', line: 'Built: Build the queue', working: false, sessionId: null }, { name: 'Critic', line: 'Reading queue.service.ts', working: true, sessionId: null }]);
    assert.deepEqual([tasksOf(undefined), agentsOf(undefined)], [[], []]);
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
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={failed} tab="overview" onTab={noop} act={sliceAct} history={[]} job={undefined} now={NOW} />);
    assert.match(html, /<span class="k-chip k-chip-needs">Waits for your answer<\/span><\/div><h1 class="k-heading">Scrapbook grid<\/h1>/);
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

suite('Your Review: the owner\'s own review of an outcome', () => {
  const waiting = slice('09-export.md', 'Export presets', 'Your Review · R1 waits for you', {
    record: record('awaiting', { detail: 'R1 waits for you', updatedAt: NOW - 2 * MIN }) as never,
    outcome: 'Presets can be saved and loaded.',
    checks: [{ id: 'c1', text: 'A preset is saved', kind: 'tests', status: 'met', why: null, evidence: ['a.test.ts'] }, { id: 'c2', text: 'A preset loads', kind: 'product', status: 'met', why: null, evidence: [] }],
    revisions: [{ n: 1, commit: 'a1b2c3d', at: NOW - 2 * MIN, met: 2, total: 2, current: true }],
  } as never);
  const made = entriesOf({ ...plan(milestone({ slices: [waiting] })), outcomeReview: 'slice' })[0];
  const render = (tab: 'overview' | 'evidence' | 'history' | 'git', act = sliceAct) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={made} tab={tab} onTab={noop} act={act} history={[event(1, 'state', 'building', '', 30), event(2, 'state', 'reviewing', '', 10), event(3, 'state', 'awaiting', '', 2)]} job={undefined} now={NOW} />);

  test('a slice in Your Review can be run before it is decided on: Run this slice comes first, and while it runs the box says what is running', () => {
    const key = `slice:${made.slice.specPath}`;
    const view = (run: Record<string, unknown> | null, targets = [{ key: 'main', title: 'main (what is merged)' }, { key, title: 'x (your review)' }]) => ({ recipe: { start: 'npm start', stop: 'npm stop' }, problem: null, targets, run }) as never;
    const started: string[] = [];
    const page = (product: unknown, asked?: Asked) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={made} tab="evidence" onTab={noop} act={{ ...sliceAct, run: runningOf(product as never, { start: (target) => void started.push(target), stop: noop, open: noop, log: noop, setup: noop }, asked) }} history={[]} job={undefined} now={NOW} />);
    // Not running: the way to look at it comes before Approve
    assert.match(page(view(null)), /<div class="k-line"><button type="button" class="k-btn"[^>]*title="Runs this slice from its own copy, on a copy of your data: it is not in your project yet\."[^>]*>.*?Run this slice<\/button><button type="button" class="k-btn k-btn-primary">Approve R1<\/button><button type="button" class="k-btn">Ask for changes<\/button>/);
    // Running: where, that it is not merged, and that deciding stops it; Open it and Stop take the button's place
    const running = page(view({ target: key, state: 'running', url: 'http://localhost:5173', reason: null, copied: true, startedAt: NOW }));
    assert.match(running, /Running slice \d+ at http:\/\/localhost:5173 · not in your project yet · on a copy of your data\. It stops when you approve or ask for changes\./);
    assert.match(running, />Open it<span[^>]*><\/span><\/button><button type="button" class="k-btn">Stop running it<\/button><button type="button" class="k-btn k-btn-primary">Approve R1</);
    // Starting or stopping takes a while and is said: a button that cannot be pressed, and a line with a turning ring
    const starting = page(view({ target: key, state: 'starting', url: null, reason: null, copied: true, startedAt: NOW }));
    assert.match(starting, /Starting this slice\. It can take a moment….*<button type="button" class="k-btn" disabled="">.*Starting…<\/button><button type="button" class="k-btn k-btn-primary">Approve R1</);
    assert.match(page(view({ target: key, state: 'stopping', url: null, reason: null, copied: true, startedAt: NOW })), /Stopping it….*disabled="">.*Stopping…<\/button>/);
    // (what ran before is being stopped to make way for it)
    assert.match(page(view({ target: 'main', state: 'stopping', url: null, reason: null, copied: false, startedAt: NOW })), /disabled="">.*Stopping what was running…<\/button>/);
    // ONE running state for every button: a click (on either) shows on both at once, before the engine has answered,
    // and the engine's word shows on both the same way
    const acts = { start: noop, stop: noop, open: noop, log: noop, setup: noop };
    const both = (product: unknown, asked?: Asked) => [renderToStaticMarkup(<RunControl run={runningOf(product as never, acts, asked)} />), page(product, asked)];
    for (const html of both(view(null), { what: 'start', target: key })) {
      assert.match(html, /disabled="">.*Starting…<\/button>/);
      assert.doesNotMatch(html, />Start<|Run this slice/);
    }
    const up = view({ target: key, state: 'running', url: 'http://localhost:5173', reason: null, copied: true, startedAt: NOW });
    for (const html of both(up)) {
      assert.match(html, />Open it<span/);
      assert.doesNotMatch(html, />Start<|Run this slice|Starting…/);
    }
    for (const html of both(up, { what: 'stop' })) {
      assert.match(html, /disabled="">.*Stopping…<\/button>/);
      assert.doesNotMatch(html, />Stop<|Stop running it|Open it/);
    }
    // (stopped again: both offer to start it)
    const [home, box] = both(view({ target: key, state: 'stopped', url: null, reason: null, copied: true, startedAt: NOW }));
    assert.match(home, />Start<\/button>/);
    assert.match(box, /Run this slice<\/button>/);
    // Something else is running: starting this one says it stops that first
    assert.match(page(view({ target: 'main', state: 'running', url: null, reason: null, copied: false, startedAt: NOW })), /What is running now is stopped first\./);
    // No recipe, or its copy is gone: nothing is offered that cannot work
    assert.doesNotMatch(page(view(null, [{ key: 'main', title: 'main' }])), /Run this slice/);
    assert.doesNotMatch(page({ recipe: null, problem: null, targets: [], run: null }), /Run this slice/);
  });

  test('a slice the reviewers approved, when the owner reviews each slice, is in Your Review: it needs them, and says so the same way everywhere', () => {
    assert.deepEqual([made.phase, made.group, made.reviewed, standingOf(made)], ['yours', 'needs', true, { word: 'Ready for your review', tone: 'needs' }]);
    assert.deepEqual([markOf(made), sliceAction(waiting, milestone(), { build: noop, retry: noop }, noop)?.label], ['needs', 'Review']);
  });

  test('its page asks one thing, with Approve and Ask for changes; the evidence is under it on Evidence', () => {
    const overview = render('overview');
    assert.match(overview, /Waiting on you<\/h2><section class="k-box rl-review">.*?Ready for your review<\/span>.*?<h3>Does it do what you asked\?<\/h3><p class="rl-outcome">Presets can be saved and loaded\.<\/p>.*?2 of 2 checks met\. Approving puts it into your project\. Asking for changes sends it back to Build with your words\./);
    assert.match(overview, /<button[^>]*>Approve R1<\/button><button[^>]*>Ask for changes<\/button><button[^>]*>See the evidence<\/button>/);
    const evidence = render('evidence');
    assert.match(evidence, /Approve R1<\/button><button[^>]*>Ask for changes<\/button><\/div><\/section>.*?<span>Checks<\/span>/);
    assert.doesNotMatch(evidence, /See the evidence/);
    // Its path has the owner's step in it, between Code Review and Merging; its revision says it waits for them
    assert.deepEqual([...render('overview').matchAll(/<li class="rl-step rl-step-(\w+)"[^>]*>(?:<svg.*?<\/svg>|<span[^>]*><\/span>)?([^<]+)<\/li>/g)].map((m) => `${m[2]}:${m[1]}`), ['Plan:past', 'Build:past', 'Test:past', 'Code Review:past', 'Your Review:you', 'Merging:ahead', 'Done:ahead']);
    assert.match(render('history'), /<b>Waits for your review<\/b>/);
    assert.deepEqual(pathFor(false), ['plan', 'build', 'test', 'review', 'merging', 'done']);
  });

  test('the owner\'s verdicts are in its timeline and on its revisions, in their own words', () => {
    assert.deepEqual(timelineOf([event(1, 'review', null, 'you asked for changes to R1: The button is too small.', 9), event(2, 'review', null, 'you approved the outcome of R2', 1)]).map((item) => [item.title, item.detail, item.tone]), [['You asked for changes', 'R1: The button is too small.', 'plain'], ['You approved it', 'R2.', 'ok']]);
    const told = { ...made, phase: 'done' as const, slice: { ...waiting, revisions: [{ n: 1, commit: 'a', at: NOW - 30 * MIN, met: 2, total: 2, current: false, outcome: 'changes' as const, outcomeText: 'The button is too small.', outcomeAt: NOW - 20 * MIN }, { n: 2, commit: 'b', at: NOW - 5 * MIN, met: 2, total: 2, current: true, outcome: 'approved' as const, outcomeAt: NOW - 3 * MIN }] } };
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={told as never} tab="history" onTab={noop} act={sliceAct} history={[]} job={undefined} now={NOW} />);
    assert.match(html, /aria-label="R2 · current".*?<b>Put up as R2<\/b>.*?<b>You approved it<\/b><span class="rl-w">3m ago<\/span>.*?aria-label="R1 · replaced by R2".*?<b>You asked for changes<\/b>.*?&quot;The button is too small\.&quot;/);
  });

  test('a finished milestone that waits for the owner: one row under Needs you, and its page asks with Approve and Ask for changes', () => {
    const awaiting = milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'awaiting', reason: null, mergeCommit: null, mergedAt: null } });
    const calls: string[] = [];
    const row = milestoneRow(awaiting, { retryMilestone: noop, commitFirst: noop, approveMilestone: (id) => void calls.push(`approve:${id}`) }, () => void calls.push('open'));
    assert.deepEqual([row.status, row.title, row.actions.map((action) => action.label)], ['needs', 'Foundation is ready for your review', ['Approve the milestone', 'Open the milestone']]);
    row.actions.forEach((action) => action.run());
    assert.deepEqual(calls, ['approve:v1', 'open']);
    const html = renderToStaticMarkup(<MilestonePage milestone={awaiting} entries={entries} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={{ retry: noop, retryMilestone: noop, commitFirst: noop }} onSlice={noop} now={NOW} />);
    assert.match(html, /Waiting on you<\/h2><section class="k-box rl-review">.*?<h3>Does the milestone do what you asked\?<\/h3>.*?Approving merges the milestone into <code>main<\/code> by itself.*?<button[^>]*>Approve the milestone<\/button><button[^>]*>Ask for changes<\/button>/);
    // It can be run before it is decided on, from its own box, from the same running state as Home's Run and a slice's box
    const product = (run: Record<string, unknown> | null) => ({ recipe: { start: 'npm start', stop: 'npm stop' }, problem: null, targets: [{ key: 'main', title: 'main' }, { key: 'v1', title: 'Foundation (in progress)' }], run }) as never;
    const acts = { start: noop, stop: noop, open: noop, log: noop, setup: noop };
    const reviewed = (view: unknown, asked?: Asked) => renderToStaticMarkup(<MilestonePage milestone={awaiting} entries={entries} actions={{ planMilestone: noop, openChat: noop, build: noop } as never} more={{ retry: noop, retryMilestone: noop, commitFirst: noop }} onSlice={noop} now={NOW} run={runningOf(view as never, acts, asked)} />);
    assert.match(reviewed(product(null)), /<button type="button" class="k-btn"[^>]*title="Runs this milestone&#x27;s work so far[^"]*"[^>]*>.*?Run this milestone<\/button><button[^>]*>Approve the milestone<\/button>/);
    assert.match(reviewed(product(null), { what: 'start', target: 'v1' }), /disabled="">.*Starting…<\/button><button[^>]*>Approve the milestone</);
    const up = reviewed(product({ target: 'v1', state: 'running', url: 'http://localhost:5173', reason: null, copied: true, startedAt: NOW }));
    assert.match(up, /Running this milestone at http:\/\/localhost:5173 · not in your project yet · on a copy of your data\. It stops when you approve\./);
    assert.match(up, />Open it<span[^>]*><\/span><\/button><button type="button" class="k-btn">Stop running it<\/button><button[^>]*>Approve the milestone</);
    // (and Home's Run says the same of it at the same moment)
    assert.match(renderToStaticMarkup(<RunControl run={runningOf(product({ target: 'v1', state: 'running', url: 'http://localhost:5173', reason: null, copied: true, startedAt: NOW }), acts)} />), />Stop<\/button>.*Running at http:\/\/localhost:5173/);
    // Every box that asks for approval offers a way to look first: there is no ReviewCard without one
    assert.doesNotMatch(html, /Run this milestone/, 'no running state was given here: nothing is offered that cannot work');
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
    assert.match(html, /^<header class="k-pagebar"><h2>Home<\/h2><\/header><div id="run"><\/div><section class="k-panel k-panel-plain" aria-label="Needs you" data-open="true"><div class="k-ph"><button type="button" class="k-ph-toggle k-ph-whole" aria-expanded="true"[^>]*><span class="codicon codicon-chevron-down k-chev" aria-hidden="true"><\/span><span class="k-ph-title">Needs you<\/span><span class="k-ph-hint">4 to decide<\/span><\/button><\/div><div class="k-pb">/);
    // Each slice: how it stands as a dot (a spinner while worked on), its title, how long ago it moved, then one line: its milestone and what is happening
    const items = [...html.matchAll(/<button type="button" class="rl-item rl-item-slice rl-is-(\w+)"( aria-current="true")? title="([^"]*)"><span class="(?:rl-dot rl-dot-\w+|k-spin rl-dot)" aria-hidden="true"><\/span><b>(.*?)<\/b><span class="rl-ago">(.*?)<\/span><span class="rl-sub[^"]*">(.*?)<\/span>/g)].map((m) => [m[4], m[1], m[3], m[6], m[5], !!m[2]]);
    assert.deepEqual(items, [
      ['Scrapbook grid', 'bad', 'Failed: Scrapbook grid', 'v1 · failed, The tests still fail after 3 tries (npm test)', '12m ago', true],
      ['Arcs', 'needs', 'Planned · not agreed: Arcs', 'v1 · Planned · not agreed', '', false],
      // (a plan to agree needs you even while it waits for another slice)
      ['Stitcher', 'needs', 'Planned · not agreed: Stitcher', 'v1 · Planned · not agreed', '', false],
      ['Job queue', 'work', 'Merging: Job queue', 'v1 · merging, Settling a clash in index.ts, then the tests again', '1m ago', false],
      ['Timeline', 'work', 'Building: Timeline', 'v1 · building, Try 2 of 3, fixing what the review asked for', '5m ago', false],
    ]);
    // Something that needs you and is not a slice is one plain item; its buttons are on its own page, in the middle
    assert.match(html, /<button type="button" class="rl-item rl-item-need"><span class="rl-dot rl-dot-needs" aria-hidden="true"><\/span><b>Foundation is ready to merge: commit first<\/b><span class="rl-ago"><\/span><span class="rl-sub">Commit first: your uncommitted changes to notes\.txt are in the way\.<\/span><\/button>/);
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
    assert.match(shut, /aria-label="Needs you" data-open="false">.*<span class="k-ph-hint">4 to decide<\/span>.*aria-label="Working" data-open="false">.*<span class="k-ph-hint">2 at work<\/span>/);
    assert.match(renderToStaticMarkup(<SliceList entries={entries} selected=".relay/milestones/v1/01-core.md" onPick={noop} others={[]} now={NOW} />), /aria-label="Done" data-open="true">/);
    const quiet = renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} now={NOW} />);
    assert.match(quiet, /Nothing needs you\..*Nothing is being worked on\./);
    assert.doesNotMatch(quiet, /Done|Up next|New chat/);
    // New chat is in Home's heading when the layout has room for it there
    // (outlined, with a +: the page's one main button is the page's own)
    assert.match(renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} onNewChat={noop} now={NOW} />), /^<header class="k-pagebar"><h2>Home<\/h2><button type="button" class="k-btn"><span class="codicon codicon-add" aria-hidden="true"><\/span>New chat<\/button><\/header>/);
  });

  const page = (n: string, tab: Parameters<typeof SlicePage>[0]['tab'] = 'overview', events: SliceEvent[] = [], view: JobView | undefined = undefined) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={entry(n)} tab={tab} onTab={noop} act={sliceAct} history={events} job={view} now={NOW} />);

  test('the page: its phase, its milestone and branch, its number and title, its one line, its steps and its tabs', () => {
    const html = page('02', 'overview', history, job);
    assert.match(html, /^<h1 class="k-page-title">Job queue<\/h1><footer class="editor-actions"><button type="button" class="k-btn"[^>]*>.*?Review plan<\/button><button type="button" class="k-btn">Open its chat<\/button><\/footer><div class="k-about"><div class="k-line"><span class="k-hint">Foundation · slice 02 <code class="k-code">milestone\/v1<\/code> ?<\/span><span class="k-chip k-chip-work">Merging<\/span><\/div><h1 class="k-heading">Job queue<\/h1>/);
    assert.match(html, /<p class="k-lede">Merging · settling a clash in index\.ts, then the tests again<\/p>/);
    assert.deepEqual([...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`), ['Overview:true', 'Evidence:false', 'Changes:false', 'History:false', 'Git:false', 'Knowledge:false']);
    // How far it is is the row of steps under its title, on every tab: no bar, no list of phases. Nothing waits on the owner while it is merged
    assert.match(html, /<p class="k-lede">.*?<\/p><\/div><ol class="rl-steps" aria-label="Where it is">.*?<li class="rl-step rl-step-now" aria-current="step"[^>]*><span class="k-spin rl-dot" aria-hidden="true"><\/span>Merging<\/li>.*?<\/ol><div class="k-tabs"/);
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

  test('Overview says what waits on the owner, with the one thing to do: Retry, or Agree the plan; a ready slice points to the Roadmap', () => {
    const failed = page('03');
    assert.match(failed, /<span class="k-chip k-chip-bad">Failed<\/span><\/div><h1 class="k-heading">Scrapbook grid<\/h1>/);
    // A failure is never a line and a Retry: Lead can be given it, and "Try again" says what it runs
    assert.match(failed, /<h2 class="rl-s">Waiting on you<\/h2><section class="k-box k-box-bad rl-failure">.*<h3>The tests still fail after 3 tries \(npm test\)\.<\/h3>.*>Fix it with Lead<\/button>.*>Try again<\/button>.*>Open its chat<\/button>/);
    assert.doesNotMatch(failed, />Retry<\/button>/);
    const failing = (failure: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('03'), slice: { ...slices[2], record: { ...(slices[2].record as object), ...more, failure: { owner: null, branch: null, again: 'Trying again builds it again, with what went wrong told to its builder.', output: null, tried: [], ...failure } } as never } }} tab="overview" onTab={noop} act={sliceAct} history={[]} job={undefined} now={NOW} />);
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
    const agree = page('05');
    assert.match(agree, /<span class="k-chip k-chip-needs">Planned · not agreed<\/span>/);
    // (its one button, Agree the plan, is in the bar: the note under the tabs says what is asked, with no second button)
    assert.match(agree, /<footer class="editor-actions">.*>Agree the plan<\/button><\/footer>/);
    assert.match(agree, /<section class="k-box k-box-needs"><h3>Waiting on you: agree its plan<\/h3>.*Are its checks the right ones\? Agreeing does not start anything: you start the build from the Roadmap\./);
    assert.equal((agree.match(/>Agree the plan<\/button>/g) ?? []).length, 1);
    assert.doesNotMatch(agree, /Open its chat/, 'it has no chat yet');
    const ready = page('04');
    // Building is started from the Roadmap: never from here, and never by agreeing
    assert.match(ready, /<h3>Ready to build<\/h3>.*Start it with Build, on its row in the Roadmap\./);
    assert.doesNotMatch(ready, /Build it/);
    assert.doesNotMatch(ready, /Waiting on you/);
    // (one waiting for another slice says nothing on its Overview)
    assert.doesNotMatch(page('06'), /Waits for Prompts\./);
    const back = page('07');
    // (no box saying how it stands while it is worked on: the steps above the tabs say it)
    assert.doesNotMatch(back, /Next, by itself/);
    // Sent back by its review: the step that sent it back says so, which try this is stands beside the steps, and
    // who asked for what is listed under it, each reviewer's own words under its name
    assert.match(back, /<li class="rl-step rl-step-back" title="[^"]*It sent the slice back to be fixed[^"]*">.*Code Review<span class="rl-step-note">sent it back<\/span><\/li>.*<li class="rl-step rl-step-try" title="It was sent back once\. It gets 3 tries before Relay stops and asks\.">Try 2 of 3<\/li>/);
    assert.match(back, /<span>Sent back<\/span><b>once<\/b>.*<span class="k-chip k-chip-accent">Try 1<\/span><b>Reviewer and UIDesigner asked for changes<\/b>.*<span class="k-chip k-chip-accent">Being fixed<\/span>/);
    assert.match(back, /<summary><b>Reviewer<\/b><span class="rl-muted">what it asked for<\/span><\/summary>.*Rename <strong>it<\/strong> to parse\..*<summary><b>UIDesigner<\/b><span class="rl-muted">what it asked for was not kept<\/span><\/summary>/);
    // (a slice that was never sent back shows none of it)
    assert.doesNotMatch(page('06'), /Sent back|rl-step-try|sent it back/);
    // (in its History the same is a step of its story, with each reviewer's words under it)
    assert.match(page('07', 'history'), /<b>The review asked for changes<\/b>.*Reviewer and UIDesigner sent it back\..*<summary><b>Reviewer<\/b><span class="rl-muted">what it asked for<\/span><\/summary>/);
    const done = page('01');
    assert.match(done, /<code class="k-code">3f2a91c<\/code><\/span><span class="k-chip k-chip-done">Done<\/span>/);
    // (no box on a done slice's Overview: its steps say it is merged, and its receipt is in the bar)
    assert.doesNotMatch(done, /Done\. Merged into/);
    // (nothing out of the ordinary happened on its way: nothing is said of it)
    assert.doesNotMatch(done, /On the way here|Work complete/);
    // No More menu on a slice's page (the owner, 2026-11-28): no receipt, no Delete; and no Review plan once it is done
    assert.deepEqual([done, agree, failed, page('07'), page('02')].map((html) => /k-menu|Its receipt|>Delete</.test(html)), [false, false, false, false, false]);
    assert.deepEqual([done, agree].map((html) => /Review plan/.test(html)), [false, true]);
  });

  test('the steps under its title show the path with where it is; a failed slice shows where it stopped; History says so when there is nothing', () => {
    // (on every tab: the same row, under the title)
    const marks = (html: string) => [...html.matchAll(/<li class="rl-step rl-step-(\w+)"(?: aria-current="step")? title="([^"]*)">(?:<svg.*?<\/svg>|<span[^>]*><\/span>)?([^<]+)<\/li>/g)].map((m) => `${m[3].replace('&amp;', '&')}:${m[1]}${/Reached ([^.]+)\./.test(m[2]) ? ` · ${(/Reached ([^.]+)\./.exec(m[2]) as RegExpExecArray)[1]}` : ''}${/It stopped here/.test(m[2]) ? ' · it stopped here' : ''}`);
    assert.deepEqual(marks(page('02', 'overview', history)), ['Plan:past', 'Build:past · 40m ago', 'Test:past · 20m ago', 'Code Review:past · 15m ago', 'Merging:now · 4m ago', 'Done:ahead']);
    assert.deepEqual(marks(page('03', 'evidence', [event(1, 'state', 'building', '', 30), event(2, 'state', 'checking', '', 20), event(3, 'state', 'failed', 'x', 12)])), ['Plan:past', 'Build:past · 30m ago', 'Test:bad · 20m ago · it stopped here', 'Code Review:ahead', 'Merging:ahead', 'Done:ahead']);
    assert.deepEqual(marks(page('01', 'history')), ['Plan:past', 'Build:past', 'Test:past', 'Code Review:past', 'Merging:past', 'Done:past']);
    assert.deepEqual(marks(page('04', 'overview')), ['Plan:now', 'Build:ahead', 'Test:ahead', 'Code Review:ahead', 'Merging:ahead', 'Done:ahead']);
    // (one whose plan waits for the owner's agreement is marked as waiting on them, in its Plan step)
    assert.deepEqual(marks(page('05', 'overview'))[0], 'Plan:you');
    // A slice from before evidence was kept points at its receipt; one not built yet says nothing of evidence
    assert.match(page('01', 'evidence'), /it is from before Relay kept evidence\.<\/span><\/div>/);
    // (under its tabs: the slice's own word for how it stands is in its header, above them)
    assert.doesNotMatch(page('04', 'evidence').split('class="k-tabs"')[1], /Open its receipt|class="k-chip k-chip-(done|bad|needs|work|quiet|agreed)"/);
    assert.match(page('01', 'history'), /<p class="rl-muted">Nothing has happened to it yet\.<\/p><\/div>$/);
    // (git has its own tab: History says nothing of branches)
    assert.doesNotMatch(page('01', 'history'), /Where it merges/);
    assert.match(page('01', 'git'), /<div class="k-stack"><section class="k-panel" aria-label="Where it merges" data-open="true">/);
    assert.match(page('04', 'git'), /Merges into<\/dt><dd><code class="k-code">milestone\/v1<\/code>, then <code class="k-code">main<\/code><\/dd>.*?<dt>Merged<\/dt><dd>Not yet<\/dd>.*It has no branch or worktree yet/);
    assert.match(page('01', 'git'), /Into <code class="k-code">milestone\/v1<\/code> as <code class="k-code">3f2a91c<\/code>/);
  });

  test('beside it: its agents, its tasks with how many are done, and its timeline numbered from the first', () => {
    const html = renderToStaticMarkup(<SliceSide entry={entry('02')} history={history.slice(0, 2)} job={job} now={NOW} onAgent={noop} />);
    assert.match(html, /<span>Agents<\/span><b>3<\/b>.*<b>Critic<\/b><span class="k-spin" aria-label="At work"><\/span><span class="rl-sub">Reading queue\.service\.ts<\/span>/);
    // What its job handed out is not listed: the steps say how far it is. (A plan with tasks of its own has them listed, below)
    assert.doesNotMatch(html, /<span>Tasks<\/span>/);
    assert.doesNotMatch(html, /class="rl-d"/, 'a move from one phase to the next needs no sentence under it');
    assert.match(html, /<span>Timeline<\/span><\/div><div class="rl-tl"><span class="rl-st rl-st-num" aria-hidden="true">1<\/span><b>Moved to Build<\/b>.*<span class="rl-st rl-st-num" aria-hidden="true">2<\/span><b>Moved to Test<\/b><span class="rl-w">20m ago<\/span>/);
    const planned = renderToStaticMarkup(<SliceSide entry={entry('04')} history={[]} job={undefined} now={NOW} onAgent={noop} />);
    assert.match(planned, /None yet: it has not been started\..*Nothing has happened yet\./);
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
  const at = (sliceNow: PlanSlice, tab: Parameters<typeof SlicePage>[0]['tab'], group = entry('07').group) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('07'), slice: sliceNow, group, phase: phaseOf(sliceNow) }} tab={tab} onTab={noop} act={sliceAct} history={[]} job={job} now={NOW} />);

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
    assert.doesNotMatch(html, /Agree the plan/, 'it is being built: its plan was agreed');
    // Before any review nothing is ruled: the checks say whether they are agreed
    const draft = at(planned({ record: null, status: 'draft', checks: planned({}).checks?.map((item) => ({ ...item, status: null })) }), 'evidence', 'needs');
    assert.match(draft, /<button type="button" class="k-btn k-btn-primary"[^>]*>Agree the plan<\/button><\/footer>.*<b class="">not agreed yet<\/b>/);
    assert.doesNotMatch(draft.split('class="k-tabs"')[1], /class="k-chip k-chip-(done|bad|needs|work|quiet|agreed)"/, 'nothing is built: a check says what it asks, not how it stands');
    assert.match(at(planned({ checks: planned({}).checks?.map((item) => ({ ...item, status: 'met' as const })) }), 'evidence'), /<b class="rl-ok-text">3 of 3 met<\/b>/);
    assert.match(at(planned({ outcome: null, checks: [], tasks: [] }), 'evidence'), /Its plan lists no checks\./);
    assert.match(at(planned({ hasSpec: false }), 'evidence'), /Its plan is not written yet/);
  });

  test('its outcome is under its title; Overview lists its plan\'s tasks, not its checks; a failed slice names the checks not met', () => {
    const html = at(planned({}), 'overview');
    assert.match(html, /<h1 class="k-page-title">Timeline<\/h1>.*<h1 class="k-heading">Timeline<\/h1><p class="k-lede">Shots are ordered on a timeline and stitched into one video\.<\/p>/);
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
    // Tasks: the plan's own when it lists any, else what its job handed out
    assert.deepEqual(tasksFor(planned({}), job).map((task) => [task.title, task.who, task.state]), [['Add the queue service', '', 'done'], ['Show the drawer', '', 'todo']]);
    assert.equal(tasksFor(planned({ tasks: [] }), job).length, 3);
    const side = renderToStaticMarkup(<SliceSide entry={{ ...entry('07'), slice: planned({}) }} history={[]} job={job} now={NOW} onAgent={noop} />);
    assert.match(side, /<span>Tasks<\/span><b>1 \/ 2<\/b><\/div><div class="rl-task"><span>Add the queue service<\/span>/);
  });

  test('Evidence: how many checks are met and the tests on this code, then one card per check with how it stands and what shows it; older evidence is folded. Revisions: R1, R2, the latest current', () => {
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
    assert.match(html, /aria-selected="true">Evidence<\/button><button[^>]*>Changes<\/button><button[^>]*>History<\/button>/);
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
    const revisions = at(withEvidence, 'history');
    assert.deepEqual([...revisions.matchAll(/<section class="k-panel" aria-label="(R\d) · (current|replaced by R\d)" data-open="true">.*?<code class="k-code">(\w+)<\/code>.*?<b>Put up as R\d<\/b>.*?<span class="rl-d">(\d of \d) checks met/g)].map((m) => [m[1], m[2], m[3], m[4]]), [['R2', 'current', 'e4f5a6b', '3 of 3'], ['R1', 'replaced by R2', 'a1b2c3d', '2 of 3']]);
  });

  test('with plan review off nothing waits to be agreed: a plan that can be built is up next', () => {
    const draft = slice('09-x.md', 'X', 'Plan · ready to build', { status: 'draft' });
    const ready = { ready: [draft.specPath] };
    assert.deepEqual([groupOf(draft, ready, 'required'), groupOf(draft, ready, 'off'), groupOf(draft, { ready: [] }, 'off')], ['needs', 'next', 'later']);
    assert.deepEqual(entriesOf({ ...plan(), planReview: 'off' }).filter((candidate) => candidate.group === 'needs').map((candidate) => candidate.n), ['03']);
  });
});

suite('The full layout: getting around', () => {
  const sliceView = (specPath: string): View => ({ kind: 'slice', specPath, tab: 'overview' });

  test('the rail has nine sections, Home first, with Settings last; five of them have a list, and Home, the Roadmap and the Board are drawn on the whole middle', () => {
    assert.deepEqual(SECTIONS.map(([, label]) => label), ['Home', 'Product', 'Roadmap', 'Board', 'Chats', 'Knowledge', 'Git', 'Agents', 'Subscriptions']);
    assert.deepEqual(LISTED, ['product', 'chats', 'agents', 'usage', 'knowledge']);
    assert.deepEqual(CANVASED, ['slices', 'roadmap', 'board']);
    // (closing the panel over them puts what was picked there away)
    assert.equal(shown(go.unpick(go.pick(go.section(START, 'roadmap'), sliceView('a.md')))), undefined);
    assert.deepEqual([START.section, START.over, START.opened, shown(START)], ['slices', [], false, undefined]);
  });

  test('left: only the rail changes the section, and each section keeps what was picked in it', () => {
    // A slice picked from the Roadmap is shown beside the roadmap: the section does not move to Home
    const onRoadmap = go.pick(go.section(START, 'roadmap'), sliceView('a.md'));
    assert.deepEqual([onRoadmap.section, shown(onRoadmap), onRoadmap.opened], ['roadmap', sliceView('a.md'), true]);
    const home = go.pick(go.section(onRoadmap, 'slices'), sliceView('b.md'));
    assert.deepEqual([home.section, shown(home)], ['slices', sliceView('b.md')]);
    // Back on the Roadmap, its panel stays closed until a slice is picked again (the owner, 2026-11-27); a section
    // with a list keeps its pick
    const again = go.section(home, 'roadmap');
    assert.deepEqual([shown(again), again.opened, again.over], [undefined, false, []]);
    const chat = go.section(go.pick(go.section(START, 'chats'), { kind: 'chat', id: 's1' }), 'roadmap');
    assert.deepEqual(shown(go.section(chat, 'chats')), { kind: 'chat', id: 's1' });
  });

  test('middle: a link in it opens in place, in the same section, and Back returns to what was shown before', () => {
    const at = go.pick(START, sliceView('a.md'));
    // Its chat, then a file the chat names, then an agent: each over the last
    const chat = go.open(at, { kind: 'chat', id: 's1' });
    const file = go.open(chat, { kind: 'file', path: 'src/a.ts', sessionId: 's1' });
    assert.deepEqual([file.section, shown(file)?.kind, file.over.length], ['slices', 'file', 2]);
    assert.deepEqual([shown(go.back(file))?.kind, shown(go.back(go.back(file))), go.back(go.back(file)).opened], ['chat', sliceView('a.md'), true]);
    // Back with nothing open over the pick: (narrow) to the list, the pick kept
    const list = go.back(go.back(go.back(file)));
    assert.deepEqual([list.opened, shown(list)], [false, sliceView('a.md')]);
    // Another pick from the list clears what was open over the last one
    assert.deepEqual(go.pick(file, sliceView('b.md')).over, []);
    // The rail too
    assert.deepEqual(go.section(file, 'agents').over, []);
  });

  test('what is in the middle can become something else in the same spot: a slice\'s other tab, a new chat that was started', () => {
    const at = go.pick(START, sliceView('a.md'));
    assert.deepEqual(shown(go.swap(at, { kind: 'slice', specPath: 'a.md', tab: 'history' })), { kind: 'slice', specPath: 'a.md', tab: 'history' });
    const fresh = go.open(at, { kind: 'chat', id: 'new' });
    const started = go.swap(fresh, { kind: 'chat', id: 's9' });
    assert.deepEqual([shown(started), started.over.length, shown(go.back(started))], [{ kind: 'chat', id: 's9' }, 1, sliceView('a.md')]);
  });

  test('the command bar: New chat, the slices under way, chats, every section, and the window; each goes straight there', () => {
    const went: string[] = [];
    const commands = commandsOf({ entries, chats: [{ id: 's1', title: 'Plan the Foundation milestone' }], go: (to) => went.push(JSON.stringify(to(go.open(go.section(START, 'git'), { kind: 'log' })))), full: () => went.push('full'), narrow: false });
    assert.deepEqual(commands.map((command) => command.label), ['New chat', 'Slice 02: Job queue', 'Slice 03: Scrapbook grid', 'Slice 04: Prompts', 'Slice 05: Arcs', 'Slice 07: Timeline', 'Slice 08: Stitcher', 'Chat: Plan the Foundation milestone', 'Home', 'Product', 'Roadmap', 'Board', 'Chats', 'Knowledge', 'Git', 'Agents', 'Subscriptions', 'Settings', 'Collapse: put Relay beside your code']);
    assert.deepEqual(matchCommands(commands, 'grid').map((command) => command.label), ['Slice 03: Scrapbook grid']);
    matchCommands(commands, 'slice 03')[0].run();
    matchCommands(commands, 'collapse')[0].run();
    matchCommands(commands, 'new chat')[0].run();
    const [slice, , chat] = [JSON.parse(went[0]) as Place, went[1], JSON.parse(went[2]) as Place];
    assert.deepEqual([slice.section, shown(slice), slice.over, went[1]], ['slices', sliceView('.relay/milestones/v1/03-grid.md'), [], 'full']);
    assert.deepEqual([chat.section, shown(chat)], ['chats', { kind: 'chat', id: 'new' }]);
    assert.equal(commandsOf({ entries: [], chats: [], go: noop, full: noop, narrow: true }).at(-1)?.label, 'Open full view');
  });
});

suite('The full layout: the Roadmap as a list, and a milestone\'s page', () => {
  const noopPlan = { build: noop, review: noop, agree: noop, tick: noop, open: noop, openChat: noop, planMilestone: noop, planRoadmap: noop, cancel: noop };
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
    assert.doesNotMatch(closed, /rm-slice |When all 8 are done/);
    const opened = renderToStaticMarkup(<RoadmapList plan={plan()} actions={noopPlan} more={more} onSlice={noop} onMilestone={noop} opened={new Set(['v1'])} onToggle={noop} />);
    assert.match(opened, /aria-expanded="true".*codicon-chevron-down.*rm-slice rm-done.*When all 8 are done/);
  });

  test('a milestone\'s page: what it is, how far, the one step asked of the owner, and its slices', () => {
    const page = (m: PlanMilestone, rows = entries) => renderToStaticMarkup(<MilestonePage milestone={m} entries={rows} actions={noopPlan} more={more} onSlice={noop} now={NOW} />);
    const open = page(milestone({ summary: ['The scrapbook and the queue.'] }));
    assert.match(open, /<h1 class="k-page-title">Foundation<\/h1>.*>Delete<\/button>.*<span class="k-chip k-chip-lg k-chip-accent k-chip-work">Being built<\/span>.*<code class="k-code">milestone\/v1<\/code>.*<p class="k-lede">The scrapbook and the queue\.<\/p>/);
    assert.match(open, /Slices done<\/div><div class="rl-bar"><span>1 \/ 8<\/span>/);
    assert.match(open, /When all 8 are done and the tests pass, it is merged into <code>main<\/code> by itself\./);
    assert.equal((open.match(/class="rl-item rl-item-slice/g) ?? []).length, 8, 'each of its slices, to open');
    // What can be built now is said at the top, with its button
    assert.match(open, /<footer class="editor-actions">.*<button type="button" class="k-btn k-btn-primary"[^>]*>Build slice 04<\/button><\/footer>.*<h3>One slice can be built now<\/h3>.*Ready: 04 Prompts\. Build it from the bar above\./);
    assert.doesNotMatch(page(milestone({ ready: [] })), /can be built now/);
    // How each stands is said the same way there: done, failed, at work, planned and agreed or not, or with no plan yet
    assert.deepEqual([...open.matchAll(/class="rl-item rl-item-slice rl-is-(\w+)" title="(.*?): /g)].map((m) => `${m[1]}:${m[2]}`), ['done:Done', 'work:Merging', 'bad:Failed', 'agreed:Planned · agreed', 'needs:Planned · not agreed', 'agreed:Planned · agreed', 'work:Building', 'needs:Planned · not agreed']);
    assert.deepEqual([standingOf({ ...entry('04'), slice: { ...slices[3], hasSpec: false } }), standingOf({ ...entry('05'), slice: { ...slices[4], status: 'drifted' } }), standingOf({ ...entry('07'), phase: 'test' }), standingOf({ ...entry('07'), phase: 'review' })], [{ word: 'No plan yet', tone: 'quiet' }, { word: 'Planned · changed since agreed', tone: 'needs' }, { word: 'Testing', tone: 'work' }, { word: 'Code Review', tone: 'work' }]);
    const waiting = page(milestone({ record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'commit first: your uncommitted changes to notes.txt are in the way', mergeCommit: null, mergedAt: null, failure: { owner: 'commit', branch: null, again: 'Merges it again.', output: null, tried: [] } } }));
    assert.match(waiting, /<span class="k-chip k-chip-lg k-chip-accent k-chip-needs">Commit first<\/span>.*Waiting on you.*<h3>Commit first: your uncommitted changes to notes\.txt are in the way\.<\/h3>.*>Commit and carry on<\/button>/);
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

  test('Chats is every conversation the owner started, newest first; a slice chat names its slice; one that asks needs you', () => {
    const asking = dashboard({ needsYou: [{ chatId: 'asks' } as never] });
    const rows = chatRows([session('chat-2', { updatedAt: NOW - 2 * MIN }), session('free', { updatedAt: NOW - MIN }), session('helper', { parentSessionId: 'free' }), session('asks', { updatedAt: NOW - 9 * 24 * 60 * MIN }), session('old', { doneAt: 1, updatedAt: NOW - 8 * 24 * 60 * MIN }), session('busy', { state: 'working', updatedAt: NOW - 10 * 24 * 60 * MIN })], entries, asking, needsOf(undefined, asking));
    assert.deepEqual(rows.map((row) => [row.id, row.slice?.n ?? null, row.state]), [['free', null, 'open'], ['chat-2', '02', 'open'], ['old', null, 'done'], ['asks', null, 'needs'], ['busy', null, 'work']]);
    assert.deepEqual(oldChats(rows, NOW), ['old'], 'older than a week, with no agent at work and nothing asked');
    // (signed off 2026-11-27: one list, newest first; a row its name and when; a line only while it works or asks)
    const html = renderToStaticMarkup(<ChatList rows={rows} selected="chat-2" onPick={noop} onNew={noop} now={NOW} old={1} onDeleteOld={noop} />);
    assert.match(html, /<div class="k-clhead"><b>Chats<\/b><button[^>]*>.*New chat<\/button><\/div>/);
    assert.match(html, /aria-current="true"><span class="k-ci-dot" aria-hidden="true"><\/span><b>Chat chat-2<\/b><span class="k-ci-at">[^<]+<\/span><\/button>/);
    assert.match(html, /<b>Chat asks<\/b><span class="k-ci-at">11 Nov<\/span><span class="k-ci-sub k-ci-sub-needs">Lead asks you<\/span>/);
    assert.match(html, />Delete chats older than a week · 1<\/button>$/);
    // A chat Relay began (a slice's build, knowledge upkeep) is not the owner's: it opens from its slice or topic
    assert.deepEqual(chatRows([session('mine'), session('relays', { runner: { title: 'Chat relays', byOwner: false } })], entries, asking, needsOf(undefined, asking)).map((row) => row.id), ['mine']);
    assert.match(renderToStaticMarkup(<ChatList rows={[]} selected={undefined} onPick={noop} onNew={noop} now={NOW} old={0} onDeleteOld={noop} />), /No chats yet\. New chat starts one with Lead\./);
    assert.deepEqual(deletedSaid({ deleted: 3, kept: [], problem: null }), { text: 'Deleted 3 chats.', bad: false });
    assert.deepEqual(deletedSaid({ deleted: 1, kept: ['PDF: Writer is still working in this chat. Stop it first.'], problem: null }), { text: 'Deleted 1 chat. Not deleted: PDF: Writer is still working in this chat. Stop it first.', bad: true });
    assert.equal(deletedSaid({ deleted: 0, kept: [], problem: null }), undefined, 'cancelled: nothing to say');
  });

  test('one list of what needs the owner: Home draws exactly it, and the counts, the chat list and the agent list are read from it', () => {
    const ask = (kind: 'answer' | 'decision' | 'cut_off' | 'failed', agent: string, sessionId: string, chatId: string, runId: string | null) => ({ kind, text: 'Which?', agent, sessionId, chatId, runId, questionId: kind === 'answer' ? `q-${sessionId}` : null, gateId: kind === 'decision' ? `g-${sessionId}` : null, options: [] });
    // A slice that failed whose builder asks; a plan to agree; one waiting for the owner's review; a milestone to review;
    // a free chat that asks, one with a decision, and one that was cut off
    const asked = slice('03-grid.md', 'Scrapbook grid', 'Failed · x', { record: record('failed', { runId: 'run-3' }) as never, chatId: 'chat-3' });
    const yours = slice('09-own.md', 'Own review', 'Your Review', { record: record('awaiting') as never, chatId: 'chat-9' });
    const withAll = plan(milestone({ slices: [...slices.filter((candidate) => candidate.specFile !== '03-grid.md'), asked, yours], record: { branch: 'milestone/v1', baseBranch: 'main', state: 'awaiting', reason: null, mergeCommit: null } as never }));
    const board = dashboard({ needsYou: [ask('answer', 'Coder', 'coder-3', 'chat-3', 'run-3'), ask('answer', 'Lead', 'free', 'free', null), ask('decision', 'Critic', 'crit', 'free-2', null), ask('cut_off', 'Docs', 'cut', 'cut', null)] });
    const needs = needsOf(withAll, board);
    assert.deepEqual(needs.map((need) => [need.key, need.why]), [
      ['slice:.relay/milestones/v1/05-arcs.md', 'agree'],
      ['slice:.relay/milestones/v1/08-stitcher.md', 'agree'],
      ['slice:.relay/milestones/v1/03-grid.md', 'answer'],
      ['slice:.relay/milestones/v1/09-own.md', 'review'],
      ['milestone:v1', 'review'],
      ['need:free:q-free', 'answer'],
      ['need:crit:g-crit', 'decision'],
      ['need:cut:cut_off', 'cut_off'],
    ]);
    // Home, drawn the way the screen draws it, is that list thing for thing: nothing more, nothing missing
    const act = new Proxy({}, { get: () => noop }) as never;
    const { entries: drawn, rest } = withQuestions(entriesOf(withAll), chatNeeds({ dashboard: board }, act));
    const others = [...withAll.milestones.filter((candidate) => candidate.record?.state === 'awaiting' || candidate.record?.state === 'failed').map((candidate) => milestoneRow(candidate, act)), ...rest];
    assert.deepEqual(listedKeys(drawn, others).sort(), needs.map((need) => need.key).sort());
    // The chat list and the agent list say "needs you" for exactly the chats and agents in the list
    assert.deepEqual([[...chatsAsking(needs)].sort(), [...agentsAsking(needs)].sort()], [['chat-3', 'cut', 'free', 'free-2'], ['Coder', 'Critic', 'Docs', 'Lead']]);
    const rows = chatRows(['chat-3', 'free', 'free-2', 'cut', 'quiet'].map((id) => session(id, {})), drawn, board, needs);
    assert.deepEqual(rows.filter((row) => row.state === 'needs').map((row) => row.id).sort(), [...chatsAsking(needs)].sort());
    // With nothing asked and nothing waiting, the list is empty: a chat's own state never makes it "need you" by itself
    assert.deepEqual(needsOf(plan(milestone({ slices: [slices[0], slices[3]] })), dashboard()), []);
    assert.equal(chatRows([session('odd', { state: 'needs_user' })], [], dashboard(), [])[0].state, 'open');
  });

  test('what needs the owner besides slices: what agents ask, problems first, then a plain chat\'s work to add (never a slice\'s, which Relay merges)', () => {
    const calls: string[] = [];
    const act = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => calls.push(`${String(name)}:${args.map((a) => (typeof a === 'string' ? a : (a as { runId?: string })?.runId ?? '…')).join(',')}`) }) as never;
    const copy = (runId: string, files: number, working = false) => ({ runId, worktreeId: `w-${runId}`, chatId: `chat-${runId}`, title: `Chat ${runId}`, job: `Job ${runId}`, agent: 'Lead', branch: `relay/lead-${runId}`, files, working, at: NOW });
    const rows = chatNeeds(
      {
        dashboard: dashboard({ needsYou: [{ kind: 'answer', text: 'Which angle mode by default?', agent: 'Coder', sessionId: 's2', chatId: 's1', runId: null, questionId: 'q1', gateId: null, options: [{ id: 'deg', label: 'Degrees' }, { id: 'rad', label: 'Radians' }] }, { kind: 'cut_off', text: 'Cut off when the window closed', agent: 'Lead', sessionId: 's3', chatId: 's3', runId: null, questionId: null, gateId: null, options: [] }], yourTurn: [work('s1', 'Lead', 'idle'), { ...(work('s4', 'Lead', 'idle') as object), asks: false } as never], copies: [copy('free-job', 2), copy('still-working', 3, true), copy('nothing-in-it', 0)] }),
      },
      act,
    );
    assert.deepEqual(rows.map((row) => [row.key, row.status, row.title, row.actions.map((a) => a.label)]), [
      ['need:s3:cut_off', 'prob', 'Lead was cut off', ['Carry on']],
      ['need:s2:q1', 'needs', 'Coder asks', ['Degrees', 'Radians']],
      ['add:free-job', 'needs', 'Job free-job', ['Add to project', 'Throw away']],
    ]);
    assert.equal(rows[2].meta, '2 changed files not in your project yet, from the chat Chat free-job');
    assert.deepEqual(rows[1].chat, { sessionId: 's2', questionId: 'q1', chatId: 's1', runId: null, asks: true });
    rows[1].actions[0].run();
    rows[1].open?.();
    rows[2].actions[0].run();
    rows[2].actions[1].run();
    rows[2].open?.();
    assert.deepEqual(calls, ['answer:…,deg', 'openChat:s1', 'addCopy:free-job', 'discardCopy:free-job', 'openChat:chat-free-job']);
  });

  test('work the owner asked to add says how that stands, with nothing to press while it is on its way in, and is not counted as needing them', () => {
    const act = new Proxy({}, { get: () => () => undefined }) as never;
    const copy = (runId: string, landing: unknown) => ({ runId, worktreeId: `w-${runId}`, chatId: `chat-${runId}`, title: `Chat ${runId}`, job: `Job ${runId}`, agent: 'Lead', branch: `relay/lead-${runId}`, files: 2, working: false, at: NOW, landing });
    const board = dashboard({
      copies: [
        copy('waits', { state: 'waiting', text: '', files: [] }),
        copy('going', { state: 'adding', text: '', files: [] }),
        copy('clashed', { state: 'clash', text: 'It changes files…', files: ['a.py', 'b.py'] }),
        copy('failed', { state: 'tests_failed', text: '1 failed', files: [] }),
      ] as never,
    });
    const rows = chatNeeds({ dashboard: board }, act);
    assert.deepEqual(rows.map((row) => [row.key, row.status, row.actions.map((a) => a.label), row.meta]), [
      ['add:clashed', 'prob', ['Test and add again', 'Throw away'], 'Not added: it clashes with newer work in your project, in a.py, b.py.'],
      ['add:failed', 'prob', ['Test and add again', 'Throw away'], "Not added: your project's tests fail once it is combined with it. Open the chat to see their output."],
      ['add:waits', 'idle', [], 'Waiting its turn to be added: jobs go in one at a time, each tested with what went in before it.'],
      ['add:going', 'work', [], 'Being added: combined with your project as it is now, with its tests running. This takes a minute or two.'],
    ]);
    assert.deepEqual(needsOf(plan(milestone({ slices: [] })), board).map((need) => need.key), ['add:clashed', 'add:failed']);
  });

  test('a plain chat is in the workflow: at work it is under Home\'s Active, and its finished work is one of the things that need the owner', () => {
    const copy = { runId: 'job-1', worktreeId: 'w1', chatId: 'free', title: 'Tidy the parser', agent: 'Lead', branch: 'relay/lead-1', files: 3, working: false, at: NOW };
    const working = (id: string, slice: boolean) => ({ sessionId: id, title: `Work ${id}`, slice, startedAt: NOW - 5 * MIN, root: { agent: 'Lead', state: 'working', activity: 'Thinking', children: [{ agent: 'Coder', state: 'working', activity: 'Editing src/a.ts', children: [] }] } }) as never;
    const board = dashboard({ now: [working('free', false), working('build', true)], copies: [copy, { ...copy, runId: 'job-2', working: true }] });
    // Active: the chat at work, not the slice's own chat (that is its slice)
    assert.deepEqual(chatsAtWork(board).map((work) => work.sessionId), ['free']);
    const home = renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} chats={chatsAtWork(board)} chat="free" onChat={noop} now={NOW} />);
    const shut = renderToStaticMarkup(<SliceList entries={[]} selected={undefined} onPick={noop} others={[]} chats={chatsAtWork(board)} closed={new Set(['home:active'])} onToggle={noop} now={NOW} />);
    assert.match(shut, /aria-label="Working" data-open="false">.*<span class="k-ph-hint">1 at work<\/span>/);
    assert.match(home, /<button type="button" class="rl-item rl-item-slice rl-is-work" aria-current="true"><span class="k-spin rl-dot" aria-hidden="true"><\/span><b>Work free<\/b><span class="rl-ago">5m ago<\/span><span class="rl-sub">Chat · Coder: Editing src\/a\.ts<\/span><\/button>/);
    // Its finished work needs the owner: in the one list, so it is counted and its chat says "Needs you"; still at work, it is not
    assert.deepEqual(workToAdd(board).map((one) => one.runId), ['job-1']);
    const needs = needsOf(undefined, board);
    assert.deepEqual(needs.map((need) => [need.key, need.about, need.why]), [['add:job-1', 'chat', 'add']]);
    assert.deepEqual([...chatsAsking(needs)], ['free']);
    assert.deepEqual(listedKeys([], chatNeeds({ dashboard: board }, new Proxy({}, { get: () => noop }) as never)).sort(), ['add:job-1']);
  });

  test('Agents are listed by what they are doing; Knowledge lists topics, with what agents suggested first', () => {
    const agents = [{ name: 'Lead', description: 'Plans the work', runsOn: 'Antigravity' }, { name: 'Coder', description: null, runsOn: 'Claude Code' }, { name: 'Critic', description: 'Reviews', runsOn: 'Antigravity' }] as never;
    const live = dashboard({ now: [work('s1', 'Lead', 'working', [{ agent: 'Coder', state: 'working', children: [] }])] });
    const html = renderToStaticMarkup(<AgentList agents={agents} dashboard={live} asking={new Set()} selected="Coder" onPick={noop} onNew={noop} onMap={noop} />);
    // (one list, the owner 2026-11-28: how each stands on its row, those at work first, then the rest in the team's order)
    assert.match(html, /<b>Lead<\/b><span class="rl-ago"><span class="k-chip k-chip-work"><span class="k-spin" aria-hidden="true"><\/span>Working<\/span><\/span>.*aria-current="true"><span class="rl-ico rl-round">C<\/span><b>Coder<\/b><span class="rl-ago"><span class="k-chip k-chip-work">.*<b>Critic<\/b><span class="rl-ago"><\/span><span class="rl-sub rl-sub-one" title="Reviews">Reviews<\/span>/);
    assert.doesNotMatch(html, /k-panel|Running|Idle|Asks you/, 'no groups, and no agent is waiting on the owner');
    const asks = renderToStaticMarkup(<AgentList agents={agents} dashboard={live} asking={new Set(['Critic'])} selected={undefined} onPick={noop} onNew={noop} onMap={noop} />);
    assert.match(asks, /^.*?<b>Critic<\/b><span class="rl-ago"><span class="k-chip k-chip-needs">Asks you<\/span>.*<b>Lead<\/b>/, 'one that asks the owner comes first');
    assert.deepEqual([worksOn(live, 'Coder'), worksOn(live, 'Critic')], [['Work in s1'], []]);
    const topics = [{ name: 'queue', title: 'Queue and jobs', toCheck: [], upkeep: { state: 'none' }, verified: '2026-11-20' }, { name: 'prompts', title: 'Prompt blocks', toCheck: [{ kind: 'changed-ref', text: 'prompts.ts changed.', file: null }], upkeep: { state: 'none' }, verified: null }] as never;
    const list = renderToStaticMarkup(<TopicList topics={topics} selected="queue" onPick={noop} onNew={noop} suggestions={2} />);
    assert.match(list, /<span class="rl-ico">2<\/span><b>Suggested by agents<\/b>.*aria-current="true"><span class="rl-ico">Q<\/span><b>Queue and jobs<\/b>.*Up to date · checked 2026-11-20.*<span class="rl-sub rl-needs-text">Out of date: prompts\.ts changed\.<\/span>/);
    assert.doesNotMatch(renderToStaticMarkup(<TopicList topics={topics} selected={undefined} onPick={noop} onNew={noop} suggestions={0} />), /Suggested by agents/);
    // Their context is beside them, on the right: what an agent is working on and hands work to; who a topic is given to
    // (an agent's own page is the same page read and edited: see the team's tests, AgentRead)
    // (beside them is only what the middle does not say: what an agent is doing now; how much a topic is used and where it is kept)
    const agentSide = renderToStaticMarkup(<AgentSide working={['Work in s1']} />);
    assert.match(agentSide, /<span>Working on<\/span><b>1<\/b>.*Work in s1/);
    assert.doesNotMatch(agentSide, /Hands work to|Knows/);
    const topicSide = renderToStaticMarkup(<TopicSide topic={{ everyone: false, owners: ['Coder'], given: 12, files: 3, scope: 'project', covers: [] } as never} />);
    assert.match(topicSide, /12 times.*3 files.*This project/);
    assert.doesNotMatch(topicSide, /Given to|Covers/);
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

suite('Product (the approved design)', () => {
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
  const act = { restart: async () => undefined, backupNow: async () => undefined, restore: async () => undefined, restartService: async () => undefined, openSlice: noop };
  const services = [
    { name: 'web', state: 'running' as const, port: 3000, exitCode: null },
    { name: 'db', state: 'running' as const, port: 5432, exitCode: null },
    { name: 'backup-trial', state: 'exited' as const, port: null, exitCode: 1 },
  ];
  const page = (run: never, picked: ProductPick = { page: 'overview' }, list = services) => renderToStaticMarkup(<ProductPage bridge={bridge} project="argus" running={run} services={list} picked={picked} onPick={noop} act={act} entries={entries} now={NOW} />);

  test('Overview: running at its address, with Open in browser, Restart and Stop; a stopped service said; its services as tiles', () => {
    const html = page(running('running'));
    assert.match(html, /<footer class="editor-actions">.*>Open in browser<\/button>.*>Restart<\/button>.*Stop<\/button><\/footer>/);
    assert.match(html, /argus · the running product.*<h1 class="k-heading">Running at 127\.0\.0\.1:3000<\/h1>/);
    assert.match(html, /<h3>backup-trial stopped<\/h3>.*See its log/);
    assert.equal((html.match(/class="rl-tile"/g) ?? []).length, 3);
    assert.match(html, /What’s in it, newest first/);
  });

  test('Overview: stopped, Start is the one main button; a start that failed says why and offers what it printed', () => {
    assert.match(page(running('stopped')), /<h1 class="k-heading">Stopped<\/h1>.*Start it to try your project as it is now/);
    assert.match(page(running('stopped')), /class="k-btn k-btn-primary"[^>]*>.*Start<\/button>/);
    assert.match(page(running('failed')), /<h3>It did not start: port 3000 is in use<\/h3>.*See what it printed/);
  });

  test('A project with no recipe asks Lead to set it up; Backups lists each with Restore; a service shows its log', () => {
    const none = renderToStaticMarkup(<ProductPage bridge={bridge} project="argus" running={{ view: { recipe: null, problem: null, targets: [], run: null }, now: { target: null, state: 'stopped' }, setup: noop } as never} services={[]} picked={{ page: 'overview' }} onPick={noop} act={act} entries={entries} now={NOW} />);
    assert.match(none, />Ask Lead to set it up<\/button>.*Relay doesn’t know how to run argus yet/);
    const backups = page(running('running', { backups: [{ id: 'b1', at: NOW - 60 * MIN, why: 'before "Fix the export" reaches the product', bytes: 48_000_000 }] }), { page: 'backups' });
    assert.match(backups, />Back up now<\/button>.*What is backed up.*data\/app\.db.*before &quot;Fix the export&quot; reaches the product · 48 MB.*>Restore<\/button>/);
    const service = page(running('running'), { page: 'service', name: 'backup-trial' });
    assert.match(service, /<h3>Stopped · exit code 1<\/h3>.*Log · newest last.*role="switch"/);
  });

  test("Product's list: Overview, Your data, Set-up and Services; the one open is marked", () => {
    const html = renderToStaticMarkup(<ProductList running={running('running')} services={services} backups={[]} picked={{ page: 'service', name: 'db' }} onPick={noop} />);
    assert.match(html, /Overview.*Running at 127\.0\.0\.1:3000 · since.*Your data.*Backups.*None yet.*Set-up.*How it runs.*docker compose up -d.*Services.*2 of 3 running/);
    assert.equal((html.match(/aria-current="true"/g) ?? []).length, 1);
    assert.match(html, /aria-current="true"[^>]*><span class="rl-dot rl-dot-done"[^>]*><\/span><b class="rl-mono">db<\/b>/);
  });
});

suite('The Board and the Roadmap canvas (the owner, 2026-11-27)', () => {
  test('Side Requests is shown by the short tag Side; every other milestone by its id', () => {
    assert.deepEqual([tagOf('side-requests'), tagOf('M1')], ['Side', 'M1']);
  });

  test('a card says Failed once, with why; one back with the owner after changes that were not made says why too', () => {
    const waiting = slice('09-search.md', 'Search as you type', 'Your Review · R1 waits for you', { record: record('awaiting', { reason: 'the changes you asked for were not made: The 404 is not caused by the slice\'s code, so I changed no files' }) as never });
    const shown = entriesOf({ ...plan(milestone({ slices: [...slices, waiting] })), outcomeReview: 'slice' } as Plan);
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={shown} act={{} as never} />);
    const card = (title: string) => html.split('k-bcard-title').find((part) => part.startsWith(`">${title}`)) ?? '';
    const failed = html.slice(html.lastIndexOf('<', html.indexOf('>Scrapbook grid<') - 400), html.indexOf('>Scrapbook grid<') + 300);
    assert.equal((failed.match(/>Failed</g) ?? []).length, 1, failed);
    assert.match(card('Scrapbook grid'), /the tests still fail after 3 tries \(npm test\)/);
    assert.match(card('Search as you type'), /the changes you asked for were not made: The 404 is not caused by the slice/);
  });

  test('each slice is in one column, read from where it stands; plans to agree and stopped builds are in To do', () => {
    assert.deepEqual(
      entries.map((one) => [one.n, boardColumnOf(one)]),
      [['01', 'done'], ['02', 'progress'], ['03', 'failed'], ['04', 'todo'], ['05', 'todo'], ['06', 'todo'], ['07', 'progress'], ['08', 'todo']],
    );
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'yours' }), 'review');
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'stopped' }), 'todo');
    // (approved by the owner, it stays In review while it is merged; merged with no review of theirs, In progress)
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'merging', reviewed: true }), 'review');
    assert.equal(boardColumnOf({ ...entry('07'), phase: 'merging' }), 'progress');
  });

  test('what the owner has to do, by kind, each in its own colour: a question, a plan to agree, an outcome to approve, a failure', () => {
    assert.deepEqual(
      entries.map((one) => [one.n, actionOf(one)]),
      [['01', null], ['02', null], ['03', 'failed'], ['04', null], ['05', 'plan'], ['06', null], ['07', null], ['08', 'plan']],
    );
    assert.equal(actionOf({ ...entry('07'), phase: 'yours', group: 'needs' }), 'review');
    assert.equal(actionOf({ ...entry('07'), question: { key: 'q', title: 'Which?', actions: [] } }), 'question');
  });

  test('a drag is one of the owner\'s own actions, or it is refused and says why', () => {
    const review = { ...entry('07'), phase: 'yours' as const };
    assert.deepEqual(boardMove(entry('04'), 'progress'), { do: 'build' });
    // (one that waits for another is built when ready: queued, and started by itself; asked twice, it says so)
    assert.deepEqual(boardMove(entry('06'), 'progress'), { do: 'build' });
    assert.deepEqual(boardMove({ ...entry('06'), slice: { ...entry('06').slice, queued: true } }, 'progress'), { no: 'Already queued: it starts by itself when Prompts is in.' });
    assert.deepEqual(boardMove(entry('07'), 'todo'), { do: 'stop' });
    assert.deepEqual(boardMove(entry('03'), 'progress'), { do: 'retry' });
    assert.deepEqual(boardMove(review, 'done'), { do: 'approve' });
    assert.deepEqual(boardMove(review, 'progress'), { do: 'changes' });
    for (const to of ['done', 'progress', 'todo'] as const) {
      assert.deepEqual(boardMove({ ...entry('07'), phase: 'merging', reviewed: true }, to), { no: 'It is approved and being merged now: it moves to Done when that finishes.' });
    }
    assert.deepEqual(boardMove(entry('05'), 'progress'), { no: 'Agree its plan first: press Agree the plan on its card.' });
    assert.deepEqual(boardMove(entry('04'), 'todo'), { no: null }, 'put back where it was: nothing to say');
    for (const [n, to] of [['07', 'done'], ['04', 'review'], ['04', 'failed'], ['01', 'todo'], ['02', 'todo'], ['03', 'todo']] as const) {
      const move = boardMove(entry(n), to);
      assert.ok('no' in move && move.no, `${n} → ${to} is refused, with why`);
    }
  });

  test('the canvas: a milestone a band, its slices left to right by what they wait for', () => {
    const one = (file: string, needs: string[] = []) => ({ ...slices[3], specPath: file, specFile: file, needs });
    const m1 = milestone({ id: 'A', slices: [one('a'), one('b', ['a']), one('c', ['a', 'b']), one('d')] });
    const m2 = milestone({ id: 'B', slices: [one('e')] });
    const { bands, at } = mapLayout([m1, m2]);
    assert.deepEqual(['a', 'b', 'c', 'd'].map((id) => (at.get(id) as { x: number }).x), [20, 286, 552, 20]);
    assert.ok((at.get('a') as { y: number }).y < (at.get('d') as { y: number }).y, 'two that need nothing: one under the other');
    assert.deepEqual(bands.map((band) => band.id), ['A', 'B']);
    assert.ok(bands[1].y >= bands[0].y + bands[0].h, 'the next milestone is under the last');
  });

  test('Home: Actions required, one card each, the stuck first, with the buttons of its own page', () => {
    const asked: string[] = [];
    const act = { agree: (p: string) => void asked.push(`agree ${p}`), approve: noop, requestChanges: noop, retry: (p: string) => void asked.push(`retry ${p}`), open: noop };
    const list = homeActions([...entries, { ...entry('07'), phase: 'yours', group: 'needs' }], [], act);
    assert.deepEqual(list.map((action) => [action.kind, action.where, action.title]), [['failed', 'v1 · 03', 'Scrapbook grid'], ['review', 'v1 · 07', 'Timeline'], ['plan', 'v1 · 05', 'Arcs'], ['plan', 'v1 · 08', 'Stitcher']]);
    list[0].buttons.find((button) => button.label === 'Try again')?.run?.();
    list[2].buttons[0].run?.();
    assert.deepEqual(asked, ['retry .relay/milestones/v1/03-grid.md', 'agree .relay/milestones/v1/05-arcs.md']);
    assert.ok(list[1].buttons.some((button) => button.label === 'Ask for changes' && button.ask), 'asking for changes asks for the words first');
  });
});

suite('A project\'s Home, Home across projects, and the switcher (the owner, 2026-11-27)', () => {
  test('where the milestone under way stands, in one line, from the same entries as the Board', () => {
    assert.deepEqual(countOf(entries), { total: 8, done: 1, working: 2, question: 0, plan: 2, review: 0, failed: 1 });
    const line = projectLine([milestone()], entries);
    assert.equal(line.milestone?.id, 'v1');
    assert.equal(line.text, 'is under way: 1 of 8 slices in, 2 being built, 2 plans to agree and 1 failed.');
    assert.equal(milestoneLine(milestone(), entries, NOW), '1 of 8 in · 2 being built · 2 plans to agree · 1 failed');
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
  });

  test('a milestone\'s bar has a square per slice, in the colour of where it stands; Up next is in the roadmap\'s order', () => {
    assert.deepEqual(entries.map(cellOf), ['done', 'work', 'failed', 'quiet', 'plan', 'quiet', 'work', 'plan']);
    const next = upNext([milestone(), milestone({ id: 'v2', title: 'Later', slices: [], canPlan: true })], entries);
    assert.deepEqual(next.map((row) => [row.entry?.n ?? row.milestone?.id, row.text, row.can]), [
      ['04', 'Ready to build', 'build'],
      ['06', 'Starts when Prompts is in', undefined],
      ['v2', 'Not planned yet', 'plan'],
    ]);
    // Queued: it starts by itself, so there is nothing to press
    const queued = entries.map((one) => (one.n === '04' ? { ...one, slice: { ...one.slice, queued: true } } : one));
    assert.deepEqual(upNext([milestone()], queued)[0].can, undefined);
    assert.deepEqual(doneThisWeek(entries, NOW).map((one) => one.n), ['01']);
    assert.deepEqual(doneThisWeek(entries, NOW + 8 * 24 * 60 * MIN), [], 'older than a week: not on Home');
  });

  test('a project\'s Home: its name and folder, the line on where it is, and its parts', () => {
    const html = renderToStaticMarkup(
      <HomePage
        project={{ id: 'abc', name: 'wan-editor', root: '/Users/someone/Development/wan-editor' }}
        milestones={[milestone()]}
        entries={entries}
        actions={homeActions(entries, [], { agree: noop, approve: noop, requestChanges: noop, retry: noop, open: noop })}
        chats={[]}
        product={{ state: 'running', url: 'http://127.0.0.1:8765/' }}
        now={NOW}
        onSlice={noop}
        onChat={noop}
        onMilestone={noop}
        onRoadmap={noop}
        onBoard={noop}
        onProduct={noop}
        onBuild={noop}
        onPlanMilestone={noop}
      />,
    );
    assert.match(html, /<h1>wan-editor<\/h1>/);
    assert.match(html, /~\/Development\/wan-editor/);
    assert.match(html, /Product running<span class="k-hprod-url">127\.0\.0\.1:8765<\/span>/);
    assert.match(html, /<b>v1 Foundation<\/b> is under way/);
    for (const part of ['Actions required', 'Working now', 'Up next', 'Milestones', 'Done in the last 7 days']) {
      assert.ok(html.includes(`aria-label="${part}"`), part);
    }
    assert.match(html, /Merged as 3f2a91c/);
  });

  test('a project\'s square has two letters that tell projects apart; ⌘ and a digit picks a project', () => {
    assert.deepEqual(['relay-sandbox', 'relay-sandbox-notes', 'relay-sandbox-habits', 'argus', 'wan editor'].map(initialsOf), ['RS', 'RN', 'RH', 'AR', 'WE']);
    const row = (id: string) => ({ id, name: id, root: `/p/${id}`, up: true, needs: 0, working: 0, problem: null });
    const now = { shown: 'a', project: 'a', projects: [row('a'), row('b'), row('c')] };
    assert.deepEqual(['0', '1', '3', '4', 'k'].map((key) => switchKey(key, now)), ['all', 'a', 'c', undefined, undefined]);
    assert.equal(switchKey('0', { ...now, projects: [row('a')] }), undefined, 'one project: no All projects');
  });
});
