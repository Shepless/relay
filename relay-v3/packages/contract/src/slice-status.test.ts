import { expect, test } from 'vitest';
import {
  HOLD_CODES, isDone, isHoldCode, isInFlight, isOwnerHoldCode, needsOwner, OWNER_HOLD_CODES, sliceStatusOf, SYSTEM_HOLD_CODES,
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
    ['waiting_owner', { kind: 'waiting_owner', label: 'At gate', code: 'waiting_owner', reason: 'held: waiting_owner', queued: false }],
    ['owner_requested', { kind: 'waiting_owner', label: 'Needs you', code: 'owner_requested', reason: 'held: owner_requested', queued: false }],
    ['needs_decision', { kind: 'waiting_owner', label: 'Needs decision', code: 'needs_decision', reason: 'held: needs_decision', queued: false }],
    ['no_model', { kind: 'waiting_owner', label: 'No model', code: 'no_model', reason: 'held: no_model', queued: false }],
    ['no_reviewer', { kind: 'waiting_owner', label: 'No reviewer', code: 'no_reviewer', reason: 'held: no_reviewer', queued: false }],
    ['escalation_exhausted', { kind: 'waiting_owner', label: 'Needs you', code: 'escalation_exhausted', reason: 'held: escalation_exhausted', queued: false }],
    ['check_did_not_run', { kind: 'waiting_owner', label: 'Check not run', code: 'check_did_not_run', reason: 'held: check_did_not_run', queued: false }],
    ['merge_failed', { kind: 'waiting_owner', label: 'Merge failed', code: 'merge_failed', reason: 'held: merge_failed', queued: false }],
    ['quota', { kind: 'held', label: 'Waiting for quota', code: 'quota', reason: 'held: quota', queued: false }],
    ['baseline_failing', { kind: 'held', label: 'Main failing', code: 'baseline_failing', reason: 'held: baseline_failing', queued: false }],
    ['stopped', { kind: 'stopped', label: 'Stopped', code: 'stopped', reason: 'held: stopped', queued: false }],
  ];
  expect(held.map(([code]) => code).sort()).toEqual([...HOLD_CODES].sort());
  for (const [code, status] of held) expect(sliceStatusOf({ state: 'active', hold: hold(code), nextRetryAt: 5 }), code).toEqual(status);
  // A preflight hold on a queued slice carries queued: true and its hold reason.
  expect(sliceStatusOf({ state: 'queued', hold: { code: 'no_model', reason: 'Configure a coder model', since: 1 } })).toEqual({
    kind: 'waiting_owner', label: 'No model', code: 'no_model', reason: 'Configure a coder model', queued: true,
  });
  expect(sliceStatusOf({ state: 'queued', hold: { code: 'quota', reason: 'Rate limit reached', since: 1 } })).toEqual({
    kind: 'held', label: 'Waiting for quota', code: 'quota', reason: 'Rate limit reached', queued: true,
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

test('helpers classify every status kind, and an unheld awaiting_gate reads as the gate hold', () => {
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
  const gate = at('awaiting_gate');
  expect(gate).toEqual({ kind: 'waiting_owner', label: 'At gate', code: 'waiting_owner', reason: '', queued: false });
  expect(needsOwner(gate)).toBe(true);
  expect(at('awaiting_gate', 'baseline_failing')).toMatchObject({ kind: 'held', reason: 'held: baseline_failing', queued: false });
});
