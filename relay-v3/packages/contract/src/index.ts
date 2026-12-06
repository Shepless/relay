/** The six pipeline lifecycle states, in order. Stops and waits are a `hold_kind`, never a state. */
export const LIFECYCLE_STATES = ['planned', 'queued', 'active', 'awaiting_gate', 'completed', 'released'] as const;

export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

export function isLifecycleState(value: string): value is LifecycleState {
  return (LIFECYCLE_STATES as readonly string[]).includes(value);
}
