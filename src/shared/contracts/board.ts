import { z } from 'zod';
import type { SessionState } from './journal';

/** The board (brief, section 11.4): one card per session, in four columns, grouped by run. */
export const BOARD_COLUMNS = ['needs_you', 'working', 'done', 'idle'] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

/**
 * Where a session's card goes. "Needs you" is a state of its own: a question is open, or the
 * session failed or was interrupted and only the user can decide what happens next.
 */
export function columnOf(state: SessionState, openQuestions: number): BoardColumn {
  if (openQuestions > 0 || state === 'needs_user' || state === 'failed' || state === 'interrupted') {
    return 'needs_you';
  }
  if (state === 'starting' || state === 'working') {
    return 'working';
  }
  return state === 'stopped' ? 'done' : 'idle';
}

export const boardCardSchema = z.object({
  sessionId: z.string(),
  agent: z.string(),
  state: z.string(),
  column: z.enum(BOARD_COLUMNS),
  /** The session that started this one, when it is a worker. */
  parentSessionId: z.string().nullable(),
  /** The run this session coordinates or works in. */
  runId: z.string().nullable(),
  /** For a worker: its task. */
  task: z.string().nullable(),
  /** Why it needs the user, when it does. */
  needs: z.string().nullable(),
  /** The session's last Requested → Done summary. */
  lastResult: z.string().nullable(),
  queued: z.number(),
  updatedAt: z.number(),
});
export type BoardCard = z.infer<typeof boardCardSchema>;

export const boardRunSchema = z.object({
  runId: z.string(),
  objective: z.string(),
  state: z.string(),
  coordinatorSessionId: z.string(),
  worktreeId: z.string().nullable(),
  /** Budget counters (brief, section 9.4): what the run has used so far. */
  tasks: z.number(),
  tasksDone: z.number(),
  tasksFailed: z.number(),
  dispatches: z.number(),
  workersRunning: z.number(),
  turns: z.number(),
  openGates: z.number(),
});
export type BoardRun = z.infer<typeof boardRunSchema>;

export const boardSchema = z.object({ cards: z.array(boardCardSchema), runs: z.array(boardRunSchema) });
export type Board = z.infer<typeof boardSchema>;

/**
 * What a run cost (design, section 5.6). Read from the store, so "faster" and "cheaper" can be
 * shown rather than claimed. Characters are counts of text Relay itself sent, never the text.
 */
export const measuresSchema = z.object({
  /** From the run's start to its end, or to now. */
  wallMs: z.number(),
  /** Time agents spent replying, summed (it can exceed the wall time when they work in parallel). */
  replyMs: z.number(),
  checkMs: z.number(),
  tries: z.number(),
  attempts: z.number(),
  agents: z.array(z.object({ agent: z.string(), replies: z.number(), replyMs: z.number(), sentChars: z.number() })),
  sent: z.object({
    /** Everything Relay sent to start replies. */
    total: z.number(),
    /** Of that: the once-per-chat preamble (rules, instructions, the knowledge index). */
    preamble: z.number(),
    /** Messages between agents. */
    mail: z.number(),
    /** Knowledge text agents fetched. */
    knowledge: z.number(),
    /** Knowledge text that was asked for again and not sent again. */
    knowledgeSaved: z.number(),
  }),
});
export type Measures = z.infer<typeof measuresSchema>;
