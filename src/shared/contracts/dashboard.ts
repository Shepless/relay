import { z } from 'zod';
import { questionUploadSchema } from './items';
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
  /** When this piece of work began and, once over, when it ended: for how long it took. */
  startedAt: number | null;
  endedAt: number | null;
  /** For a review: what the reviewer said. */
  verdict: 'approved' | 'changes_needed' | null;
  /** How this go at its task stands, as the job's graph says it too (the engine's one reading: board/says.ts). Only on work that was handed out. */
  word?: string;
  tone?: 'working' | 'waiting' | 'done' | 'failed' | 'idle';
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
    startedAt: z.number().nullable(),
    endedAt: z.number().nullable(),
    verdict: z.enum(['approved', 'changes_needed']).nullable(),
    word: z.string().optional(),
    tone: z.enum(['working', 'waiting', 'done', 'failed', 'idle']).optional(),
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
  startedAt: z.number(),
  endedAt: z.number().nullable(),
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
  /**
   * Where the chat stands. working: an agent in it is working. your_turn: nothing is running and it
   * has not been marked done. done: the user marked it done, or it has sat untouched for long enough.
   */
  stage: z.enum(['working', 'your_turn', 'done']),
  /** Why it is the user's turn, in one plain line. Empty while working. */
  why: z.string(),
  /** True when it asks something of the user or has a problem: what the badge counts. */
  asks: z.boolean(),
  /** The agents in it (by their chat) that ask something of the user right now: the same ones as in `needsYou`. */
  asking: z.array(z.string()).optional(),
  /** It runs a slice's build (one of its jobs is for a slice's plan): the slice is what is shown of it, on Home and the Roadmap. */
  slice: z.boolean().optional(),
  /** When the first thing was asked in this chat, and when the work came to rest (null while it is under way). */
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  /** Latest ended non-queued root turn ID in this chat, or null when none has ended cleanly. */
  lastCompletedTurnId: z.string().nullable().optional(),
});
export type Work = z.infer<typeof workSchema>;

/** Something only the user can deal with, with the one action that deals with it. */
export const needsYouSchema = z.object({
  kind: z.enum(['answer', 'decision', 'cut_off', 'failed']),
  text: z.string(),
  agent: z.string(),
  sessionId: z.string(),
  /** The chat the user started that this belongs to. */
  chatId: z.string(),
  runId: z.string().nullable(),
  /** For an answer: the question to answer. For a decision: the gate and its choices. */
  questionId: z.string().nullable(),
  gateId: z.string().nullable(),
  /** The answers offered, each with a line on what choosing it means when the agent gave one. */
  options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional() })),
  /** For an answer: the question as it was asked, whole (`text` is its first line, cut short). */
  question: z.string().optional(),
  /**
   * The agent's own question (its `ask_user`), not a card that guards something: it can be answered in the owner's
   * own words, and several of one agent's open at once are answered together, as one deck.
   */
  own: z.boolean().optional(),
  /** Optional file-upload hint requested by the agent's `ask_user` call. */
  upload: questionUploadSchema.optional(),
  /** When it was asked. */
  at: z.number().optional(),
  /**
   * The slice its chat builds (by its plan's path), when the chat builds one: what it asks is that slice's, and is
   * filed under it (`asksOfSlices`). Left out for a chat that builds none: what it asks is filed under "Chat".
   */
  specPath: z.string().optional(),
});
export type NeedsYou = z.infer<typeof needsYouSchema>;

/**
 * A usage limit that has stopped work: an AI tool is out of allowance, and the agents named were cut off part-way
 * with nothing else to run on (`stoppedByLimit` in src/runtime/usage/stopped.ts).
 */
export const limitStopSchema = z.object({
  runnerKind: z.string(),
  /** The AI tool as the owner knows it ("Claude Code"). */
  tool: z.string(),
  /** Who was stopped, each agent once, and their chats. */
  agents: z.array(z.string()),
  sessions: z.array(z.string()),
  /** When the limit that is reached starts again, when the AI tool says; null when it does not. */
  resetsAt: z.number().nullable(),
});
export type LimitStop = z.infer<typeof limitStopSchema>;

export const dashboardSchema = z.object({
  needsYou: z.array(needsYouSchema),
  /** Open chats waiting on the user, those that ask something first. */
  yourTurn: z.array(workSchema),
  /** Open chats with an agent at work. */
  now: z.array(workSchema),
  /** Chats that are done, newest first. */
  recent: z.array(workSchema),
  usage: z.array(usageRowSchema),
  /** Usage limits that have stopped work, one for each AI tool that is out: each is one thing in "Needs you" (`needsOf`). */
  limits: z.array(limitStopSchema).optional(),
  /**
   * The project's own chat with the agent in charge (one per project in this store): what is asked or worked on in
   * it is read in the conversation on the Project page, so it is no card and no row (`src/shared/needs.ts`).
   */
  projectChats: z.array(z.string()).optional(),
});
export type Dashboard = z.infer<typeof dashboardSchema>;
