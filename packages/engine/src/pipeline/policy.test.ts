import type { DispatchId, WorkflowStep } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { holdOf, type HoldDetail } from './fsm';
import { workflow } from './fixture';
import { conflictStep, onFailure, REBASE_REPAIR, repairsLeft, RESOLVE_CONFLICT, stepNamed, type Failure } from './policy';

const feature = workflow('feature');
const stepOf = (name: string): WorkflowStep => feature.steps.find((step) => step.step_name === name)!;

/** A failure of `step` with nothing spent on recovering yet, `patch` applied. */
const failure = (step: string, patch: Partial<Failure> = {}): Failure => ({
  workflow: feature, step: stepOf(step), dispatchId: 'd1' as DispatchId, attempt: 1, verdict: null, error: 'It failed',
  findings: [], retriesUsed: 0, checkRepairs: 0, reviewRepairs: 0, repairLane: null, hasPassingCheck: false, replanUsed: false, ...patch,
});

test.each(['no_verdict', 'runner_error'] as const)('a review that ended %s switches reviewer at once: never a repair or a replan', (failureKind) => {
  expect(onFailure(failure('review', { failureKind }))).toEqual({ kind: 'switch' });
  // however much recovery the slice has spent
  expect(onFailure(failure('review', { failureKind, retriesUsed: 9, checkRepairs: 9, reviewRepairs: 9, replanUsed: true }))).toEqual({ kind: 'switch' });
});

test('a review with no verdict and no runner abort retries while it may, then holds: still never a repair or a replan', () => {
  const review = stepOf('review');
  expect(onFailure(failure('review'))).toEqual(review.max_retries > 0 ? { kind: 'retry' } : expect.objectContaining({ kind: 'owner' }));
  expect(onFailure(failure('review', { retriesUsed: review.max_retries }))).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
});

test('a review verdict asking for changes still goes to repair: only execution failures switch', () => {
  expect(onFailure(failure('review', { verdict: 'changes_needed' }))).toMatchObject({ kind: 'repair' });
  // a runner-abort kind next to a real verdict is a verdict, not an execution failure
  expect(onFailure(failure('review', { verdict: 'changes_needed', failureKind: 'no_verdict' }))).toMatchObject({ kind: 'repair' });
});

test('a merge conflict is resolved up to three times on the Coder\'s repair step; a fourth, or one with no Coder, holds as merge_failed', () => {
  const resolve = onFailure(failure('merge', { failureKind: 'merge_conflict', files: ['a.ts'] }));
  expect(resolve).toEqual({ kind: 'resolve_conflict', step: { ...stepOf('repair'), step_name: RESOLVE_CONFLICT, step_type: 'repair' } });
  for (const conflictResolutionsUsed of [1, 2]) {
    expect(onFailure(failure('merge', { failureKind: 'merge_conflict', conflictResolutionsUsed }))).toMatchObject({ kind: 'resolve_conflict' });
  }
  // The merge queue's own words name the branch and a commit: they stay in the detail, and the owner reads the plain clash.
  const gaveWay = 'Gave way in the merge queue: relay/slice-ab12cd34 conflicts with main at 3f9e1c2a7b44';
  expect(onFailure(failure('merge', { failureKind: 'merge_conflict', files: ['a.ts'], conflictResolutionsUsed: 3, error: gaveWay })))
    .toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', reason: holdOf({ code: 'merge_failed', files: [], lastError: '' }).reason, detail: { files: ['a.ts'], lastError: gaveWay } } });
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

test('failing tests on a rebased build are repaired on it at once, up to twice, then hold as merge_failed saying what to do', () => {
  const rebaseRepair = { kind: 'rebase_repair', step: { ...stepOf('repair'), step_name: REBASE_REPAIR } };
  const testsFailed = { failureKind: 'tests_failed', error: '1 test failed' } as const;
  // the merge's re-test, the check after a merge recovery, and a rebase repair that failed in any way: never a blind retry
  expect(onFailure(failure('merge', testsFailed))).toEqual(rebaseRepair);
  expect(onFailure(failure('test', { ...testsFailed, inMergeRecovery: true }))).toEqual(rebaseRepair);
  const repairer = stepNamed(feature, REBASE_REPAIR, null)!;
  expect(onFailure({ ...failure('merge'), step: repairer })).toEqual(rebaseRepair);
  expect(onFailure({ ...failure('merge', { rebaseRepairsUsed: 1 }), step: repairer })).toEqual(rebaseRepair);

  const spent = onFailure(failure('test', { ...testsFailed, inMergeRecovery: true, rebaseRepairsUsed: 2 }));
  expect(spent).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', detail: { lastError: '1 test failed' } } });
  expect(spent.kind === 'owner' && spent.hold.reason).toBe('The build still fails its tests after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.');
  expect(onFailure({ ...failure('merge', { rebaseRepairsUsed: 2 }), step: repairer })).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('failing tests before any merge recovery take the usual repair; a workflow that does not repair holds a rebased build at once', () => {
  expect(onFailure(failure('test', { failureKind: 'tests_failed' }))).toEqual({ kind: 'repair', step: stepOf('repair') });
  for (const flow of [workflow('feature', { onFailure: 'pause_owner' }), workflow('feature', {}, { repair: { enabled: false } })]) {
    expect(onFailure({ ...failure('merge', { failureKind: 'tests_failed' }), workflow: flow })).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
  }
});

test('an empty build holds as merge_failed at once: it is not a conflict to resolve', () => {
  expect(onFailure(failure('merge', { failureKind: 'empty_build' }))).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('a repair that changed nothing holds at once: at the merge for a rebase repair, at the check for a check-lane repair, at the repair otherwise', () => {
  const idle = { failureKind: 'empty_build' as const };
  const rebase = onFailure({ ...failure('repair', idle), step: stepNamed(feature, REBASE_REPAIR, null)! });
  expect(rebase).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', reason: 'The repair found nothing to change. Retry to check the merge again.' } });
  expect(onFailure(failure('repair', { ...idle, repairLane: 'check', checkRepairs: 1 }))).toMatchObject({ kind: 'owner', heldAt: 'test', hold: { code: 'escalation_exhausted' } });
  const reviewLane = onFailure(failure('repair', { ...idle, repairLane: 'review', reviewRepairs: 1 }));
  expect(reviewLane).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
  expect(reviewLane).not.toHaveProperty('heldAt');
});

test('a repair reverted for straying out of scope runs again while repairs are left', () => {
  expect(onFailure(failure('repair', { failureKind: 'scope_violation' }))).toMatchObject({ kind: 'repair' });
});

const repairs = stepOf('repair').max_retries + 1;

test('check and review repairs are separate budgets: spending one leaves the other whole', () => {
  expect(onFailure(failure('review', { verdict: 'changes_needed', checkRepairs: repairs }))).toMatchObject({ kind: 'repair' });
  expect(onFailure(failure('test', { failureKind: 'tests_failed', reviewRepairs: repairs }))).toMatchObject({ kind: 'repair' });
  // a failing repair draws on the lane it was scheduled for
  expect(onFailure(failure('repair', { repairLane: 'review', checkRepairs: repairs }))).toMatchObject({ kind: 'repair' });
  expect(onFailure(failure('repair', { repairLane: 'review', reviewRepairs: repairs }))).toMatchObject({ kind: 'owner' });
});

test('replan only when the tests never passed: a check lane with no passing check and not a review', () => {
  const spent = { checkRepairs: repairs, reviewRepairs: repairs };
  expect(onFailure(failure('test', { ...spent, failureKind: 'tests_failed' }))).toEqual({ kind: 'replan' });
  expect(onFailure(failure('repair', { ...spent, repairLane: 'check' }))).toEqual({ kind: 'replan' });
  // never after a check passed, from a review, or from a repair scheduled for a review: hold with the worktree intact
  for (const stuck of [
    failure('test', { ...spent, failureKind: 'tests_failed', hasPassingCheck: true }),
    failure('review', { ...spent, verdict: 'changes_needed' }),
    failure('repair', { ...spent, repairLane: 'review' }),
  ]) expect(onFailure(stuck)).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
  expect(onFailure(failure('test', { ...spent, failureKind: 'tests_failed', replanUsed: true }))).toMatchObject({ kind: 'owner' });
});

test('stepNamed finds a workflow step, the replan, the conflict resolution and the rebase repair', () => {
  const design = stepOf('build');
  expect(stepNamed(feature, 'test', null)).toBe(stepOf('test'));
  expect(stepNamed(feature, 'replan', design)).toMatchObject({ step_name: 'replan', step_type: 'agent' });
  expect(stepNamed(feature, 'replan', null)).toBeUndefined();
  expect(stepNamed(feature, RESOLVE_CONFLICT, null)).toMatchObject({ step_name: RESOLVE_CONFLICT, step_type: 'repair' });
  expect(stepNamed(feature, REBASE_REPAIR, null)).toEqual({ ...stepOf('repair'), step_name: REBASE_REPAIR });
  expect(stepNamed(feature, 'nothing', null)).toBeUndefined();
});

test('each lane has 1 + the repair step\'s max_retries repairs, check and review counted apart', () => {
  const repair = stepOf('repair');
  const spent = { checkRepairs: repair.max_retries + 1, reviewRepairs: repair.max_retries };
  expect([repairsLeft(repair, 'check', spent), repairsLeft(repair, 'review', spent)]).toEqual([false, true]);
});

test('every hold tells its step by display name and its tools by product name, never a slug, key or id', () => {
  const details: HoldDetail[] = [
    { code: 'no_model', workflowSlug: 'feature', stepName: 'plan-review', stepType: 'agent', missingSlots: [] },
    { code: 'no_model', workflowSlug: 'feature', stepName: 'plan-review', stepType: 'agent', missingSlots: [{ runner: 'codex', model: 'gpt-5', reason: 'over_quota' }] },
    { code: 'no_reviewer', workflowSlug: 'feature', stepName: 'plan-review', builderFamily: 'agy', configuredCount: 1 },
    { code: 'quota', runners: ['agy', 'codex'], earliestResetAt: 10 },
    { code: 'needs_decision', dispatchId: '22222222-3333-4444-8555-666666666666' as DispatchId, summary: '', findings: [] },
    { code: 'escalation_exhausted', stepName: 'plan-review', attempts: 3, lastError: 'tests_failed' },
    { code: 'baseline_failing', commitId: 'abc1234def', summary: '' },
    { code: 'check_did_not_run', stepName: 'plan-review', lastError: 'command not found' },
    { code: 'merge_failed', files: ['a.ts'], lastError: 'CONFLICT (content): a.ts' },
  ];
  for (const detail of details) {
    const { reason } = holdOf(detail);
    expect(reason, detail.code).not.toMatch(/plan-review|_|\bagy\b|abc1234|[0-9a-f]{8}-|CONFLICT|a\.ts/u);
  }
  expect(holdOf(details[5] as HoldDetail).reason).toBe('The “Plan review” step failed 3 times in a row. Open the build to see why.');
  expect(holdOf(details[3] as HoldDetail).reason).toContain('Gemini, Codex');
  expect(holdOf(details[8] as HoldDetail).reason).toBe('Its changes clash with newer work on the main branch, and Relay couldn’t combine them automatically. Open the build to see the files, then try again.');
  const empty = onFailure(failure('merge', { failureKind: 'empty_build', error: 'Nothing committed to merge: rebuild needed (run 0a1b2c3d-… has no build worktree to repair)' }));
  expect(empty).toMatchObject({ kind: 'owner', hold: { reason: 'The build didn’t change anything, so there’s nothing to merge. Retry to build it again.', detail: { lastError: expect.stringContaining('0a1b2c3d') } } });
});
