import { type ReviewVerdict, type Workflow } from '@relay-v3/contract';
import { describe, expect, it } from 'vitest';
import { legacyCheckedTemplate } from '../pipeline/fixture';
import { mergeProgressOf, projectTrack } from './track';

type Attempt = { readonly outcome: string | null; readonly verdict?: ReviewVerdict | null; readonly elapsedMs?: number | null };

const ok = (elapsedMs: number | null = 10): Attempt => ({ outcome: 'succeeded', elapsedMs });
const fail = (elapsedMs: number | null = 10): Attempt => ({ outcome: 'failed', elapsedMs });
const running: Attempt = { outcome: null, elapsedMs: null };

function jsonOf(workflow: Pick<Workflow, 'steps'>): string {
  return JSON.stringify(workflow);
}

const feature = legacyCheckedTemplate('feature');
const gatedFeature = { ...feature, steps: feature.steps.map((step) => (step.step_type === 'gate' ? { ...step, enabled: true } : step)) };
const reviewOnly = {
  steps: feature.steps.filter((step) => step.step_name !== 'test'),
};

function toAttempts(map: Readonly<Record<string, Attempt>>) {
  return Object.fromEntries(Object.entries(map).map(([step, a]) => [step, { outcome: a.outcome, verdict: a.verdict ?? null, elapsedMs: a.elapsedMs ?? null }]));
}

describe('projectTrack', () => {
  it('returns an empty track when the pipeline snapshot has no steps', () => {
    expect(projectTrack({ pipeline: null, attempts: {}, currentStep: 'build', origin: null, scopeWarned: false, stopped: false }))
      .toEqual({ stepNames: [], stepOutcomes: {}, stepDurationsMs: [], stepTypes: {} });
    expect(projectTrack({ pipeline: '{}', attempts: toAttempts({ build: ok() }), currentStep: 'build', origin: null, scopeWarned: false, stopped: false }))
      .toEqual({ stepNames: [], stepOutcomes: {}, stepDurationsMs: [], stepTypes: {} });
  });

  it.each([
    {
      name: 'first pass with no origin',
      workflow: feature,
      attempts: { build: ok(5), test: running },
      currentStep: 'test',
      origin: null,
      stepNames: ['build', 'test', 'review', 'merge'],
      stepOutcomes: { build: 'succeeded' },
      stepDurationsMs: [5, null, null, null],
      stepIndex: 2,
      loopBack: undefined,
    },
    {
      name: 'repair return during test drops stale review outcome',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: { outcome: 'succeeded', verdict: 'changes_needed', elapsedMs: 7 }, repair: ok(9) },
      currentStep: 'test',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, null, null, 9, null],
      stepIndex: 2,
      loopBack: { from: 'repair', to: 'test' },
    },
    {
      name: 'repair return during review points arrow at review',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: running, repair: ok(9) },
      currentStep: 'review',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, 6, null, 9, null],
      stepIndex: 3,
      loopBack: { from: 'repair', to: 'review' },
    },
    {
      name: 'repair return post-origin at merge omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: ok(9), merge: running },
      currentStep: 'merge',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 9, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'review-only workflow points loopBack to review',
      workflow: reviewOnly,
      attempts: { build: ok(5), review: running, repair: ok(9) },
      currentStep: 'review',
      origin: 'repair',
      stepNames: ['build', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, null, 9, null],
      stepIndex: 2,
      loopBack: { from: 'repair', to: 'review' },
    },
    {
      name: 'gate revise during build points loopBack.to to build',
      workflow: gatedFeature,
      attempts: { build: running, test: ok(6), review: ok(7) },
      currentStep: 'build',
      origin: 'human_gate',
      stepNames: ['build', 'test', 'review', 'human_gate', 'merge'],
      stepOutcomes: { human_gate: 'succeeded' },
      stepDurationsMs: [null, null, null, null, null],
      stepIndex: 1,
      loopBack: { from: 'human_gate', to: 'build' },
    },
    {
      name: 'gate revise during repair points loopBack.to to repair',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: running },
      currentStep: 'repair',
      origin: 'human_gate',
      stepNames: ['build', 'test', 'review', 'repair', 'human_gate', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', human_gate: 'succeeded' },
      stepDurationsMs: [5, 6, 7, null, null, null],
      stepIndex: 4,
      loopBack: { from: 'human_gate', to: 'repair' },
    },
    {
      name: 'gate revise post-origin at merge omits loopBack',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), merge: running },
      currentStep: 'merge',
      origin: 'human_gate',
      stepNames: ['build', 'test', 'review', 'human_gate', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', human_gate: 'succeeded' },
      stepDurationsMs: [5, 6, 7, null, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'live replan appends after merge and omits loopBack when origin is absent',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: fail(6), repair: fail(8), replan: running },
      currentStep: 'replan',
      origin: null,
      stepNames: ['build', 'test', 'review', 'human_gate', 'merge', 'replan'],
      stepOutcomes: { build: 'succeeded', test: 'failed' },
      stepDurationsMs: [5, 6, null, null, null, null],
      stepIndex: 6,
      loopBack: undefined,
    },
    {
      name: 'carried replan sits before merge and loops back to build then test',
      workflow: feature,
      attempts: { build: running, replan: ok(12) },
      currentStep: 'build',
      origin: 'replan',
      stepNames: ['build', 'test', 'review', 'replan', 'merge'],
      stepOutcomes: { replan: 'succeeded' },
      stepDurationsMs: [null, null, null, 12, null],
      stepIndex: 1,
      loopBack: { from: 'replan', to: 'build' },
    },
    {
      name: 'carried replan post-origin at merge omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), replan: ok(12), merge: running },
      currentStep: 'merge',
      origin: 'replan',
      stepNames: ['build', 'test', 'review', 'replan', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', replan: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 12, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'resolve_conflict running sits before merge and hides merge conflict failure and loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: ok(8), merge: fail(3), resolve_conflict: running },
      currentStep: 'resolve_conflict',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'resolve_conflict', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 8, null, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'resolve_conflict re-testing preserves downstream review, repair, and enabled gate',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), merge: fail(3), resolve_conflict: ok(9) },
      currentStep: 'test',
      origin: 'resolve_conflict',
      stepNames: ['build', 'test', 'review', 'repair', 'human_gate', 'resolve_conflict', 'merge'],
      stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', human_gate: 'succeeded', resolve_conflict: 'succeeded' },
      stepDurationsMs: [5, null, 7, 8, null, 9, null],
      stepIndex: 2,
      loopBack: { from: 'resolve_conflict', to: 'test' },
    },
    {
      name: 'resolve_conflict post-origin at merge omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: ok(8), resolve_conflict: ok(9), merge: running },
      currentStep: 'merge',
      origin: 'resolve_conflict',
      stepNames: ['build', 'test', 'review', 'repair', 'resolve_conflict', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded', resolve_conflict: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 8, 9, null],
      stepIndex: 6,
      loopBack: undefined,
    },
    {
      name: 'in-scope rebase_repair re-testing preserves review and repair',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), merge: fail(3), rebase_repair: ok(11) },
      currentStep: 'test',
      origin: 'rebase_repair',
      scopeWarned: false,
      stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, null, 7, 8, 11, null],
      stepIndex: 2,
      loopBack: { from: 'rebase_repair', to: 'test' },
    },
    {
      name: 'scope-warned rebase_repair re-testing omits review while keeping repair',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), merge: fail(3), rebase_repair: ok(11) },
      currentStep: 'test',
      origin: 'rebase_repair',
      scopeWarned: true,
      stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, null, null, 8, 11, null],
      stepIndex: 2,
      loopBack: { from: 'rebase_repair', to: 'test' },
    },
    {
      name: 'scope-warned rebase_repair re-running review points arrow at review',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: running, repair: ok(8), merge: fail(3), rebase_repair: ok(11) },
      currentStep: 'review',
      origin: 'rebase_repair',
      scopeWarned: true,
      stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, 6, null, 8, 11, null],
      stepIndex: 3,
      loopBack: { from: 'rebase_repair', to: 'review' },
    },
    {
      name: 'both merge recoveries stay ordered before merge and arrow uses latest origin',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), resolve_conflict: ok(9), rebase_repair: ok(11), merge: fail(3) },
      currentStep: 'test',
      origin: 'rebase_repair',
      scopeWarned: false,
      stepNames: ['build', 'test', 'review', 'repair', 'resolve_conflict', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', resolve_conflict: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, null, 7, 8, 9, 11, null],
      stepIndex: 2,
      loopBack: { from: 'rebase_repair', to: 'test' },
    },
    {
      name: 'stopped slice omits loopBack while preserving surviving outcomes',
      workflow: feature,
      attempts: { build: ok(5), test: fail(6), review: ok(7), repair: ok(9) },
      currentStep: 'test',
      origin: 'repair',
      stopped: true,
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'failed', repair: 'succeeded' },
      stepDurationsMs: [5, 6, null, 9, null],
      stepIndex: 2,
      loopBack: undefined,
    },
    {
      name: 'unknown origin omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: running },
      currentStep: 'test',
      origin: 'deleted_step',
      stepNames: ['build', 'test', 'review', 'merge'],
      stepOutcomes: { build: 'succeeded' },
      stepDurationsMs: [5, null, null, null],
      stepIndex: 2,
      loopBack: undefined,
    },
  ] as const)('$name', (tc) => {
    const result = projectTrack({
      pipeline: jsonOf(tc.workflow),
      attempts: toAttempts(tc.attempts),
      currentStep: tc.currentStep,
      origin: tc.origin,
      scopeWarned: 'scopeWarned' in tc ? tc.scopeWarned : false,
      stopped: 'stopped' in tc ? tc.stopped : false,
    });
    expect(result.stepNames).toEqual(tc.stepNames);
    expect(result.stepOutcomes).toEqual(tc.stepOutcomes);
    expect(result.stepDurationsMs).toEqual(tc.stepDurationsMs);
    expect(result.stepIndex).toBe(tc.stepIndex);
    expect(result.stepTotal).toBe(tc.stepNames.length);
    expect(result.loopBack).toEqual(tc.loopBack);
  });

  it('places check_repair and post_rebase_repair before merge, and a merge paused on sign-off is not failed', () => {
    const track = projectTrack({
      pipeline: jsonOf(feature), attempts: toAttempts({ build: ok(5), test: ok(6), review: ok(7), check_repair: ok(8), post_rebase_repair: ok(9), merge: fail(3) }),
      currentStep: 'merge', origin: 'post_rebase_repair', scopeWarned: false, stopped: false,
    });
    expect(track.stepNames).toEqual(['build', 'test', 'review', 'check_repair', 'post_rebase_repair', 'merge']);
    expect(track.stepOutcomes.merge).toBe('failed');
    expect(projectTrack({
      pipeline: jsonOf(feature), attempts: toAttempts({ build: ok(5), test: ok(6), review: ok(7), merge: fail(3) }),
      currentStep: 'merge', origin: null, scopeWarned: false, stopped: false, awaitingSignOff: true,
    }).stepOutcomes).not.toHaveProperty('merge');
  });
});

describe('mergeProgressOf', () => {
  const base = { pipeline: jsonOf(feature), currentStep: 'merge', held: false, waitingForTestSlot: false, ahead: 2, phase: null, batch: null, followerOf: null };
  it('reports queue position, an open phase, a batch follower, and nothing when held, waiting for a slot or elsewhere', () => {
    expect(mergeProgressOf(base)).toEqual({ mergeActivity: { phase: 'queued', count: 2 } });
    expect(mergeProgressOf({ ...base, phase: 'batch_checking', batch: ['a', 'b'] })).toEqual({ mergeActivity: { phase: 'batch_checking', count: 2 } });
    expect(mergeProgressOf({ ...base, followerOf: 3 })).toEqual({ mergeActivity: { phase: 'batch_checking', count: 3 } });
    expect(mergeProgressOf({ ...base, phase: 'landing', batch: ['a', 'b'] })).toEqual({ mergeActivity: { phase: 'landing' } });
    expect(mergeProgressOf({ ...base, held: true })).toEqual({});
    expect(mergeProgressOf({ ...base, waitingForTestSlot: true })).toEqual({});
    expect(mergeProgressOf({ ...base, currentStep: 'build' })).toEqual({});
  });
});
