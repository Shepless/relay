import { sliceStatusOf } from '@relay-v3/contract';
import { describe, expect, it } from 'vitest';
import { railEntries, trackLayout } from './SliceStepTrack';

const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
const stopped = sliceStatusOf({ state: 'active', hold: { code: 'stopped', reason: 'stopped', since: 1 }, nextRetryAt: null });

const names = ['build', 'test', 'review', 'repair', 'merge'];
const states = (entries: Parameters<typeof trackLayout>[0], current: string | null, status = building) =>
  trackLayout(entries, current, status).steps.map(({ entry, state }) => `${entry.name}:${state}`);

describe('trackLayout', () => {
  it('loops back from a repair that succeeded behind the re-running test (workRail shape)', () => {
    // Test is running for the third time; the rail omits Review's stale outcome and keeps Repair's success.
    const rail = { currentStep: 'test', stepNames: names, stepOutcomes: { build: 'succeeded', repair: 'succeeded' }, stepDurationsMs: [9, null, null, 4, null] };
    const entries = railEntries({ ...rail, budgetCapReached: undefined } as never, building, 5);
    const layout = trackLayout(entries, 'test', building);
    expect(layout.loopBack).toEqual({ from: 3, to: 1 });
    expect(states(entries, 'test')).toEqual(['build:done', 'test:active', 'review:pending', 'repair:looped', 'merge:pending']);
  });

  it('loops back on the slice.steps fallback, whose review still carries its stale success', () => {
    const steps = [['build', 'succeeded'], ['test', 'running'], ['review', 'succeeded'], ['repair', 'succeeded'], ['merge', 'pending']] as const;
    const entries = steps.map(([name, status]) => ({ name, type: name === 'repair' ? 'repair' : 'agent', status }));
    expect(trackLayout(entries, 'test', building).loopBack).toEqual({ from: 3, to: 1 });
    expect(states(entries, 'test')).toEqual(['build:done', 'test:active', 'review:pending', 'repair:looped', 'merge:pending']);
  });

  it('draws no return on a first pass, nor for a stopped slice', () => {
    const first = [{ name: 'build', status: 'succeeded' }, { name: 'test', status: 'running' }, { name: 'review', status: 'pending' }];
    expect(trackLayout(first, 'test', building).loopBack).toBeUndefined();
    const repaired = [{ name: 'build', status: 'succeeded' }, { name: 'test', status: 'running' }, { name: 'repair', type: 'repair', status: 'succeeded' }];
    expect(trackLayout(repaired, 'test', stopped).loopBack).toBeUndefined();
  });

  describe('the return always lands on where checks restart', () => {
    const flow = (test: string, review: string) => [
      { name: 'build', type: 'agent', status: 'succeeded' }, { name: 'test', type: 'command', status: test },
      { name: 'review', type: 'review', status: review }, { name: 'repair', type: 'repair', status: 'succeeded' }, { name: 'merge', type: 'merge', status: 'pending' },
    ];

    it('points at Test while it re-runs and still at Test once Review is running', () => {
      expect(trackLayout(flow('running', 'pending'), 'test', building).loopBack).toEqual({ from: 3, to: 1 });
      const reviewing = flow('succeeded', 'running');
      expect(trackLayout(reviewing, 'review', building).loopBack).toEqual({ from: 3, to: 1 });
      expect(states(reviewing, 'review')).toEqual(['build:done', 'test:done', 'review:active', 'repair:looped', 'merge:pending']);
    });

    it('targets the first review without a test step, and the current step when no check type is known', () => {
      const reviewFirst = [{ name: 'build', type: 'agent', status: 'succeeded' }, { name: 'review', type: 'review', status: 'running' }, { name: 'repair', type: 'repair', status: 'succeeded' }];
      expect(trackLayout(reviewFirst, 'review', building).loopBack).toEqual({ from: 2, to: 1 });
      const untyped = flow('succeeded', 'running').map(({ name, status }) => ({ name, status }));
      expect(trackLayout(untyped, 'review', building).loopBack).toEqual({ from: 3, to: 2 });
    });

    it('applies on the rail track, whose step types come from the workflow, and not to a stopped slice', () => {
      const rail = { currentStep: 'review', stepNames: names, stepOutcomes: { build: 'succeeded', test: 'succeeded', repair: 'succeeded' },
        stepTypes: { build: 'agent', test: 'command', review: 'review', repair: 'repair', merge: 'merge' }, stepDurationsMs: [] };
      const entries = railEntries(rail as never, building, 5);
      expect(trackLayout(entries, 'review', building).loopBack).toEqual({ from: 3, to: 1 });
      expect(trackLayout(entries, 'review', stopped).loopBack).toBeUndefined();
    });
  });
});
