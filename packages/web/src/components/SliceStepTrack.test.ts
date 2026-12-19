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

    it('keeps every later step pending after an ordinary repair, since the engine walks them all again', () => {
      const [build, test, ...rest] = flow('running', 'pending');
      const withE2e = [build, test, { name: 'e2e', type: 'command', status: 'pending' }, ...rest];
      expect(trackLayout(withE2e, 'test', building).loopBack).toEqual({ from: 4, to: 1 });
      expect(states(withE2e, 'test')).toEqual(['build:done', 'test:active', 'e2e:pending', 'review:pending', 'repair:looped', 'merge:pending']);
    });
  });

  describe('merge recovery runs just before Merge and skips what the build already passed', () => {
    const types = { build: 'agent', test: 'command', review: 'review', repair: 'repair', merge: 'merge' };
    const railOf = (currentStep: string, stepNames: string[], stepOutcomes: Record<string, string>, stepStatus = building) =>
      railEntries({ currentStep, stepNames, stepOutcomes, stepTypes: types, stepDurationsMs: [] } as never, stepStatus, 5);
    const ran = { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' };
    const listed = [...names, 'resolve_conflict'];

    it('shows the recovery before a pending Merge while it resolves (Merge\'s interim conflict is not a failure)', () => {
      const resolving = railOf('resolve_conflict', listed, { ...ran, merge: 'failed' });
      expect(states(resolving, 'resolve_conflict')).toEqual(['build:done', 'test:done', 'review:done', 'repair:done', 'resolve_conflict:active', 'merge:pending']);
      expect(trackLayout(resolving, 'resolve_conflict', building).loopBack).toBeUndefined();
      // The drawer's steps carry the same facts: Merge failed on the conflict, the recovery is running.
      const drawer = listed.map(name => ({ name, type: types[name as keyof typeof types], status: name === 'resolve_conflict' ? 'running' : name === 'merge' ? 'failed' : 'succeeded' }));
      expect(states(drawer, 'resolve_conflict')).toEqual(states(resolving, 'resolve_conflict'));
    });

    it('loops from the resolved conflict to the re-running Test, keeping Review and Repair done', () => {
      // Test runs again: the rail omits the outcomes downstream of it, but for the recovery that succeeded.
      const retest = railOf('test', listed, { build: 'succeeded', resolve_conflict: 'succeeded' });
      expect(states(retest, 'test')).toEqual(['build:done', 'test:active', 'review:done', 'repair:done', 'resolve_conflict:looped', 'merge:pending']);
      expect(trackLayout(retest, 'test', building).loopBack).toEqual({ from: 4, to: 1 });
      const drawer = listed.map(name => ({ name, type: types[name as keyof typeof types], status: name === 'test' ? 'running' : name === 'merge' ? 'failed' : 'succeeded' }));
      expect(states(drawer, 'test')).toEqual(states(retest, 'test'));
    });

    it('keeps the arrow on Test once Merge runs, and ends with every node done', () => {
      const merging = railOf('merge', listed, { ...ran, resolve_conflict: 'succeeded' });
      expect(states(merging, 'merge')).toEqual(['build:done', 'test:done', 'review:done', 'repair:done', 'resolve_conflict:looped', 'merge:active']);
      expect(trackLayout(merging, 'merge', building).loopBack).toEqual({ from: 4, to: 1 });
      const merged = [...merging.filter(step => step.name !== 'merge'), { name: 'merge', type: 'merge', status: 'succeeded' }];
      expect(states(merged, null).every(entry => entry.endsWith(':done'))).toBe(true);
    });

    it('lets Review show as it runs when a rebase repair strayed out of scope', () => {
      const rebased = [...names, 'rebase_repair'];
      expect(states(railOf('review', rebased, { ...ran, rebase_repair: 'succeeded' }), 'review'))
        .toEqual(['build:done', 'test:done', 'review:active', 'repair:done', 'rebase_repair:looped', 'merge:pending']);
      expect(states(railOf('test', rebased, { build: 'succeeded', rebase_repair: 'succeeded' }), 'test'))
        .toEqual(['build:done', 'test:active', 'review:pending', 'repair:done', 'rebase_repair:looped', 'merge:pending']);
    });

    it('still shows a Merge that finally failed in red', () => {
      const waiting = sliceStatusOf({ state: 'active', hold: { code: 'merge_failed', reason: 'conflict', since: 1 }, nextRetryAt: null });
      expect(states(railOf('merge', listed, { ...ran, resolve_conflict: 'succeeded' }, waiting), 'merge', waiting).at(-1)).toBe('merge:failed');
      expect(states(railOf('merge', names, ran, waiting), 'merge', waiting).at(-1)).toBe('merge:failed');
    });

    it('draws one node per step in order, with a Repair that never ran staying hidden', () => {
      const noRepair = railOf('resolve_conflict', ['build', 'test', 'review', 'merge', 'resolve_conflict'], { build: 'succeeded', test: 'succeeded', review: 'succeeded' });
      expect(states(noRepair, 'resolve_conflict')).toEqual(['build:done', 'test:done', 'review:done', 'resolve_conflict:active', 'merge:pending']);
    });

    it('puts the arrow on the latest recovery, the same on the rail and in the drawer', () => {
      const both = [...names, 'resolve_conflict', 'rebase_repair'];
      const rail = railOf('test', both, { build: 'succeeded', rebase_repair: 'succeeded' });
      const drawer = both.map(name => ({ name, type: types[name as keyof typeof types], status: name === 'test' ? 'running' : name === 'merge' ? 'failed' : 'succeeded' }));
      for (const entries of [rail, drawer]) {
        expect(trackLayout(entries, 'test', building).loopBack).toEqual({ from: 5, to: 1 });
        expect(states(entries, 'test').filter(entry => entry.endsWith(':looped'))).toEqual(['rebase_repair:looped']);
      }
    });
  });
});
