// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, type RpcOutput, type RunId, type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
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
  sliceId: sliceId(n), milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Rail', sliceCode: `M6-${n}`, title, state: 'active', hold: null, nextRetryAt: null,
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
  queued: [railSlice(7, 'Next up (M6-7)', { state: 'queued', queuedSeq: 1, workflowSlug: 'bugfix' }), railSlice(8, 'After that', { state: 'queued', queuedSeq: 2 })],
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
      <TooltipProvider><LeadRail
        projectId="p1" needs={fed.needs} leadChats={[]} runningAgents={fed.agents}
        onOpenChat={() => undefined} onOpenAgent={(agent) => void agents.push(agent.title)} onOpenSlice={(id) => void opened.push(id)} onOpenPlaybook={(id) => void playbooks.push(id)}
      /></TooltipProvider>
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
  expect(labels()).toEqual(['Needs you', 'Active', 'Queued']);

  // A held slice also present in the inbox keeps its full card and appears once.
  expect(section('Needs you')?.querySelector('h3')?.textContent).toBe('Needs you · 3');
  expect(texts('Needs you').map((text) => text?.replace(/waiting \S+$/, ''))).toEqual(['Approve release v3.14.0M6Gate', 'M6-3 Gated oneFeatureAt gate · Ready for review', expect.stringMatching(/^M6-4 Merge oneFeatureMerge failed · Main moved under it/)]);
  expect(rows('Needs you').map(tonesOf)).toEqual([['needs_user'], ['needs_user'], ['needs_user']]);
  expect(rows('Needs you').map((row) => row.querySelector('svg')?.parentElement?.getAttribute('data-tone') ?? 'icon')).toEqual(['icon', 'needs_user', 'needs_user']);
  expect(rail()?.textContent).not.toMatch(/Stopped one|Quota one/);

  // the slices in flight, then the agents with their run time; a retry waits calmly and only a build spins
  expect(texts('Active')).toEqual([expect.stringMatching(/^M6-1 ComposerFeatureBuild$/), expect.stringMatching(/^M6-2 Retry oneFeatureTest$/), expect.stringMatching(/^Fix the parserCoder\d+[smhd]$/)]);
  expect(rows('Active').map((row) => tonesOf(row)[0])).toEqual(['building', 'retrying', 'building']);
  expect(texts('Queued')).toEqual(['M6-7 Next up#1Bugfix', 'M6-8 After that#2Feature']);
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

test('an open run keeps its finished worker visible without signalling running work on the tab', () => {
  renderRail({ work: { ...WORK, active: [], queued: [] }, releases: [], needs: [], agents: [{ ...AGENT, state: 'done', endedAt: 60_000 }] });
  expect(labels()).toEqual(['Active']);
  expect(tonesOf(rows('Active')[0]!)[0]).toBe('completed');
  expect(rail()?.querySelector('[aria-label="Inspector"] button .animate-pulse')).toBeNull();
});

test('finished work alone leaves a calm empty state with a way to Work', () => {
  renderRail({ work: { ...WORK, active: [], queued: [], playbooks: PLAYBOOKS.slice(2) }, releases: RELEASES.slice(1), needs: [], agents: [] });
  expect(labels()).toEqual([]);
  expect(rail()?.textContent).toContain('All quietOpen Work');
  act(() => link('Open Work').click());
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('playbook runs are grouped by where they stand and open their run; a run\'s step sessions are not listed again as agents', () => {
  const { playbooks, agents } = renderRail({ ...BUSY, work: { ...WORK, playbooks: PLAYBOOKS } });
  expect(labels()).toEqual(['Needs you', 'Active', 'Queued']);
  // the gate's run waits for the owner, naming the gate, with a Gate badge that is not colour alone
  expect(texts('Needs you')[3]).toMatch(/^Playbookwaiting \S+Look into itWaiting at gate· Plan the launch · 2\/2/);
  expect(rows('Needs you')[3]?.querySelector('[data-tone="needs_user"]')).not.toBeNull();
  // a running run shows its active step and spins; the agent that ran the gate run's step is not a second row
  expect(texts('Active')).toEqual([expect.stringMatching(/^M6-1 Composer/), expect.stringMatching(/^M6-2 Retry one/), expect.stringMatching(/^Playbook\d+[smhd]Look into itDraft1\/1· Draft the brief$/)]);
  expect(tonesOf(rows('Active')[2]!)[0]).toBe('building');
  act(() => rows('Needs you')[3]!.click());
  act(() => rows('Active')[2]!.click());
  expect(playbooks).toEqual([runId(1), runId(2)]);
  expect(agents).toEqual([]);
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

function expectStepNodes(steps: HTMLElement[]) {
  const nodes = steps.map(step => step.firstElementChild!);
  expect(nodes.map(node => node.className)).toEqual(
    ['bg-primary', 'border-destructive', 'bg-primary', 'border-primary', 'border-muted-foreground'].map(tone => expect.stringContaining(tone)),
  );
  expect(nodes[0]?.querySelector('svg')).not.toBeNull();
  expect(nodes[1]?.querySelector('svg.lucide-x')).not.toBeNull();
  expect(nodes[3]?.querySelector('.rounded-full.bg-primary')).not.toBeNull();
  expect(nodes[4]?.childElementCount).toBe(0);
  expect(steps[3]?.previousElementSibling?.className).toContain('bg-primary/70');
  expect(steps[4]?.previousElementSibling?.className).toContain('bg-muted-foreground');
}

test('active repair shows one code, workflow, provider, effort and a focusable tooltip for each step', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const live = railSlice(1, 'A **very long** slice title (M6-1)', {
    currentStep: 'repair', stepStartedAt: Date.now() - 42_000, activeModel: 'gpt-6.3-astra', activeRunner: 'codex',
    activeEffort: 'medium', stepIndex: 4, stepTotal: 5, stepNames: ['build', 'test', 'review', 'repair', 'merge'],
    stepOutcomes: { build: 'succeeded', test: 'failed', review: 'succeeded' },
    stepDurationsMs: [74_000, 38_000, null, 100, 100],
  });
  renderRail({ ...BUSY, work: { ...WORK, active: [live] } });
  const [slice] = rows('Active');
  expect(textOf(slice, 'p', 'className')).toContain('line-clamp-2');
  expect(slice?.textContent).toMatch(/^M6-1 A very long slice title\d+sFeaturegpt-6.3-astra · Medium/);
  expect(slice?.querySelector('[data-provider-logo="codex"]')).not.toBeNull();
  expect(slice?.querySelector('[data-work-type="feature"] svg')).not.toBeNull();
  const steps = Array.from(slice!.querySelectorAll<HTMLElement>('[data-slot="tooltip-trigger"]'));
  expect(steps.map(step => step.ariaLabel)).toEqual(['Build · Done (1m 14s)', 'Test · Failed', 'Review · Done', 'Repair · Running', 'Merge · Pending']);
  expectStepNodes(steps);
  for (const [i, trigger] of steps.entries()) {
    expect(trigger.classList.contains('flex-col')).toBe(true);
    expect(trigger.firstElementChild?.className).toContain('size-4');
    const label = trigger.lastElementChild!;
    expect(label.textContent).toBe(trigger.ariaLabel?.split(' · ')[0]);
    expect(label.className).toContain('text-[10.5px]');
    expect(label.className).toContain(i === 3 ? 'text-primary' : 'text-muted-foreground');
    await act(async () => trigger.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(trigger.ariaLabel);
  }
});

test('playbooks lead with the objective and show step progress', () => {
  const run = playbook(2, 'UI Design', 'running', [
    step('research', 'agent', 'succeeded', { startedAt: 0 }),
    step('draft', 'agent', 'running', { startedAt: Date.now() - 60_000, model: 'Claude Opus' }),
    step('review', 'agent', 'pending'),
  ]);
  renderRail({ ...BUSY, needs: [], releases: [], agents: [], work: { ...WORK, active: [], playbooks: [{ ...run, objective: 'Design the daily workspace overhaul\nwith more detail below' }, { ...playbook(3, 'Plain title', 'running', [step('go', 'agent', 'running')]), objective: '  ' }] } });
  const [withObjective, withoutObjective] = rows('Active');
  expect(withoutObjective?.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0');
  expect(withObjective?.dataset.kind).toBe('playbook');
  expect(textOf(withObjective, 'p')).toBe('Design the daily workspace overhaul');
  expect(withObjective?.textContent).toMatch(/Draft2\/3Claude Opus· UI Design$/);
  expect(barOf(withObjective)).toBe('Step 2 of 3');
  expect(textOf(withoutObjective, 'p')).toBe('Plain title');
});

const textOf = (row: HTMLElement | undefined, selector: string, prop: 'textContent' | 'className' = 'textContent') => row?.querySelector(selector)?.[prop];
const barOf = (row: HTMLElement | undefined) => row?.querySelector('[role="progressbar"]')?.getAttribute('aria-label');
