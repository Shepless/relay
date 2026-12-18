// @vitest-environment jsdom
import { sliceStatusOf, type SliceStatus } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket, type OpenWire, type ViewValue } from '../transport/ws';
import type { ScopeSlice } from './roadmap-card-model';
import { LiveSliceCard } from './SliceCard';
import { ActiveWork } from './LeadRailWork';
import { SliceStepTrack, useNow } from './SliceStepTrack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function trackConnection() {
  let wire: Parameters<OpenWire>[0] | undefined;
  const subscriptions = new Map<string, string>();
  const socket = new RelaySocket(events => {
    wire = events;
    return { send: (text) => {
      const message = JSON.parse(text) as { type: string; subId: string; view: { name: string } };
      if (message.type === 'view.sub') subscriptions.set(message.view.name, message.subId);
    }, close: () => undefined };
  });
  wire?.opened();
  return { socket, patch: (view: { name: 'workRail'; value: ViewValue<'workRail'> } | { name: 'slice'; value: ViewValue<'slice'> }, rev: number) => {
    const subId = subscriptions.get(view.name);
    expect(subId).toBeDefined();
    wire?.message(JSON.stringify({ type: 'view.patch', subId, rev, view }));
  } };
}

function LiveDrawer({ detail, status }: Omit<Parameters<typeof SliceStepTrack>[0], 'now'> & { status: SliceStatus }) {
  const now = useNow(true);
  return <SliceStepTrack detail={detail} status={status} now={now} />;
}

function tooltips(tracks: readonly Element[]) {
  return tracks.map(track => Array.from(track.querySelectorAll('[data-slot="tooltip-trigger"]'), node => node.ariaLabel));
}

const sliceId = '11111111-2222-4333-8444-555555555555' as ScopeSlice['sliceId'];
const milestoneId = '66666666-7777-4888-8999-000000000000' as ScopeSlice['milestoneId'];

test('chat pairs workflow and timing with the running model in a 16px card', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const slice: ScopeSlice = {
    sliceId, milestoneId, position: 1, title: 'Slice', state: 'active', hold: null, nextRetryAt: null,
    workflowSlug: 'feature', currentStep: 'build', outcome: '', steps: [], checks: { met: 0, total: 0 },
    timing: { createdAt: 0, startedAt: 0, currentStepStartedAt: 0, endedAt: null, mergeMs: null },
    activeRunner: 'codex', activeModel: 'live-model', activeEffort: 'high',
  };
  try {
    act(() => root.render(<LiveSliceCard slice={slice} projectId={null} code={null} open={() => {}} />));
    const row = host.querySelector('.gap-4.p-4 > .justify-between');
    expect(row?.firstElementChild?.querySelector('[data-work-type]')?.textContent).toBe('Feature');
    expect(row?.firstElementChild?.textContent).toContain('Started');
    expect(row?.lastElementChild?.querySelector('[data-provider-logo="codex"]')).toBeTruthy();
    expect(row?.lastElementChild?.textContent).toBe('live-model · High');
  } finally {
    act(() => root.unmount());
  }
});

function expectRepairState(track: Element, at: number) {
  expect(track.querySelector('polygon') !== null).toBe(at < 3);
  expect(track.querySelectorAll('[data-tone]')[3]?.getAttribute('data-tone')).toBe(at < 3 ? 'looped' : at === 3 ? 'active' : 'done');
}

test('the three live surfaces agree through a blocking review, retry backoff, re-verification and Merge', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const { socket, patch } = trackConnection();
  const stepNames = ['build', 'test', 'review', 'repair', 'merge'];
  try {
    for (const [rev, phase] of ['repair', 'build', 'backoff', 'test', 'review', 'merge'].entries()) {
      vi.setSystemTime(10_000 + rev * 10_000);
      const retrying = phase === 'backoff';
      const currentStep = retrying ? 'test' : phase;
      const at = stepNames.indexOf(currentStep);
      const stepStartedAt = Date.now() - (retrying ? 7_000 : 2_000);
      const attemptOutcome = (name: string) => name === 'review' && currentStep === 'repair' ? 'failed' as const : 'succeeded' as const;
      const steps = stepNames.map(name => ({
        name, type: name, status: name === currentStep ? 'running' : attemptOutcome(name),
        startedAt: name === currentStep ? stepStartedAt : 0,
        durationMs: name === currentStep ? null : 1_000,
        ...(retrying && name === currentStep && { status: 'failed', endedAt: stepStartedAt + 3_000, durationMs: 3_000 }),
      }));
      const common = { sliceId, milestoneId, title: 'Slice', state: 'active', hold: null,
        nextRetryAt: retrying ? Date.now() + 10_000 : null, workflowSlug: 'feature', currentStep } as const;
      const slice: ScopeSlice = { ...common, position: 1, outcome: '', steps: [], checks: { met: 0, total: 0 },
        timing: { createdAt: 0, startedAt: 0, currentStepStartedAt: stepStartedAt, endedAt: null, mergeMs: null } };
      const status = sliceStatusOf(slice);
      const stepOutcomes = Object.fromEntries(stepNames.flatMap((name, i) => i < at || (name === 'repair' && at < i) ? [[name, attemptOutcome(name)]] : []));
      const rail = { ...common, stepNames, stepOutcomes, stepStartedAt,
        stepDurationsMs: stepNames.map(name => name in stepOutcomes ? 1_000 : null), updatedAt: 0, queuedSeq: null, milestoneCode: null, milestoneTitle: '' };
      const detail = { currentStep, stepNames, steps, holdDetail: null };
      act(() => root.render(<TransportProvider socket={socket}>
        <LiveSliceCard slice={slice} projectId="p" code={null} open={() => {}} />
        <ActiveWork running={[{ slice: rail, status }]} ticking playbooks={[]} agents={[]} onOpenSlice={() => {}} onOpenPlaybook={() => {}} onOpenAgent={() => {}} />
        <LiveDrawer detail={detail} status={status} />
      </TransportProvider>));
      act(() => patch({ name: 'workRail', value: { active: [rail], queued: [], recent: [], playbooks: [] } }, rev + 1));
      // Advance only the clock after the view patch. Each surface starts at the same clock tick.
      act(() => vi.advanceTimersByTime(1_000));
      const tracks = Array.from(host.querySelectorAll('ol[aria-label="Steps"]'));
      expect(tracks).toHaveLength(3);
      const labels = tooltips(tracks);
      const currentLabel = currentStep[0]!.toUpperCase() + currentStep.slice(1);
      expect(labels[0]?.[at]).toBe(retrying ? 'Test · Retrying (8s)' : currentLabel + ' · Running (3s)');
      expect(labels[1]).toEqual(labels[0]);
      expect(labels[2]).toEqual(labels[0]);
      if (currentStep === 'repair') {
        expect(labels[0]?.[2]).toBe('Review · Failed');
        act(() => vi.advanceTimersByTime(2_000));
        expect(tooltips(tracks).map(each => each[at])).toEqual(Array(3).fill('Repair · Running (5s)'));
      }
      for (const track of tracks) expectRepairState(track, at);
    }
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});

test.each([
  ['build', true, 'Build · Needs you'],
  ['build', false, 'Build · Failed'],
  ['merge', undefined, 'Merge · Running'],
] as const)('all three tracks agree before a new %s dispatch with budget cap %s', (currentStep, budgetCapReached, expected) => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const { socket, patch } = trackConnection();
  const reason = budgetCapReached ? 'Budget cap 1 reached: spent 1.5' : 'Build failed';
  const hold = budgetCapReached === undefined ? null : { code: 'escalation_exhausted', reason, since: 30_000 } as const;
  const holdDetail = hold && { code: hold.code, stepName: currentStep, attempts: 1, lastError: reason,
    ...(budgetCapReached && { budgetCapReached }) };
  const common = { sliceId, milestoneId, title: 'Slice', state: 'active', hold, nextRetryAt: null, workflowSlug: 'feature', currentStep } as const;
  const slice: ScopeSlice = { ...common, position: 1, outcome: '', steps: [], checks: { met: 0, total: 0 },
    timing: { createdAt: 0, startedAt: 0, currentStepStartedAt: null, endedAt: null, mergeMs: null } };
  const status = sliceStatusOf(slice);
  const stepNames = [currentStep];
  const rail = { ...common, stepNames, stepOutcomes: { [currentStep]: 'failed' as const }, stepDurationsMs: [30_000],
    ...(budgetCapReached !== undefined && { budgetCapReached }), updatedAt: 30_000, queuedSeq: null, milestoneCode: null, milestoneTitle: '' };
  const steps = [{ name: currentStep, type: currentStep, status: 'failed', startedAt: 0, endedAt: 30_000, durationMs: 30_000 }];
  const detail = { currentStep, stepNames, steps, holdDetail };
  try {
    act(() => root.render(<TransportProvider socket={socket}>
      <LiveSliceCard slice={slice} projectId="p" code={null} open={() => {}} />
      <ActiveWork running={[{ slice: rail, status }]} ticking={false} playbooks={[]} agents={[]} onOpenSlice={() => {}} onOpenPlaybook={() => {}} onOpenAgent={() => {}} />
      <SliceStepTrack detail={detail} status={status} now={40_000} />
    </TransportProvider>));
    act(() => patch({ name: 'workRail', value: { active: [rail], queued: [], recent: [], playbooks: [] } }, 1));
    const tracks = Array.from(host.querySelectorAll('ol[aria-label="Steps"]'));
    expect(tooltips(tracks)).toEqual([[expected], [expected], [expected]]);
    if (!hold) expect(tracks[2]?.textContent).toBe('Merge, active—');
  } finally {
    act(() => root.unmount());
  }
});

test('after Merge clears currentStep, chat keeps the drawer’s repair and inserted Replan timings', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const { socket, patch } = trackConnection();
  const stepNames = ['build', 'test', 'review', 'repair', 'replan', 'merge'];
  const common = { sliceId, state: 'completed', hold: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null } as const;
  const steps = stepNames.map((name, i) => ({ name, type: name, status: 'succeeded' as const, durationMs: (i + 1) * 1000 }));
  const detail = { ...common, stepNames, steps, holdDetail: null, checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false };
  const slice: ScopeSlice = { ...common, milestoneId, position: 1, title: 'Slice', outcome: '', checks: { met: 0, total: 0 },
    steps: steps.filter(step => step.name !== 'replan').map(({ name, type, status }) => ({ name, type, status })),
    timing: { createdAt: 0, startedAt: 0, currentStepStartedAt: null, endedAt: 30_000, mergeMs: 6_000 } };
  try {
    act(() => root.render(<TransportProvider socket={socket}>
      <LiveSliceCard slice={slice} projectId="p" code={null} open={() => {}} />
      <SliceStepTrack detail={detail} status={sliceStatusOf(slice)} now={30_000} />
    </TransportProvider>));
    act(() => patch({ name: 'slice', value: detail }, 1));
    const [chat, drawer] = tooltips(Array.from(host.querySelectorAll('ol[aria-label="Steps"]')));
    expect(chat).toEqual(['Build · Done (1s)', 'Test · Done (2s)', 'Review · Done (3s)', 'Repair · Done (4s)', 'Replan · Done (5s)', 'Merge · Done (6s)']);
    expect(chat).toEqual(drawer);
    expect(host.querySelector('polygon')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});
