import { expect, test } from 'vitest';
import {
  checkSignOff, HOLD_CODES, isDone, isHoldCode, isInFlight, isOwnerHoldCode, needsOwner, OWNER_HOLD_CODES, sliceStatusOf, SYSTEM_HOLD_CODES,
  type HoldCode, type LifecycleState, type SliceHold, type SliceStatus,
} from './index';

const hold = (code: HoldCode): SliceHold => ({ code, reason: `held: ${code}`, since: 1 });

test('hold codes split into owner, system and stop, and the guards accept exactly their own set', () => {
  expect([...HOLD_CODES].sort()).toEqual([...OWNER_HOLD_CODES, ...SYSTEM_HOLD_CODES, 'stopped'].sort());
  for (const code of HOLD_CODES) {
    expect(isHoldCode(code), code).toBe(true);
    expect(isOwnerHoldCode(code), code).toBe((OWNER_HOLD_CODES as readonly string[]).includes(code));
  }
  expect(['tired', 'no_available_model', 'quota_exhausted', ''].some(isHoldCode)).toBe(false);
});

test('status follows strict precedence: terminal > hold > retry > building > queued > planned', () => {
  // Terminal beats any hold or retry.
  expect(sliceStatusOf({ state: 'released', hold: hold('quota'), nextRetryAt: 5 })).toEqual({ kind: 'released', label: 'Released' });
  expect(sliceStatusOf({ state: 'completed', hold: hold('merge_failed') })).toEqual({ kind: 'merged', label: 'Merged' });
  // A hold beats a due retry, and keeps its fixed label, reason and queued flag.
  const held: Array<[HoldCode, SliceStatus]> = [
    ['waiting_owner', { kind: 'waiting_owner', label: 'Ready for review', code: 'waiting_owner', reason: 'held: waiting_owner', queued: false }],
    ['owner_requested', { kind: 'waiting_owner', label: 'Needs sign-off', code: 'owner_requested', reason: 'held: owner_requested', queued: false }],
    ['needs_decision', { kind: 'waiting_owner', label: 'Needs decision', code: 'needs_decision', reason: 'held: needs_decision', queued: false }],
    ['no_model', { kind: 'waiting_owner', label: 'No model ready', code: 'no_model', reason: 'held: no_model', queued: false }],
    ['no_reviewer', { kind: 'waiting_owner', label: 'Reviewer needed', code: 'no_reviewer', reason: 'held: no_reviewer', queued: false }],
    ['escalation_exhausted', { kind: 'waiting_owner', label: 'Build stuck', code: 'escalation_exhausted', reason: 'held: escalation_exhausted', queued: false }],
    ['check_did_not_run', { kind: 'waiting_owner', label: 'Checks couldn’t run', code: 'check_did_not_run', reason: 'held: check_did_not_run', queued: false }],
    ['merge_failed', { kind: 'waiting_owner', label: 'Merge conflict', code: 'merge_failed', reason: 'held: merge_failed', queued: false }],
    ['quota', { kind: 'held', label: 'Paused · usage limit', code: 'quota', reason: 'held: quota', queued: false }],
    ['baseline_failing', { kind: 'held', label: 'Main branch failing', code: 'baseline_failing', reason: 'held: baseline_failing', queued: false }],
    ['stopped', { kind: 'stopped', label: 'Stopped', code: 'stopped', reason: 'held: stopped', queued: false }],
  ];
  expect(held.map(([code]) => code).sort()).toEqual([...HOLD_CODES].sort());
  for (const [code, status] of held) expect(sliceStatusOf({ state: 'active', hold: hold(code), nextRetryAt: 5 }), code).toEqual(status);
  // consistent-signoff-wording: current and saved holds ask for the same decision, independent of delivery.
  const reason = 'Confirm these checks before merging: Owner verified; Docs updated';
  const signOff = checkSignOff(reason);
  expect(signOff).toMatchObject({ heading: 'Confirm checks', action: 'Approve checks', checks: ['Owner verified', 'Docs updated'], question: 'Mark these checks as met and continue?' });
  for (const message of [reason, 'Checks not ruled: manual-ok (Owner verified); docs-ok (Docs updated)']) {
    expect(sliceStatusOf({ state: 'active', hold: { ...hold('owner_requested'), reason: message } }))
      .toMatchObject({ kind: 'waiting_owner', label: 'Needs your sign-off', signOff });
  }
  expect(sliceStatusOf({ state: 'active', hold: { ...hold('needs_decision'), reason } })).not.toHaveProperty('signOff');
  for (const [mode, heading, next] of [
    ['direct', 'Confirm checks before merging', 'merge into the target branch'],
    ['milestone_branch', 'Confirm checks before merging', 'merge into the milestone branch'],
    ['pull_request', 'Confirm checks before opening a pull request', 'open a pull request'],
    ['pr_fix', 'Confirm checks before updating the pull request', 'update the pull request'],
  ] as const) {
    expect(checkSignOff(reason, mode)).toEqual({ ...signOff, heading, question: `Mark these checks as met and ${next}?` });
  }
  // A preflight hold on a queued slice carries queued: true and its hold reason.
  expect(sliceStatusOf({ state: 'queued', hold: { code: 'no_model', reason: 'Configure a coder model', since: 1 } })).toEqual({
    kind: 'waiting_owner', label: 'No model ready', code: 'no_model', reason: 'Configure a coder model', queued: true,
  });
  expect(sliceStatusOf({ state: 'queued', hold: { code: 'quota', reason: 'Rate limit reached', since: 1 } })).toEqual({
    kind: 'held', label: 'Paused · usage limit', code: 'quota', reason: 'Rate limit reached', queued: true,
  });
  expect(sliceStatusOf({ state: 'queued', hold: { code: 'stopped', reason: 'Stopped by owner', since: 1 } })).toEqual({
    kind: 'stopped', label: 'Stopped', code: 'stopped', reason: 'Stopped by owner', queued: true,
  });
  // Unheld: retry beats building; queue position beats planned but never an active slice.
  expect(sliceStatusOf({ state: 'active', hold: null, nextRetryAt: 5 })).toEqual({ kind: 'retrying', label: 'Retrying' });
  expect(sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null }, { queuePosition: 1 })).toEqual({ kind: 'building', label: 'Running' });
  expect(sliceStatusOf({ state: 'queued', hold: null })).toEqual({ kind: 'queued', label: 'Queued', queuePosition: null });
  expect(sliceStatusOf({ state: 'planned', hold: null }, { queuePosition: 3 })).toEqual({ kind: 'queued', label: 'Queued', queuePosition: 3 });
  expect(sliceStatusOf({ state: 'planned', hold: null })).toEqual({ kind: 'planned', label: 'Planned' });
});

test('helpers classify every status kind', () => {
  const at = (state: LifecycleState, code: HoldCode | null = null, nextRetryAt: number | null = null) =>
    sliceStatusOf({ state, hold: code === null ? null : hold(code), nextRetryAt });
  const cases: Array<[SliceStatus, { inFlight: boolean; owner: boolean; done: boolean }]> = [
    [at('released'), { inFlight: false, owner: false, done: true }],
    [at('completed'), { inFlight: false, owner: false, done: true }],
    [at('active', 'needs_decision'), { inFlight: false, owner: true, done: false }],
    [at('active', 'quota'), { inFlight: false, owner: false, done: false }],
    [at('active', 'stopped'), { inFlight: false, owner: false, done: false }],
    [at('active', null, 5), { inFlight: true, owner: false, done: false }],
    [at('active'), { inFlight: true, owner: false, done: false }],
    [at('queued'), { inFlight: false, owner: false, done: false }],
    [at('planned'), { inFlight: false, owner: false, done: false }],
  ];
  expect(new Set(cases.map(([s]) => s.kind)).size).toBe(9);
  for (const [status, want] of cases) {
    expect({ inFlight: isInFlight(status), owner: needsOwner(status), done: isDone(status) }, status.kind).toEqual(want);
  }
});
