/** The five pipeline lifecycle states, in order. Stops and waits are a `SliceHold`, never a state. */
export const LIFECYCLE_STATES = ['planned', 'queued', 'active', 'completed', 'released'] as const;

export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

export function isLifecycleState(value: string): value is LifecycleState {
  return (LIFECYCLE_STATES as readonly string[]).includes(value);
}

/**
 * The one transition allowlist: every lifecycle move not listed here is refused.
 * `completed` never goes back to `active`; further work on it is a new slice. `released` is final.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<LifecycleState, readonly LifecycleState[]>> = {
  planned: ['queued'],
  queued: ['active', 'planned'],
  active: ['completed', 'planned'],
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
