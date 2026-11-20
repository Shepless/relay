import { z } from 'zod';

/**
 * Where a roadmap slice is. A slice with no record is planned. "done" means its work is merged, and
 * nothing else; "failed" always comes with one reason.
 */
export const SLICE_STATES = ['building', 'checking', 'merging', 'done', 'failed'] as const;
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

const WORD: Record<SliceState | 'planned', string> = { planned: 'Planned', building: 'Building', checking: 'Checking', merging: 'Merging', done: 'Done', failed: 'Failed' };

/** The one status line of a slice, the same wherever it is shown: "Failed · the tests still fail after 3 tries". */
export function sliceLine(view: Pick<SliceView, 'state' | 'detail' | 'reason'> | null | undefined): string {
  if (!view) {
    return WORD.planned;
  }
  const more = view.state === 'failed' ? (view.reason ?? '') : view.detail;
  return more ? `${WORD[view.state]} · ${more}` : WORD[view.state];
}
