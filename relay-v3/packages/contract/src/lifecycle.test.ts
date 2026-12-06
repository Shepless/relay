import { expect, test } from 'vitest';
import {
  assertTransition, canTransition, HOLD_KINDS, isHoldKind, isId, isLifecycleState, LIFECYCLE_STATES,
  type DispatchId, type LifecycleState, type MilestoneId, type RunId, type SessionId, type SliceId,
} from './index';

test('only the six lifecycle states are states; v2 names such as "merged" are not', () => {
  expect(['planned', 'queued', 'active', 'awaiting_gate', 'completed', 'released'].every(isLifecycleState)).toBe(true);
  expect(['merged', 'done', 'Planned', ''].some(isLifecycleState)).toBe(false);
});

test('exactly the listed moves pass the allowlist; every other pair is refused', () => {
  const allowed = new Set([
    'planned>queued', 'queued>active', 'queued>planned', 'active>awaiting_gate', 'active>completed', 'active>planned',
    'awaiting_gate>completed', 'awaiting_gate>active', 'awaiting_gate>planned', 'completed>released',
  ]);
  for (const from of LIFECYCLE_STATES) {
    for (const to of LIFECYCLE_STATES) {
      const legal = allowed.has(`${from}>${to}`);
      expect(canTransition(from, to), `${from} -> ${to}`).toBe(legal);
      if (legal) expect(() => assertTransition(from, to)).not.toThrow();
      else expect(() => assertTransition(from, to)).toThrow(`${from} -> ${to}`);
    }
  }
});

test('completed work never reopens: completed -> active is refused', () => {
  const from: LifecycleState = 'completed';
  expect(() => assertTransition(from, 'active')).toThrow('completed -> active is not allowed');
});

test('the five hold kinds are holds, and no lifecycle state is one', () => {
  expect(HOLD_KINDS).toEqual(['owner', 'stopped', 'usage', 'baseline', 'retrying']);
  expect(['merged', 'paused', ''].some(isHoldKind)).toBe(false);
  expect(LIFECYCLE_STATES.some(isHoldKind)).toBe(false);
  expect(HOLD_KINDS.some(isLifecycleState)).toBe(false);
});

test('canonical IDs are lowercase UUIDs; v2 hex plan ids and other forms are refused', () => {
  expect(isId('slice', '3ee14b36-3683-4423-9eec-5da906c85dea')).toBe(true);
  expect(['3EE14B36-3683-4423-9EEC-5DA906C85DEA', 'a5b84980d27e', 'M29', ''].some((v) => isId('slice', v))).toBe(false);
});

test('ID kinds do not mix: one kind of ID is refused where another is due (checked by tsc)', () => {
  const raw = '3ee14b36-3683-4423-9eec-5da906c85dea';
  if (!isId('run', raw)) throw new Error('expected a canonical id');
  const run: RunId = raw;
  // @ts-expect-error a RunId is not a SliceId
  const slice: SliceId = run;
  // @ts-expect-error a plain string is not a MilestoneId
  const milestone: MilestoneId = 'M29';
  // @ts-expect-error a SessionId is not a DispatchId
  const dispatch: DispatchId = run as SessionId;
  expect([slice, milestone, dispatch]).toHaveLength(3);
});
