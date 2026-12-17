// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, type RpcOutput, type RunId, type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { LeadRail } from './LeadRail';
import { Icon } from './relay/Icon';
import type { RunningAgent } from './lead-chat-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };

const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const sliceId = (n: number) => `${n.toString(16)}b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f` as SliceId;
const held = (code: string, reason: string) => ({ hold: { code, reason, since: 0 } });
/** A slice as the `workRail` view carries it. */
const railSlice = (n: number, title: string, over: object = {}) => ({
  sliceId: sliceId(n), milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Rail', title, state: 'active', hold: null, nextRetryAt: null,
  currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0, ...over,
});
const RELEASE = { milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Rail', notes: '', notYet: false, notYetNote: null, steps: [], commitId: null, releasedAt: null, updatedAt: 0 };
const RELEASES = [
  { ...RELEASE, releaseId: 'r3', version: 'v3.14.0', state: 'awaiting_gate' },
  { ...RELEASE, releaseId: 'r2', version: 'v3.13.0', state: 'released', commitId: 'e325b03abc', releasedAt: 0 },
];
const AGENT: RunningAgent = { sessionId: '22222222-3333-4444-8555-666666666666' as SessionId, agent: 'Coder', title: 'Fix the parser', kind: 'worker', state: 'running', startedAt: 0, endedAt: null };
const WORK = {
  active: [
    railSlice(1, 'Composer', { currentStep: 'build' }),
    railSlice(2, 'Retry one', { nextRetryAt: 5, currentStep: 'test' }),
    railSlice(3, 'Gated one', held('waiting_owner', 'Ready for review')),
    railSlice(4, 'Merge one', held('merge_failed', 'Main moved under it')),
    railSlice(5, 'Stopped one', held('stopped', 'Stopped by the owner')),
    railSlice(6, 'Quota one', held('quota', 'Out of quota until 3pm')),
  ],
  queued: [railSlice(7, 'Next up', { state: 'queued', queuedSeq: 1, workflowSlug: 'bugfix' }), railSlice(8, 'After that', { state: 'queued', queuedSeq: 2 })],
  recent: [
    railSlice(9, 'Shipped one', { state: 'released' }),
    railSlice(10, 'Merged one', { state: 'completed' }),
    railSlice(11, 'Merged two', { state: 'completed' }),
    railSlice(12, 'Merged three', { state: 'completed' }),
  ],
  playbooks: [],
};

const runId = (n: number) => `${n}1111111-2222-4333-8444-555555555555` as RunId;
const step = (name: string, type: string, status: string, over: object = {}) => ({ name, type, output: 'report', status, sessionId: null, artifacts: [], startedAt: null, endedAt: null, ...over });
/** A playbook run as the `workRail` view carries it. */
const playbook = (n: number, title: string, state: string, steps: object[]) => ({
  runId: runId(n), workflowSlug: 'research', title, objective: 'Look into it', state, error: null, createdAt: 0, updatedAt: 0, steps,
});
const PLAYBOOKS = [
  playbook(1, 'Plan the launch', 'awaiting_gate', [step('research', 'agent', 'succeeded', { sessionId: AGENT.sessionId }), step('approve plan', 'gate', 'waiting')]),
  playbook(2, 'Draft the brief', 'running', [step('draft', 'agent', 'running')]),
  playbook(3, 'Audit the docs', 'completed', [step('audit', 'agent', 'succeeded')]),
  playbook(4, 'Bad run', 'failed', [step('crash', 'agent', 'failed')]),
];

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** A window as wide as `xl` (1280px) or not: only the rail's own `min-width: 1280px` query matches when wide. */
const screenWidth = (wide: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide && query === '(min-width: 1280px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

type Fed = { readonly work: object; readonly releases: readonly object[]; readonly needs: RpcOutput<'chat.inbox'>['needs']; readonly agents: readonly RunningAgent[] };
const BUSY: Fed = { work: WORK, releases: RELEASES, needs: [{ id: 'n1', sessionId: null, sliceId: sliceId(3), title: 'Approve the gate', at: 0 }], agents: [AGENT] };

/** The docked rail on a fake wire, with the work rail and releases views sent. */
function renderRail(fed: Fed = BUSY, wide = true) {
  screenWidth(wide);
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const opened: SliceId[] = [];
  const agents: string[] = [];
  const playbooks: RunId[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <LeadRail
        projectId="p1" needs={fed.needs} leadChats={[]} runningAgents={fed.agents}
        onOpenChat={() => undefined} onOpenAgent={(agent) => void agents.push(agent.title)} onOpenSlice={(id) => void opened.push(id)} onOpenPlaybook={(id) => void playbooks.push(id)}
      />
    </TransportProvider>,
  ));
  const patch = (name: string, value: object) => {
    const subId = sent.find((message) => message.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name, value } })));
  };
  if (wide) {
    patch('workRail', fed.work);
    patch('releases', { releases: fed.releases });
  }
  return { sent, opened, agents, playbooks };
}

const rail = () => document.querySelector('aside[aria-label="Lead panel"]');
const section = (title: string) => rail()?.querySelector(`section[aria-label="${title}"]`);
const labels = () => Array.from(rail()?.querySelectorAll('section[aria-label]') ?? []).map((each) => each.getAttribute('aria-label'));
const rows = (title: string) => Array.from(section(title)?.querySelectorAll<HTMLElement>('[role="button"]') ?? []);
const texts = (title: string) => rows(title).map((row) => row.textContent);
const link = (label: string) => Array.from(rail()?.querySelectorAll<HTMLElement>('button') ?? []).find((each) => each.textContent === label)!;
/** The status cues of a row: its glyph and badge tones, so colour is never the only cue. */
const tonesOf = (row: HTMLElement) => Array.from(row.querySelectorAll('[data-tone]')).map((each) => each.getAttribute('data-tone'));

test('below xl the rail mounts nothing and opens no view subscription; from xl up it docks and subscribes', () => {
  const narrow = renderRail(BUSY, false);
  expect(rail()).toBeNull();
  expect(narrow.sent.filter((message) => message.type === 'view.sub')).toEqual([]);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  renderRail(BUSY, true);
  expect(rail()).not.toBeNull();
});

test('Agents groups work once in priority order with status cues and queue positions', () => {
  const { sent } = renderRail();
  expect(sent.filter((message) => message.type === 'view.sub').map((message) => message.view?.name)).toEqual(['workRail', 'releases']);
  expect(rail()?.className).toContain('w-rail-lead');
  expect(labels()).toEqual(['Needs you', 'Active', 'Queued', 'Recent']);

  // a release at its gate, then the need, then an owner-held slice no need names; held for the system or stopped, a slice is off the rail
  expect(section('Needs you')?.querySelector('section')?.className).toContain('border-warning');
  expect(texts('Needs you').map((text) => text?.replace(/waiting \S+$/, ''))).toEqual(['Approve release v3.14.0M6Gate', 'Approve the gateWaiting', expect.stringMatching(/^SliceM6Merge oneMerge failed· Main moved under it/)]);
  // every Needs you row has a leading glyph and a badge in the owner's tone: the gate's and the slice's own are not state glyphs, so their badges carry one
  expect(rows('Needs you').map(tonesOf)).toEqual([['needs_user'], ['needs_user', 'needs_user'], ['needs_user']]);
  expect(rows('Needs you').map((row) => row.querySelector('svg')?.parentElement?.getAttribute('data-tone') ?? 'icon')).toEqual(['icon', 'needs_user', 'icon']);
  expect(rail()?.textContent).not.toMatch(/Stopped one|Quota one/);

  // the slices in flight, then the agents with their run time; a retry waits calmly and only a build spins
  expect(texts('Active')).toEqual([expect.stringMatching(/^SliceM6ComposerBuild$/), expect.stringMatching(/^SliceM6Retry oneTest$/), expect.stringMatching(/^Fix the parserCoder\d+[smhd]$/)]);
  expect(rows('Active').map((row) => tonesOf(row)[0])).toEqual(['building', 'retrying', 'building']);
  expect(texts('Queued')).toEqual([expect.stringContaining('Next up'), expect.stringContaining('After that')]);
  expect(rows('Queued').map((row) => row.querySelector('[role="progressbar"]'))).toEqual([null, null]);
  expect(rows('Queued').map((row) => row.textContent?.match(/#\d/)?.[0])).toEqual(['#1', '#2']);
  // the 336 px rail leaves a title its width: rows stack, never title, glyph and badge on one line
  expect(rows('Needs you')[0]?.querySelector('.flex-col')).not.toBeNull();
});

test('a row opens what it names: a slice, an agent transcript, the Releases screen, and the owner\'s Ask in its Lead chat', () => {
  const { opened, agents } = renderRail();
  act(() => rows('Active')[0]!.click());
  act(() => rows('Needs you')[1]!.click());
  expect(opened).toEqual([sliceId(1), sliceId(3)]);
  act(() => rows('Active')[2]!.click());
  expect(agents).toEqual(['Fix the parser']);
  act(() => rows('Needs you')[0]!.click());
  expect(window.location.hash).toBe('#/p/p1/releases');
});

test('Recent lists the finished slices with their glyph and age and the shipped releases, with Open Work in its header', () => {
  const { opened } = renderRail({ work: { ...WORK, active: [], queued: [] }, releases: RELEASES.slice(1), needs: [], agents: [] });

  expect(labels()).toEqual(['Recent']);
  expect(rail()?.textContent).not.toContain('All quiet');
  expect(texts('Recent').slice(0, 4).map((text) => text?.replace(/\d+[smhd] ago$/, ''))).toEqual(['SliceM6Shipped oneReleased· ', 'SliceM6Merged oneMerged· ', 'SliceM6Merged twoMerged· ', 'SliceM6Merged threeMerged· ']);
  expect(texts('Recent')[4]).toMatch(/^v3\.13\.0 · Rail.*e325b03/);
  expect(rows('Recent').map((row) => tonesOf(row)[0])).toEqual(['released', 'completed', 'completed', 'completed', 'released']);
  act(() => rows('Recent')[0]!.click());
  expect(opened).toEqual([sliceId(9)]);
  act(() => link('Open Work').click());
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('with nothing live the rail says one calm "All quiet" with a way to Work, never a run of empty sections', () => {
  renderRail({ work: { active: [], queued: [], recent: [], playbooks: [] }, releases: [], needs: [], agents: [] });
  expect(labels()).toEqual([]);
  expect(rail()?.textContent).toContain('All quietOpen Work');
  act(() => link('Open Work').click());
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('playbook runs are grouped by where they stand and open their run; a run\'s step sessions are not listed again as agents', () => {
  const { playbooks, agents } = renderRail({ ...BUSY, work: { ...WORK, playbooks: PLAYBOOKS } });
  expect(labels()).toEqual(['Needs you', 'Active', 'Queued', 'Recent']);
  // the gate's run waits for the owner, naming the gate, with a Gate badge that is not colour alone
  expect(texts('Needs you')[3]).toMatch(/^Playbookwaiting \S+Look into itWaiting at gate· Plan the launch · 2\/2/);
  expect(rows('Needs you')[3]?.querySelector('[data-tone="needs_user"]')).not.toBeNull();
  // a running run shows its active step and spins; the agent that ran the gate run's step is not a second row
  expect(texts('Active')).toEqual([expect.stringMatching(/^SliceM6Composer/), expect.stringMatching(/^SliceM6Retry one/), expect.stringMatching(/^Playbook\d+[smhd]Look into itDraft1\/1· Draft the brief$/)]);
  expect(tonesOf(rows('Active')[2]!)[0]).toBe('building');
  act(() => rows('Needs you')[3]!.click());
  act(() => rows('Active')[2]!.click());
  expect(playbooks).toEqual([runId(1), runId(2)]);
  expect(agents).toEqual([]);

  expect(texts('Recent').slice(4, 6).map((text) => text?.replace(/\d+[smhd]/, ''))).toEqual(['PlaybookLook into itCompleted· Audit the docs', 'PlaybookLook into itFailed· Bad run'])
  expect(rows('Recent').slice(4, 6).map((row) => tonesOf(row)[0])).toEqual(['completed', 'failed']);
  act(() => rows('Recent')[5]!.click());
  expect(playbooks.at(-1)).toBe(runId(4));
});

test('built-in playbooks show the workflow glyph even when their step names coincide', () => {
  const cases = [['architecture', 'Blueprint'], ['ui_design', 'Palette'], ['research', 'Binoculars']] as const;
  const playbooks = cases.map(([workflowSlug], index) => {
    const template = DEFAULT_WORKFLOW_TEMPLATES[workflowSlug];
    const running = step(template.steps[0]!.step_name, 'agent', 'running');
    return { ...playbook(index + 1, template.title, 'running', [running]), workflowSlug };
  });
  renderRail({ ...BUSY, agents: [], work: { ...WORK, active: [], playbooks } });
  const expected = document.createElement('div');
  const root = createRoot(expected);
  roots.push(root);
  act(() => root.render(cases.map(([slug, name]) => <Icon key={slug} name={name} size={14} />)));
  expect(rows('Active').map(row => row.querySelector('[data-tone] svg')?.innerHTML))
    .toEqual(Array.from(expected.children, svg => svg.innerHTML));
});

test('a running single-step slice has no completed steps', () => {
  const live = railSlice(1, 'Single step', { currentStep: 'build', stepIndex: 1, stepTotal: 1 });
  renderRail({ ...BUSY, work: { ...WORK, active: [live] } });
  const [slice] = rows('Active');
  expect(slice?.textContent).toContain('Build1/1');
  expect(slice?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0');
});

test('slice cards clamp the title to two lines and show the milestone, the live step with its time and model, and a progress track; playbook cards lead with the objective and carry a violet wash', () => {
  const live = railSlice(1, 'A **very long** slice title', { currentStep: 'test', stepStartedAt: Date.now() - 42_000, activeModel: 'Claude Sonnet', stepIndex: 1, stepTotal: 4 });
  const run = playbook(2, 'UI Design', 'running', [
    step('research', 'agent', 'succeeded', { startedAt: 0 }),
    step('draft', 'agent', 'running', { startedAt: Date.now() - 60_000, model: 'Claude Opus' }),
    step('review', 'agent', 'pending'),
  ]);
  renderRail({ ...BUSY, needs: [], releases: [], agents: [], work: { ...WORK, active: [live], playbooks: [{ ...run, objective: 'Design the daily workspace overhaul\nwith more detail below' }, { ...playbook(3, 'Plain title', 'running', [step('go', 'agent', 'running')]), objective: '  ' }] } });
  const [slice, withObjective, withoutObjective] = rows('Active');
  expect(textOf(slice, 'p', 'className')).toContain('line-clamp-2');
  expect(slice?.textContent).toMatch(/^SliceM6\d+sA very long slice titleTest1\/4Claude Sonnet$/);
  expect(slice?.querySelector('.ml-auto')?.classList.contains('tabular-nums')).toBe(true);
  expect(slice?.dataset.kind).toBe('slice');
  expect(slice?.querySelector('[role="progressbar"]')?.childElementCount).toBe(4);
  expect(withoutObjective?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0');
  expect(barOf(slice)).toBe('Step 1 of 4');
  expect(withObjective?.dataset.kind).toBe('playbook');
  expect(withObjective?.className).toContain('bg-primary/6');
  expect(textOf(withObjective, 'p')).toBe('Design the daily workspace overhaul');
  expect(withObjective?.textContent).toMatch(/Draft2\/3Claude Opus· UI Design$/);
  expect(barOf(withObjective)).toBe('Step 2 of 3');
  expect(textOf(withoutObjective, 'p')).toBe('Plain title');
});

const textOf = (row: HTMLElement | undefined, selector: string, prop: 'textContent' | 'className' = 'textContent') => row?.querySelector(selector)?.[prop];
const barOf = (row: HTMLElement | undefined) => row?.querySelector('[role="progressbar"]')?.getAttribute('aria-label');
