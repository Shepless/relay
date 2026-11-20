import { z } from 'zod';

/**
 * Where a roadmap slice is. A slice with no record is planned. "done" means its work is merged, and
 * nothing else; "failed" always comes with one reason.
 */
/** building → checking (Relay runs the tests) → reviewing (the reviewers read the code) → merging → done; any of them → failed. */
export const SLICE_STATES = ['building', 'checking', 'reviewing', 'merging', 'done', 'failed'] as const;
export const sliceStateSchema = z.enum(SLICE_STATES);
export type SliceState = z.infer<typeof sliceStateSchema>;

/** The engine's one record of a slice: the only truth about where it is. */
export const sliceRecordSchema = z.object({
  id: z.string(),
  /** The project folder its roadmap is in. */
  project: z.string(),
  specPath: z.string(),
  state: sliceStateSchema,
  /** Why it failed, in a line. Null in every other state. */
  reason: z.string().nullable(),
  /** The job building it now, or the last one that did. */
  runId: z.string().nullable(),
  mergeCommit: z.string().nullable(),
  mergedInto: z.string().nullable(),
  mergedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SliceRecord = z.infer<typeof sliceRecordSchema>;

/** A slice as a screen shows it: its record, with the one line that says where it is now. */
export const sliceViewSchema = sliceRecordSchema.extend({
  /** What is happening inside its state ("tests passed, being reviewed"), without the state's own word. Empty when there is nothing to add. */
  detail: z.string(),
  /** Which try of how many, once it is being built. */
  tries: z.object({ n: z.number(), of: z.number() }).nullable(),
  /** What Retry would do: merge what is already approved again, or build it again. Null when it has not failed. */
  retry: z.enum(['merge', 'build']).nullable(),
});
export type SliceView = z.infer<typeof sliceViewSchema>;

/**
 * One thing that happened to a slice: it moved ('state', with where it moved to), a clash with work merged
 * before it was settled or could not be ('clash'), or the owner asked for it to be tried again ('retry').
 */
export const sliceEventSchema = z.object({
  seq: z.number(),
  sliceId: z.string(),
  runId: z.string().nullable(),
  at: z.number(),
  kind: z.enum(['state', 'clash', 'retry']),
  /** Where it moved to, for 'state'. */
  state: sliceStateSchema.nullable(),
  /** What there is to add, in a line: why it failed, what it was merged into, which files clashed. */
  text: z.string(),
});
export type SliceEvent = z.infer<typeof sliceEventSchema>;

/** Where one check of a slice stands, as last ruled: by its id, with the files that show it. */
export const sliceCheckSchema = z.object({
  checkId: z.string(),
  n: z.number(),
  status: z.enum(['met', 'not-met', 'unknown']),
  /** Why it is not met, in the engine's own short words ("claimed-not-met", "no-evidence"). Null when met. */
  reason: z.string().nullable(),
  evidence: z.array(z.string()),
  /** The fingerprint of the plan it was ruled against. */
  spec: z.string(),
  ruledBy: z.string(),
  ruledAt: z.number(),
});
export type SliceCheck = z.infer<typeof sliceCheckSchema>;

/** The phases of a slice, and the only words for where it is. A slice with no record is in Plan. */
export const PHASE_WORD: Record<SliceState | 'planned', string> = { planned: 'Plan', building: 'Build', checking: 'Test', reviewing: 'Code Review', merging: 'Merging', done: 'Done', failed: 'Failed' };

/** The one status line of a slice, the same wherever it is shown: "Failed · the tests still fail after 3 tries". */
export function sliceLine(view: Pick<SliceView, 'state' | 'detail' | 'reason'> | null | undefined): string {
  if (!view) {
    return PHASE_WORD.planned;
  }
  const more = view.state === 'failed' ? (view.reason ?? '') : view.detail;
  return more ? `${PHASE_WORD[view.state]} · ${more}` : PHASE_WORD[view.state];
}
