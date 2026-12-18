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

function railConnection() {
  let wire: Parameters<OpenWire>[0] | undefined;
  let subId: string | undefined;
  const socket = new RelaySocket(events => {
    wire = events;
    return { send: (text) => {
      const message = JSON.parse(text) as { type: string; subId?: string };
      if (message.type === 'view.sub') subId = message.subId;
    }, close: () => undefined };
  });
  wire?.opened();
  return { socket, patch: (active: ViewValue<'workRail'>['active'], rev: number) => {
    expect(subId).toBeDefined();
    wire?.message(JSON.stringify({ type: 'view.patch', subId, rev, view: { name: 'workRail', value: { active, queued: [], recent: [], playbooks: [] } } }));
  } };
}

function LiveDrawer({ detail, status }: Omit<Parameters<typeof SliceStepTrack>[0], 'now'> & { status: SliceStatus }) {
  const now = useNow(true);
  return <SliceStepTrack detail={detail} status={status} now={now} />;
}

function tooltips(tracks: readonly Element[]) {
  return tracks.map(track => Array.from(track.querySelectorAll('[data-slot="tooltip-trigger"]'), node => node.ariaLabel));
}

test('the three live surfaces agree through a blocking review, re-verification and Merge', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const { socket, patch } = railConnection();
  const stepNames = ['build', 'test', 'review', 'repair', 'merge'];
  try {
    for (const [rev, currentStep] of ['repair', 'build', 'test', 'review', 'merge'].entries()) {
      vi.setSystemTime(10_000 + rev * 10_000);
      const at = stepNames.indexOf(currentStep);
      const stepStartedAt = Date.now() - 2_000;
      const attemptOutcome = (name: string) => name === 'review' && currentStep === 'repair' ? 'failed' as const : 'succeeded' as const;
      const steps = stepNames.map(name => ({
        name, type: name, status: name === currentStep ? 'running' : attemptOutcome(name),
        startedAt: name === currentStep ? stepStartedAt : 0,
        durationMs: name === currentStep ? null : 1_000,
      }));
      const common = { sliceId: '11111111-2222-4333-8444-555555555555' as ScopeSlice['sliceId'],
        milestoneId: '66666666-7777-4888-8999-000000000000' as ScopeSlice['milestoneId'],
        title: 'Slice', state: 'active', hold: null, nextRetryAt: null, workflowSlug: 'feature', currentStep } as const;
      const slice: ScopeSlice = { ...common, position: 1, outcome: '', steps: [], checks: { met: 0, total: 0 },
        timing: { createdAt: 0, startedAt: 0, currentStepStartedAt: stepStartedAt, endedAt: null, mergeMs: null } };
      const status = sliceStatusOf(slice);
      const stepOutcomes = Object.fromEntries(stepNames.flatMap((name, i) => i < at || (name === 'repair' && at < i) ? [[name, attemptOutcome(name)]] : []));
      const rail = { ...common, stepNames, stepOutcomes, stepStartedAt,
        stepDurationsMs: stepNames.map(name => name in stepOutcomes ? 1_000 : null), updatedAt: 0, queuedSeq: null, milestoneCode: null, milestoneTitle: '' };
      const detail = { currentStep, stepNames, steps };
      act(() => root.render(<TransportProvider socket={socket}>
        <LiveSliceCard slice={slice} projectId="p" code={null} open={() => {}} />
        <ActiveWork running={[{ slice: rail, status }]} ticking playbooks={[]} agents={[]} onOpenSlice={() => {}} onOpenPlaybook={() => {}} onOpenAgent={() => {}} />
        <LiveDrawer detail={detail} status={status} />
      </TransportProvider>));
      act(() => patch([rail], rev + 1));
      // Advance only the clock after the view patch. Each surface starts at the same clock tick.
      act(() => vi.advanceTimersByTime(1_000));
      const tracks = Array.from(host.querySelectorAll('ol[aria-label="Steps"]'));
      expect(tracks).toHaveLength(3);
      const labels = tooltips(tracks);
      const currentLabel = currentStep[0]!.toUpperCase() + currentStep.slice(1);
      expect(labels[0]?.[at]).toBe(currentLabel + ' · Running (3s)');
      expect(labels[1]).toEqual(labels[0]);
      expect(labels[2]).toEqual(labels[0]);
      if (currentStep === 'repair') {
        expect(labels[0]?.[2]).toBe('Review · Failed');
        act(() => vi.advanceTimersByTime(2_000));
        expect(tooltips(tracks).map(each => each[at])).toEqual(Array(3).fill('Repair · Running (5s)'));
      }
      for (const track of tracks) {
        expect(track.querySelector('polygon') !== null).toBe(at < 3);
        expect(track.querySelectorAll('[data-tone]')[3]?.getAttribute('data-tone')).toBe(at < 3 ? 'looped' : at === 3 ? 'active' : 'done');
      }
    }
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
