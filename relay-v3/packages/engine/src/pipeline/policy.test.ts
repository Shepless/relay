import type { DispatchId, WorkflowStep } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { workflow } from './fixture';
import { conflictStep, onFailure, RESOLVE_CONFLICT, stepNamed, type Failure } from './policy';

const feature = workflow('feature');
const stepOf = (name: string): WorkflowStep => feature.steps.find((step) => step.step_name === name)!;

/** A failure of `step` with nothing spent on recovering yet, `patch` applied. */
const failure = (step: string, patch: Partial<Failure> = {}): Failure => ({
  workflow: feature, step: stepOf(step), dispatchId: 'd1' as DispatchId, attempt: 1, verdict: null, error: 'It failed',
  findings: [], retriesUsed: 0, repairsUsed: 0, replanUsed: false, ...patch,
});

test.each(['no_verdict', 'runner_error', 'tool_blocked_blank'] as const)('a review that ended %s switches reviewer at once: never a repair or a replan', (failureKind) => {
  expect(onFailure(failure('review', { failureKind }))).toEqual({ kind: 'switch' });
  // however much recovery the slice has spent
  expect(onFailure(failure('review', { failureKind, retriesUsed: 9, repairsUsed: 9, replanUsed: true }))).toEqual({ kind: 'switch' });
});

test('a review with no verdict and no runner abort retries while it may, then holds: still never a repair or a replan', () => {
  const review = stepOf('review');
  expect(onFailure(failure('review'))).toEqual(review.max_retries > 0 ? { kind: 'retry' } : expect.objectContaining({ kind: 'owner' }));
  expect(onFailure(failure('review', { retriesUsed: review.max_retries }))).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
});

test('a review verdict asking for changes still goes to repair: only execution failures switch', () => {
  expect(onFailure(failure('review', { verdict: 'changes_needed' }))).toMatchObject({ kind: 'repair' });
  // a runner-abort kind next to a real verdict is a verdict, not an execution failure
  expect(onFailure(failure('review', { verdict: 'approve_with_fixes', failureKind: 'no_verdict' }))).toMatchObject({ kind: 'repair' });
});

test('a merge conflict is resolved once on the Coder\'s repair step; a second, or one with no Coder, holds as merge_failed', () => {
  const resolve = onFailure(failure('merge', { failureKind: 'merge_conflict', files: ['a.ts'] }));
  expect(resolve).toEqual({ kind: 'resolve_conflict', step: { ...stepOf('repair'), step_name: RESOLVE_CONFLICT, step_type: 'repair' } });
  expect(onFailure(failure('merge', { failureKind: 'merge_conflict', files: ['a.ts'], conflictResolutionsUsed: 1 })))
    .toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', detail: { files: ['a.ts'] } } });
  const noCoder = workflow('feature', {}, { build: { enabled: false }, repair: { enabled: false } });
  expect(onFailure({ ...failure('merge', { failureKind: 'merge_conflict' }), workflow: noCoder })).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('a failed resolution, or the check on it rolling back as merge_conflict, holds as merge_failed with no repair', () => {
  const resolver = conflictStep(feature)!;
  expect(onFailure({ ...failure('merge'), step: resolver, failureKind: 'merge_conflict', conflictResolutionsUsed: 1 })).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
  // whatever way it failed: a resolution never repairs
  expect(onFailure({ ...failure('merge'), step: resolver, conflictResolutionsUsed: 1 })).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
  expect(onFailure(failure('test', { failureKind: 'merge_conflict', conflictResolutionsUsed: 1 }))).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('an empty build holds as merge_failed at once: it is not a conflict to resolve', () => {
  expect(onFailure(failure('merge', { failureKind: 'empty_build' }))).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('a repair reverted for straying out of scope runs again while repairs are left', () => {
  expect(onFailure(failure('repair', { failureKind: 'scope_violation' }))).toMatchObject({ kind: 'repair' });
});

test('stepNamed finds a workflow step, the replan and the conflict resolution', () => {
  const design = stepOf('build');
  expect(stepNamed(feature, 'test', null)).toBe(stepOf('test'));
  expect(stepNamed(feature, 'replan', design)).toMatchObject({ step_name: 'replan', step_type: 'agent' });
  expect(stepNamed(feature, 'replan', null)).toBeUndefined();
  expect(stepNamed(feature, RESOLVE_CONFLICT, null)).toMatchObject({ step_name: RESOLVE_CONFLICT, step_type: 'repair', role: stepOf('repair').role });
  expect(stepNamed(feature, 'nothing', null)).toBeUndefined();
});
