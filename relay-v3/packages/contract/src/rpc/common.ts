import { isId, type MilestoneId, type RunId, type SessionId, type SliceId } from '../ids';
import { HOLD_KINDS, LIFECYCLE_STATES } from '../lifecycle';
import { branded, discriminated, literal, nullable, number, object, oneOf, optional, string, type Schema } from '../schema';

/** One RPC procedure: what it takes and what it gives back, both checked at runtime. */
export interface Procedure<I, O> {
  readonly input: Schema<I>;
  readonly output: Schema<O>;
}

export const procedure = <I, O>(input: Schema<I>, output: Schema<O>): Procedure<I, O> => ({ input, output });

export const sliceId = branded('slice id', (value: string): value is SliceId => isId('slice', value));
export const milestoneId = branded('milestone id', (value: string): value is MilestoneId => isId('milestone', value));
export const runId = branded('run id', (value: string): value is RunId => isId('run', value));
export const sessionId = branded('session id', (value: string): value is SessionId => isId('session', value));

/** A name, path or other text that may not be empty. */
export const name = string(1);
/** Epoch milliseconds. */
export const timestamp = number({ integer: true, min: 0 });
export const count = number({ integer: true, min: 0 });
/** How many rows a read may answer with at most. */
export const limit = number({ integer: true, min: 1 });

/**
 * The window of a read that grows with history: rows older than `before` (a row id or time, as the procedure says), at
 * most `limit` of them. Its answer says whether there are `more`.
 */
export const page = { before: optional(count), limit: optional(limit) };

/** A shared object schema seen only as the value it checks, so modules that reuse it need not name its shape. */
const shared = <T>(schema: Schema<T>): Schema<T> => schema;

/** No arguments. */
export const none = shared(object({}));
/** An action that succeeded and has nothing to report beyond that. */
export const done = shared(object({ ok: literal(true) }));

/** The AI tools a chat or subscription runs on. */
export const runner = oneOf(['claude', 'agy', 'codex']);

/** How a passing, failing or not-yet-run check stands. */
export const standing = oneOf(['passing', 'failing', 'unknown']);

export const lifecycleState = oneOf(LIFECYCLE_STATES);
export const holdKind = nullable(oneOf(HOLD_KINDS));

/** An action aimed at one slice, or at one milestone: a procedure with further targets adds them beside these two. */
export const toSlice = object({ target: literal('slice'), sliceId });
export const toMilestone = object({ target: literal('milestone'), milestoneId });

/** Which slice or milestone an action is aimed at. */
export const sliceOrMilestone = discriminated('target', toSlice, toMilestone);

/** One changed file in a diff. */
export const fileChange = shared(object({
  path: name,
  status: oneOf(['added', 'modified', 'deleted', 'renamed']),
  additions: count,
  deletions: count,
}));
