/** The top-level entities that carry a stable ID. One `slice_id` serves both plan and execution. */
type IdKind = 'slice' | 'milestone' | 'run' | 'session' | 'dispatch' | 'trigger' | 'request' | 'worker' | 'job';

/** A canonical ID: a lowercase UUID, branded with its kind so a `RunId` is never passed where a `SliceId` is due. */
export type Id<K extends IdKind> = string & { readonly __idKind: K };

export type SliceId = Id<'slice'>;
export type MilestoneId = Id<'milestone'>;
export type RunId = Id<'run'>;
export type SessionId = Id<'session'>;
export type DispatchId = Id<'dispatch'>;
export type TriggerId = Id<'trigger'>;
export type WorkerId = Id<'worker'>;
export type JobId = Id<'job'>;

export const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True when `value` is in canonical ID form (lowercase UUID); narrows it to the ID of `kind`. */
export function isId<K extends IdKind>(_kind: K, value: string): value is Id<K> {
  return CANONICAL_UUID.test(value);
}
