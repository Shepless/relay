import type { LifecycleState } from './lifecycle';

/** Holds only the owner can lift: a screen shows them as "needs you". */
export const OWNER_HOLD_CODES = [
  'waiting_owner',
  'owner_requested',
  'needs_decision',
  'no_model',
  'no_reviewer',
  'escalation_exhausted',
  'check_did_not_run',
  'merge_failed',
] as const;

/** Holds the system lifts by itself once the outside condition clears. */
export const SYSTEM_HOLD_CODES = ['quota', 'baseline_failing'] as const;

/** Every reason a slice can be held: owner holds, system holds, and an explicit stop. */
export const HOLD_CODES = [...OWNER_HOLD_CODES, ...SYSTEM_HOLD_CODES, 'stopped'] as const;

export type HoldCode = (typeof HOLD_CODES)[number];
type OwnerHoldCode = (typeof OWNER_HOLD_CODES)[number];
type SystemHoldCode = (typeof SYSTEM_HOLD_CODES)[number];

export function isHoldCode(value: string): value is HoldCode {
  return (HOLD_CODES as readonly string[]).includes(value);
}

export function isOwnerHoldCode(value: string): value is OwnerHoldCode {
  return (OWNER_HOLD_CODES as readonly string[]).includes(value);
}

function isSystemHoldCode(value: string): value is SystemHoldCode {
  return (SYSTEM_HOLD_CODES as readonly string[]).includes(value);
}

/** Why a slice is waiting right now; orthogonal to its lifecycle state. */
export interface SliceHold {
  readonly code: HoldCode;
  /** Plain words on why, for the owner. */
  readonly reason: string;
  /** When the hold began, epoch ms. */
  readonly since: number;
}

/** What `sliceStatusOf` reads from a slice: its state, its active hold, and when a scheduled retry is due. */
interface SliceStatusInput {
  readonly state: LifecycleState;
  readonly hold: SliceHold | null;
  readonly nextRetryAt?: number | null;
}

/** Facts a caller knows beyond the slice row, such as its place in the build queue. */
interface SliceStatusOptions {
  readonly queuePosition?: number;
}

/** A slice as every screen shows it: one kind, one fixed label, and the hold or queue place behind it. */
export type SliceStatus =
  | { readonly kind: 'released' | 'merged' | 'building' | 'retrying' | 'planned'; readonly label: string }
  | { readonly kind: 'queued'; readonly label: string; readonly queuePosition: number | null }
  | { readonly kind: 'waiting_owner'; readonly label: string; readonly code: OwnerHoldCode; readonly reason: string; readonly queued: boolean }
  | { readonly kind: 'held'; readonly label: string; readonly code: SystemHoldCode; readonly reason: string; readonly queued: boolean }
  | { readonly kind: 'stopped'; readonly label: string; readonly code: 'stopped'; readonly reason: string; readonly queued: boolean };

const HOLD_LABELS: Readonly<Record<HoldCode, string>> = {
  waiting_owner: 'At gate',
  owner_requested: 'Needs you',
  needs_decision: 'Needs decision',
  no_model: 'No model',
  no_reviewer: 'No reviewer',
  escalation_exhausted: 'Needs you',
  check_did_not_run: 'Check not run',
  merge_failed: 'Merge failed',
  quota: 'Waiting for quota',
  baseline_failing: 'Main failing',
  stopped: 'Stopped',
};

function heldStatus(code: HoldCode, reason: string, queued: boolean): SliceStatus {
  const label = HOLD_LABELS[code];
  if (code === 'stopped') return { kind: 'stopped', label, code, reason, queued };
  if (isSystemHoldCode(code)) return { kind: 'held', label, code, reason, queued };
  return { kind: 'waiting_owner', label, code, reason, queued };
}

/**
 * The one display status of a slice, by strict precedence:
 * terminal > active hold > retry due > building > queued > planned.
 */
export function sliceStatusOf(slice: SliceStatusInput, options: SliceStatusOptions = {}): SliceStatus {
  if (slice.state === 'released') return { kind: 'released', label: 'Released' };
  if (slice.state === 'completed') return { kind: 'merged', label: 'Merged' };
  if (slice.hold !== null) return heldStatus(slice.hold.code, slice.hold.reason, slice.state === 'queued');
  // Transitional: an unheld `awaiting_gate` slice reads as the gate hold until migration folds the state away.
  if (slice.state === 'awaiting_gate') return heldStatus('waiting_owner', '', false);
  if (slice.state === 'active') {
    return slice.nextRetryAt != null ? { kind: 'retrying', label: 'Retrying' } : { kind: 'building', label: 'Running' };
  }
  if (slice.state === 'queued' || options.queuePosition !== undefined) {
    return { kind: 'queued', label: 'Queued', queuePosition: options.queuePosition ?? null };
  }
  return { kind: 'planned', label: 'Planned' };
}

/** True while the pipeline is working the slice: building or between retries. */
export function isInFlight(status: SliceStatus): boolean {
  return status.kind === 'building' || status.kind === 'retrying';
}

/** True when only the owner can move the slice on. */
export function needsOwner(status: SliceStatus): boolean {
  return status.kind === 'waiting_owner';
}

/** True once the slice is merged or released. */
export function isDone(status: SliceStatus): boolean {
  return status.kind === 'merged' || status.kind === 'released';
}
