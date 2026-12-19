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
});
