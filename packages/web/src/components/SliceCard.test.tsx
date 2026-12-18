// @vitest-environment jsdom
import { sliceStatusOf } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test } from 'vitest';
import type { ScopeSlice } from './roadmap-card-model';
import { LiveSliceCard } from './SliceCard';
import { SliceCard as AgentCard } from './LeadRailWork';
import { SliceStepTrack } from './SliceStepTrack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test('chat, Agents and drawer agree through re-verification and Merge', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const stepNames = ['build', 'test', 'review', 'repair', 'merge'];
  try {
    for (const currentStep of ['build', 'test', 'review', 'merge']) {
      const at = stepNames.indexOf(currentStep);
      const steps: ScopeSlice['steps'] = stepNames.map(name => ({ name, type: name, status: name === currentStep ? 'running' : 'succeeded' }));
      const slice = { title: 'Slice', state: 'active', hold: null, nextRetryAt: null, workflowSlug: 'feature', currentStep, steps,
        timing: { startedAt: null, currentStepStartedAt: null } } as ScopeSlice;
      const status = sliceStatusOf(slice);
      const stepOutcomes = Object.fromEntries(stepNames.flatMap((name, i) => i < at || name === 'repair' ? [[name, 'succeeded' as const]] : []));
      const rail = { ...slice, stepNames, stepOutcomes, updatedAt: 0, queuedSeq: null, milestoneCode: null, milestoneTitle: '' };
      const detail = { currentStep, stepNames, steps };
      act(() => root.render(<>
        <LiveSliceCard slice={slice} projectId={null} code={null} open={() => {}} />
        <AgentCard slice={rail} status={status} now={0} onOpenSlice={() => {}} />
        <SliceStepTrack detail={detail} status={status} now={0} />
      </>));
      const tracks = Array.from(host.querySelectorAll('ol[aria-label="Steps"]'));
      expect(tracks).toHaveLength(3);
      const labels = Array.from(tracks, track => Array.from(track.querySelectorAll('[data-slot="tooltip-trigger"]'), node => node.ariaLabel));
      expect(labels[0]?.[at]).toBe(stepNames[at]![0]!.toUpperCase() + currentStep.slice(1) + ' · Running');
      expect(labels[1]).toEqual(labels[0]);
      expect(labels[2]).toEqual(labels[0]);
      for (const track of tracks) {
        expect(track.querySelector('[aria-current] [role="img"]')?.ariaLabel).toBe(labels[0]?.[at]);
        expect(track.querySelector('polygon') !== null).toBe(currentStep !== 'merge');
        expect(track.querySelectorAll('[data-tone]')[3]?.getAttribute('data-tone')).toBe(at < 3 ? 'looped' : 'done');
      }
    }
  } finally {
    act(() => root.unmount());
  }
});
