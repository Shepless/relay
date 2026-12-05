import { z } from 'zod';
import { FINDING_KINDS } from '../findingKinds';

/** The numbers of the Efficiency page and the Lead's tool: one shape, so they cannot disagree. */
/** `written` is 0 where no reply recorded a cache write (older replies, Antigravity): not a measured zero. */
const tokensSchema = z.object({ input: z.number(), cached: z.number(), written: z.number(), output: z.number() });
const stepMinutesSchema = z.object({ build: z.number(), test: z.number(), review: z.number(), merge: z.number() });

export const TRY_OUTCOMES = ['merged', 'sent_back', 'failed_tests', 'again'] as const;
export const tryOutcomeSchema = z.enum(TRY_OUTCOMES);
export type TryOutcome = z.infer<typeof tryOutcomeSchema>;

/** One row of the milestone list, ordered by finish time. */
export const milestoneRowSchema = z.object({
  projectId: z.string(),
  milestoneId: z.string(),
  name: z.string(),
  finishedAt: z.number(),
  slicesMerged: z.number(),
  firstTryMerged: z.number(),
  minutesTotal: z.number(),
  tokens: tokensSchema,
});
export type MilestoneRow = z.infer<typeof milestoneRowSchema>;

/** A milestone's report: its slices and where its time went. */
export const milestoneReportSchema = z.object({
  projectId: z.string(),
  milestoneId: z.string(),
  tokens: tokensSchema,
  stepMinutes: stepMinutesSchema,
  slices: z.array(z.object({ sliceId: z.string(), title: z.string(), tokensTotal: z.number(), minutes: z.number(), retries: z.number() })),
});
export type MilestoneReport = z.infer<typeof milestoneReportSchema>;

/** A slice's usage: tokens, minutes by step, its tries and the findings that sent it back. */
export const sliceUsageSchema = z.object({
  sliceId: z.string(),
  tokens: tokensSchema,
  stepMinutes: stepMinutesSchema,
  minutes: z.number(),
  heldMinutes: z.number(),
  retries: z.number(),
  tries: z.array(z.object({ n: z.number(), tokens: z.number(), minutes: z.number(), outcome: tryOutcomeSchema.nullable() })),
  findings: z.array(z.object({ try: z.number(), kind: z.enum(FINDING_KINDS).nullable(), text: z.string() })),
});
export type SliceUsage = z.infer<typeof sliceUsageSchema>;
