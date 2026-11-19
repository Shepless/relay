import { z } from 'zod';
import { usageRowSchema } from './usage';

/**
 * The Dashboard and the chat's agent cards (design, section 10): who is doing what, for whom, and
 * why, drawn the same way everywhere. Built from the store in one read; states are plain words.
 */

export const WORK_STATES = ['starting', 'working', 'waiting', 'done', 'idle', 'failed', 'stopped', 'cut_off', 'unknown'] as const;
export type WorkState = (typeof WORK_STATES)[number];

export interface WorkNode {
  sessionId: string;
  agent: string;
  /** What this agent is on: its task's title, or the first line of what it was asked. */
  headline: string | null;
  state: WorkState;
  /** One line on what it is doing now: "Thinking", "Editing src/a.ts", "Waiting for you: ...". */
  activity: string;
  /** When its current reply began, for a running timer. */
  since: number | null;
  /** Short tags that say why: what it runs on, which attempt, that it may only look. */
  reasons: string[];
  /** Its last result: the Requested → Done summary, or what it reported. */
  result: string | null;
  /** Set for a helper: the attempt it is on. */
  dispatchId: string | null;
  /** The agents helping this one, nested as they were started. */
  children: WorkNode[];
}

export const workNodeSchema: z.ZodType<WorkNode> = z.lazy(() =>
  z.object({
    sessionId: z.string(),
    agent: z.string(),
    headline: z.string().nullable(),
    state: z.enum(WORK_STATES),
    activity: z.string(),
    since: z.number().nullable(),
    reasons: z.array(z.string()),
    result: z.string().nullable(),
    dispatchId: z.string().nullable(),
    children: z.array(workNodeSchema),
  }),
);

/** One "build, check and review", told try by try. */
export const loopStorySchema = z.object({
  loopId: z.string(),
  runId: z.string(),
  title: z.string(),
  state: z.enum(['running', 'approved', 'changes_needed', 'failed', 'stopped', 'interrupted']),
  tries: z.number(),
  maxTries: z.number(),
  /** One line per try: who built, what the tests said, what each reviewer said. */
  lines: z.array(z.object({ attempt: z.number(), text: z.string() })),
  /** The attempts that belong to it, so their cards are drawn inside it and not twice. */
  dispatchIds: z.array(z.string()),
  endedReason: z.string().nullable(),
  reportPath: z.string().nullable(),
});
export type LoopStory = z.infer<typeof loopStorySchema>;

/** One piece of work on the Dashboard: a chat the user started, with everyone helping under it. */
export const workSchema = z.object({
  sessionId: z.string(),
  /** The job's objective when the chat runs one, else the first line of what was asked. */
  title: z.string(),
  /** The latest job this chat is in charge of, if any. */
  runId: z.string().nullable(),
  active: z.boolean(),
  root: workNodeSchema,
  loops: z.array(loopStorySchema),
  updatedAt: z.number(),
});
export type Work = z.infer<typeof workSchema>;

/** Something only the user can deal with, with the one action that deals with it. */
export const needsYouSchema = z.object({
  kind: z.enum(['answer', 'decision', 'cut_off', 'failed']),
  text: z.string(),
  agent: z.string(),
  sessionId: z.string(),
  runId: z.string().nullable(),
  /** For an answer: the question to answer. For a decision: the gate and its choices. */
  questionId: z.string().nullable(),
  gateId: z.string().nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string() })),
});
export type NeedsYou = z.infer<typeof needsYouSchema>;

export const dashboardSchema = z.object({
  needsYou: z.array(needsYouSchema),
  now: z.array(workSchema),
  recent: z.array(workSchema),
  usage: z.array(usageRowSchema),
});
export type Dashboard = z.infer<typeof dashboardSchema>;
