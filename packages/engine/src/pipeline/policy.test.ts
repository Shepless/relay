import type { DispatchId, WorkflowStep } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { reviewResult } from './adapters';
import { RuntimeStore } from './runtime';
import { holdOf, type HoldDetail } from './fsm';
import { verdictTool } from '../tools/verdict';
import { addSlice, scriptedAdapters, sliceRow, testProject, testRunner, workflow } from './fixture';
import { CHECK_REPAIR, conflictStep, onFailure, POST_REBASE_REPAIR, REBASE_REPAIR, recheckStep, repairsLeft, RESOLVE_CONFLICT, stepNamed, type Failure } from './policy';

const feature = workflow('feature');
const stepOf = (name: string): WorkflowStep => feature.steps.find((step) => step.step_name === name)!;

/** A failure of `step` with nothing spent on recovering yet, `patch` applied. */
const failure = (step: string, patch: Partial<Failure> = {}): Failure => ({
  workflow: feature, step: stepOf(step), dispatchId: 'd1' as DispatchId, attempt: 1, verdict: null, error: 'It failed',
  findings: [], retriesUsed: 0, checkRepairs: 0, reviewRepairs: 0, repairLane: null, replanUsed: false, ...patch,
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
});

const repairs = stepOf('repair').max_retries + 1;
const testsFailed = { failureKind: 'tests_failed', error: '1 test failed' } as const;
const checkRepair = { kind: 'check_repair', step: { ...stepOf('repair'), step_name: CHECK_REPAIR } };
const postRebaseRepair = { kind: 'post_rebase_repair', step: { ...stepOf('repair'), step_name: POST_REBASE_REPAIR } };

test('a failed check on a build that never moved (or with no basis recorded) is repaired in place, within 1 + the repair step\'s retries, then holds for the owner: never a replan', () => {
  expect(onFailure(failure('merge', testsFailed))).toEqual(checkRepair);
  expect(onFailure(failure('merge', { ...testsFailed, mergeBasis: 'as_built', checkRepairs: repairs - 1 }))).toEqual(checkRepair);
  // a check repair that failed in any way runs again while repairs are left
  const repairer = stepNamed(feature, CHECK_REPAIR, null)!;
  expect(onFailure({ ...failure('merge', { checkRepairs: repairs - 1 }), step: repairer })).toEqual(checkRepair);
  // spent: the reviewed code is kept and the owner decides, even where the workflow would replan and no check has passed
  // only a merge's own result names what failed; a failed repair ran no check (even one sent by a guardrail), so it is told neutrally
  const told = [
    [failure('merge', { ...testsFailed, checkRepairs: repairs }), `The build still fails the project’s checks after ${repairs} automatic repairs.`],
    [failure('merge', { ...testsFailed, checkRepairs: repairs, findings: ['no-secrets'] }), `The build still fails a guardrail after ${repairs} automatic repairs.`],
    [{ ...failure('merge', { checkRepairs: repairs, findings: ['no-secrets'] }), step: repairer }, `Automatic repair failed after ${repairs} automatic repairs.`],
  ] as const;
  for (const [spent, reason] of told) {
    const held = onFailure({ ...spent, replanUsed: false });
    expect(held).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
    expect(held.kind === 'owner' && held.hold.reason).toBe(`${reason} Fix it on the slice’s branch, then retry the merge.`);
  }
});

test('a failed check after rebasing onto newer work is repaired on the rebased build, up to twice, then holds as merge_failed saying so', () => {
  const rebased = { ...testsFailed, mergeBasis: 'rebased' } as const;
  expect(onFailure(failure('merge', rebased))).toEqual(postRebaseRepair);
  const repairer = stepNamed(feature, POST_REBASE_REPAIR, null)!;
  expect(onFailure({ ...failure('merge', { rebaseRepairsUsed: 1 }), step: repairer })).toEqual(postRebaseRepair);
  // the retired name older runs carry reads the same
  expect(onFailure({ ...failure('merge', { rebaseRepairsUsed: 1 }), step: stepNamed(feature, REBASE_REPAIR, null)! })).toEqual({ kind: 'post_rebase_repair', step: { ...stepOf('repair'), step_name: POST_REBASE_REPAIR } });
  const spent = onFailure(failure('merge', { ...rebased, rebaseRepairsUsed: 2 }));
  expect(spent).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', detail: { lastError: '1 test failed' } } });
  expect(spent.kind === 'owner' && spent.hold.reason).toBe('The build still fails the project’s checks once it’s brought up to date with the main branch after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.');
  // a failed post-rebase repair after a guardrail failure claims no check result
  const repairSpent = onFailure({ ...failure('merge', { rebaseRepairsUsed: 2, findings: ['no-secrets'] }), step: repairer });
  expect(repairSpent.kind === 'owner' && repairSpent.hold.reason).toBe('Automatic repair failed on the build brought up to date with the main branch after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.');
});

test('a workflow that does not repair holds a failed merge check at once, told by what it ran on', () => {
  for (const flow of [workflow('feature', { onFailure: 'pause_owner' }), workflow('feature', {}, { repair: { enabled: false } })]) {
    const asBuilt = onFailure({ ...failure('merge', testsFailed), workflow: flow });
    expect(asBuilt).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', reason: 'The build fails the project’s checks. Fix it on the slice’s branch, then retry the merge.' } });
    expect(onFailure({ ...failure('merge', { ...testsFailed, mergeBasis: 'rebased' }), workflow: flow })).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
  }
});

test('a merge check that did not run or ran out of time holds as check_did_not_run at once: no retry, no repair', () => {
  for (const failureKind of ['did_not_run', 'timed_out'] as const) {
    expect(onFailure(failure('merge', { failureKind }))).toMatchObject({ kind: 'owner', hold: { code: 'check_did_not_run' } });
  }
});

test('a failed Checks step is repaired and rechecked from itself; one that did not run or timed out holds with no paid repair', () => {
  const checks: WorkflowStep = { step_name: 'checks', step_type: 'command', adapter: 'project-check', enabled: true, models: [], max_retries: 0, timeout_ms: null, idle_timeout_ms: null };
  const flow = { ...feature, steps: feature.steps.flatMap((step) => (step.step_name === 'build' ? [step, checks] : [step])) };
  const failed = { ...failure('repair'), workflow: flow, step: checks };
  expect(onFailure({ ...failed, failureKind: 'tests_failed' })).toEqual({ kind: 'repair', step: stepOf('repair') });
  expect(recheckStep(flow)).toBe(checks);
  for (const failureKind of ['did_not_run', 'timed_out'] as const) {
    expect(onFailure({ ...failed, failureKind })).toMatchObject({ kind: 'owner', hold: { code: 'check_did_not_run' } });
  }
});

test('a merge refused for any other reason (push, pull request, branch) retries with backoff while it may, then holds as merge_failed', () => {
  const merge = stepOf('merge');
  expect(onFailure(failure('merge', { retriesUsed: 0 }))).toEqual(merge.max_retries > 0 ? { kind: 'retry' } : expect.objectContaining({ kind: 'owner' }));
  expect(onFailure(failure('merge', { retriesUsed: merge.max_retries }))).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('an empty build holds as merge_failed at once: it is not a conflict to resolve', () => {
  expect(onFailure(failure('merge', { failureKind: 'empty_build' }))).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed' } });
});

test('a repair that changed nothing holds at once: at the merge for a merge repair, at the repair otherwise', () => {
  const idle = { failureKind: 'empty_build' as const };
  for (const name of [CHECK_REPAIR, POST_REBASE_REPAIR]) {
    const merge = onFailure({ ...failure('repair', idle), step: stepNamed(feature, name, null)! });
    expect(merge).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', reason: 'The repair found nothing to change. Retry to check the merge again.' } });
  }
  expect(onFailure(failure('repair', { ...idle, repairLane: 'check', checkRepairs: 1 }))).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
  const reviewLane = onFailure(failure('repair', { ...idle, repairLane: 'review', reviewRepairs: 1 }));
  expect(reviewLane).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
});

test('a repair reverted for straying out of scope runs again while repairs are left', () => {
  expect(onFailure(failure('repair', { failureKind: 'scope_violation' }))).toMatchObject({ kind: 'repair' });
});

test('check and review repairs are separate budgets: spending one leaves the other whole', () => {
  expect(onFailure(failure('review', { verdict: 'changes_needed', checkRepairs: repairs }))).toMatchObject({ kind: 'repair' });
  // a failing repair draws on the lane it was scheduled for
  expect(onFailure(failure('repair', { repairLane: 'review', checkRepairs: repairs }))).toMatchObject({ kind: 'repair' });
  expect(onFailure(failure('repair', { repairLane: 'review', reviewRepairs: repairs }))).toMatchObject({ kind: 'owner' });
});

test.for(['spend', 'repairs', 'repeat'] as const)('repeat-hold-routing-proof: the %s limit keeps only the latest blocking review findings', async (limit, { onTestFinished }) => {
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  addSlice(conn, 's1');
  const verdict = verdictTool(conn, () => 1);
  const store = new RuntimeStore(conn);
  const { adapters, calls } = scriptedAdapters();
  const runner = testRunner(conn, { ...adapters, review: {
    async run({ dispatchId, attempt }) {
      verdict({
        verdict: 'changes_needed', summary: 'Saving failed',
        findings: [
          { severity: 'must', defectClass: 'lost-write', text: `Write lost on attempt ${attempt}` },
          { severity: 'small', text: 'Rename variable' },
        ],
      }, { role: 'worker', sessionId: 'reviewer', dispatchId });
      return { ...reviewResult(store, dispatchId), usage: { inputTokens: 1, outputTokens: 0, costUsd: 1 } };
    },
  } });
  runner.start('s1', workflow('feature', {}, {
    review: { token_or_cost_cap: limit === 'spend' ? 2 : 10 },
    repair: { max_retries: limit === 'repairs' ? 0 : 3 },
  }));
  expect(await runner.run('s1')).toEqual({ status: 'held' });
  const attempts = limit === 'repeat' ? 3 : 2;
  expect(calls).toEqual(limit === 'repeat' ? ['build', 'repair', 'repair'] : ['build', 'repair']);
  const detail = sliceRow(conn, 's1').hold?.detail;
  expect(detail).toMatchObject({
    code: 'escalation_exhausted', stepName: 'review', attempts, findings: [`[must] Write lost on attempt ${attempts}`],
  });
  if (limit === 'repeat') expect(detail).toMatchObject({ lastError: 'Saving failed', repeatedClass: { lane: 'review', key: 'class:lost-write' } });
  else expect(detail).not.toHaveProperty('repeatedClass');
  if (limit === 'spend') expect(detail).toMatchObject({
    budgetCapReached: true, lastError: 'Budget cap 2 reached: spent 2\nSaving failed',
  });
  else expect(detail).not.toHaveProperty('budgetCapReached');
});

test('replan only from the check lane, never from a review lane', () => {
  const spent = { checkRepairs: repairs, reviewRepairs: repairs };
  expect(onFailure(failure('repair', { ...spent, repairLane: 'check' }))).toEqual({ kind: 'replan' });
  // never from a review, or from a repair scheduled for a review: hold with the worktree intact
  for (const stuck of [
    failure('review', { ...spent, verdict: 'changes_needed' }),
    failure('repair', { ...spent, repairLane: 'review' }),
  ]) expect(onFailure(stuck)).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
  expect(onFailure(failure('repair', { ...spent, repairLane: 'check', replanUsed: true }))).toMatchObject({ kind: 'owner' });
});

test('stepNamed finds a workflow step, the replan, the conflict resolution and the merge repairs', () => {
  const design = stepOf('build');
  expect(stepNamed(feature, 'review', null)).toBe(stepOf('review'));
  expect(stepNamed(feature, 'replan', design)).toMatchObject({ step_name: 'replan', step_type: 'agent' });
  expect(stepNamed(feature, 'replan', null)).toBeUndefined();
  expect(stepNamed(feature, RESOLVE_CONFLICT, null)).toMatchObject({ step_name: RESOLVE_CONFLICT, step_type: 'repair' });
  for (const name of [CHECK_REPAIR, POST_REBASE_REPAIR, REBASE_REPAIR]) expect(stepNamed(feature, name, null)).toEqual({ ...stepOf('repair'), step_name: name });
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
  expect(holdOf(details[2] as HoldDetail).reason).toContain('Edit the workflow to choose a different AI tool for “Plan review”');
  expect(holdOf(details[5] as HoldDetail).reason).toBe('The “Plan review” step failed 3 times in a row. Open the build to see why.');
  expect(holdOf(details[3] as HoldDetail).reason).toContain('Gemini, Codex');
  expect(holdOf(details[8] as HoldDetail).reason).toBe('Its changes clash with newer work on the main branch, and Relay couldn’t combine them automatically. Open the build to see the files, then try again.');
  const empty = onFailure(failure('merge', { failureKind: 'empty_build', error: 'Nothing committed to merge: rebuild needed (run 0a1b2c3d-… has no build worktree to repair)' }));
  expect(empty).toMatchObject({ kind: 'owner', hold: { reason: 'The build didn’t change anything, so there’s nothing to merge. Retry to build it again.', detail: { lastError: expect.stringContaining('0a1b2c3d') } } });
});
