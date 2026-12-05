import { z } from 'zod';

/** What an entry of a slice's Activity says it was: its mark on the timeline. */
export const ACTIVITY_KINDS = ['plan', 'handover', 'built', 'covers', 'passed', 'failed', 'asked', 'sentback', 'withfixes', 'ruled', 'approved', 'yours', 'youapproved', 'youchanges', 'added', 'note', 'step', 'clash', 'working'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** A piece of an Activity line: words, an agent's name, code, a commit, or lines added and removed. */
export const activityPartSchema = z.union([
  z.object({ words: z.string() }),
  z.object({ name: z.string() }),
  z.object({ code: z.string() }),
  z.object({ commit: z.string() }),
  z.object({ added: z.number(), removed: z.number() }),
]);
export type ActivityPart = z.infer<typeof activityPartSchema>;

/**
 * One entry of a slice's Activity (`activityOf` in src/runtime/board/activity.ts, the one rule): when, under which of
 * the slice's steps and which try, what it was, who did it, what it says, and what unfolds from it. An entry with
 * kind 'step' is one of the steps behind the others (a file read, a command run), shown only with "Show every step".
 */
export const activityEntrySchema = z.object({
  at: z.number(),
  /** The step it is under, as the slice's steps are named (Plan, Build, Test, Check, Your Review, Merging, Done); a check's with its size ("Check: Small", "Check: Normal · round 2"). */
  step: z.string(),
  /** The try it belongs to: 1 for the first build. */
  try: z.number(),
  kind: z.enum(ACTIVITY_KINDS),
  /** Who did it: agents (with their chat in the job while it is kept), Relay, or You. */
  actors: z.array(z.object({ name: z.string(), sessionId: z.string().nullable() })),
  /** What it says after the names, in pieces. */
  parts: z.array(activityPartSchema),
  /** The same, as plain words. */
  text: z.string(),
  /** What unfolds from it: a brief or a plan (markdown), what reviewers said, the files with their reasons. */
  detail: z
    .object({
      text: z.string().optional(),
      said: z.array(z.object({ agent: z.string(), text: z.string() })).optional(),
      files: z.array(z.object({ path: z.string(), added: z.number(), removed: z.number(), why: z.string().nullable() })).optional(),
      /** The plan's checks proved by tests, each with the tests its builder named for it (none: no test covers it). */
      covers: z.array(z.object({ n: z.number(), text: z.string(), tests: z.array(z.object({ test: z.string(), reused: z.boolean() })) })).optional(),
      /** Points a check raised, each with the builder's answer and the reviewer's ruling when there are any. */
      findings: z
        .array(
          z.object({
            severity: z.enum(['must', 'small']),
            where: z.string().nullable(),
            text: z.string(),
            state: z.enum(['open', 'fixed', 'disputed', 'dropped']),
            answer: z.object({ state: z.enum(['fixed', 'disputed']), why: z.string().nullable(), by: z.string() }).nullable(),
            ruling: z.object({ state: z.enum(['fixed', 'dropped', 'kept']), why: z.string().nullable() }).nullable(),
          }),
        )
        .optional(),
    })
    .nullable(),
  /** What it points at: a file (a step that read one), a commit, a job. */
  links: z.object({ path: z.string().optional(), commit: z.string().optional(), runId: z.string().optional() }),
  /** Which of the slice's steps it belongs to in its timeline (`stepsOf`), and which go at that step: the try, the round, the merge's round. */
  stage: z.enum(['plan', 'build', 'test', 'check', 'merge']).optional(),
  go: z.number().optional(),
  /** How long what it says took (milliseconds), when that was measured. */
  took: z.number().nullable().optional(),
  /** Under way now: its time counts from `at`. */
  live: z.boolean().optional(),
  /** What comes next in its step, not done yet ("then: added to main"). */
  ahead: z.boolean().optional(),
});
export type ActivityEntry = z.infer<typeof activityEntrySchema>;

/**
 * A slice's timeline (the Steps tab, docs/design/mockups/slice-timeline.html): its Activity grouped by its steps, Plan,
 * Build, Test, Check and Merging, each with one line that says it whole ("44 min · 3 tries"), and inside each the
 * goes at it, each with its own head ("Try 2", when, how long, why). Decided by `stepsOf` in src/runtime/core/sliceLog.ts.
 */
export const sliceStepSchema = z.object({
  step: z.enum(['plan', 'build', 'test', 'check', 'merge']),
  /** As the strip names it: Plan, Build, Test, Check, Merging (Merged once in). */
  name: z.string(),
  /** Times it has gone round, shown as "·2" on the step it is in. */
  count: z.number(),
  /** The step in one line: "44 min · 3 tries", "18 min · 3 runs, 1 failed", "13 min · a clash and one failed test run". */
  sum: z.string(),
  /** When it began. */
  at: z.number().nullable(),
  /** The step it is in now: open, the others folded. */
  now: z.boolean(),
  goes: z.array(z.object({ head: z.string().nullable(), at: z.number().nullable(), took: z.number().nullable(), why: z.string().nullable(), entries: z.array(activityEntrySchema) })),
});
export type SliceStep = z.infer<typeof sliceStepSchema>;
export const sliceStepsSchema = z.array(sliceStepSchema);


/** One change to a file, for its history: which slice and job, which agent, which try, its lines, and why. */
export const fileHistoryRowSchema = z.object({
  specPath: z.string().nullable(),
  runId: z.string(),
  agent: z.string(),
  try: z.number(),
  added: z.number(),
  removed: z.number(),
  why: z.string().nullable(),
  at: z.number(),
});
export type FileHistoryRow = z.infer<typeof fileHistoryRowSchema>;
