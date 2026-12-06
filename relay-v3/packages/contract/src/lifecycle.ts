/** The six pipeline lifecycle states, in order. Stops and waits are a `hold_kind`, never a state. */
export const LIFECYCLE_STATES = ['planned', 'queued', 'active', 'awaiting_gate', 'completed', 'released'] as const;

export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

export function isLifecycleState(value: string): value is LifecycleState {
  return (LIFECYCLE_STATES as readonly string[]).includes(value);
}

/** Why a slice is waiting, orthogonal to its state: a held slice keeps its state and `current_step`. */
export const HOLD_KINDS = ['owner', 'stopped', 'usage', 'baseline', 'retrying'] as const;

export type HoldKind = (typeof HOLD_KINDS)[number];

export function isHoldKind(value: string): value is HoldKind {
  return (HOLD_KINDS as readonly string[]).includes(value);
}

/**
 * The one transition allowlist: every lifecycle move not listed here is refused.
 * `completed` never goes back to `active`; further work on it is a new slice. `released` is final.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<LifecycleState, readonly LifecycleState[]>> = {
  planned: ['queued'],
  queued: ['active', 'planned'],
  active: ['awaiting_gate', 'completed', 'planned'],
  awaiting_gate: ['completed', 'active', 'planned'],
  completed: ['released'],
  released: [],
};

export function canTransition(from: LifecycleState, to: LifecycleState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Throws when `from -> to` is not in the allowlist. */
export function assertTransition(from: LifecycleState, to: LifecycleState): void {
  if (!canTransition(from, to)) throw new Error(`Lifecycle transition ${from} -> ${to} is not allowed`);
}
