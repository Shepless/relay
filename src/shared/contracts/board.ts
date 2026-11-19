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
