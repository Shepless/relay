import { z } from 'zod';

/** The journal: sessions, their turns, and the items the chat is drawn from (brief, section 7.1). */

export const SESSION_STATES = ['starting', 'idle', 'working', 'needs_user', 'stopped', 'failed', 'interrupted'] as const;
export const sessionStateSchema = z.enum(SESSION_STATES);
export type SessionState = z.infer<typeof sessionStateSchema>;

export const TURN_SOURCES = ['user', 'mail', 'dispatch', 'system'] as const;
export const turnSourceSchema = z.enum(TURN_SOURCES);
export type TurnSource = z.infer<typeof turnSourceSchema>;

export const TURN_STATES = ['queued', 'running', 'ended', 'stopped', 'failed', 'interrupted'] as const;
export const turnStateSchema = z.enum(TURN_STATES);
export type TurnState = z.infer<typeof turnStateSchema>;

export const ITEM_KINDS = [
  'user_message',
  'assistant_message',
  'reasoning',
  'tool_call',
  'question',
  'notice',
  'summary',
  'attachment',
  /** The files a turn changed, with line counts, written when the turn ends. */
  'edits',
] as const;
export const itemKindSchema = z.enum(ITEM_KINDS);
export type ItemKind = z.infer<typeof itemKindSchema>;

export const sessionSchema = z.object({
  id: z.string(),
  agentName: z.string(),
  runnerKind: z.string(),
  /** The runner's own id for this session, kept for resume. */
  runnerSessionId: z.string().nullable(),
  worktreeId: z.string().nullable(),
  /** Set for a nested agent. */
  parentSessionId: z.string().nullable(),
  /** Set when the session is a worker. */
  dispatchId: z.string().nullable(),
  state: sessionStateSchema,
  /** The folder the session's runner works in. */
  cwd: z.string().nullable(),
  /** What the runner reported about itself: capabilities and the options it offers. Kept as sent. */
  runner: z.record(z.string(), z.unknown()).nullable(),
  /** A snapshot of the folder that pending changes are measured against; null outside git. */
  baseTree: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** When the user marked this chat as done; null while it is open. A message to it opens it again. */
  doneAt: z.number().nullable(),
  /** What it was first asked, its first characters (`first_line`), and when: kept once, read by the lists of chats. */
  firstLine: z.string().nullable().optional(),
  firstAt: z.number().nullable().optional(),
  /**
   * Whether it holds anything the owner can see (`JournalStore.lastShown`), said by the list of chats. A chat with
   * nothing to show (one Relay opened for a job and has not written to yet) is in no list.
   */
  shows: z.boolean().optional(),
  /** The project's own chat with the agent in charge (`ProjectChats`): shown on the Project page, never in a list of chats. */
  project: z.boolean().optional(),
});
export type Session = z.infer<typeof sessionSchema>;

export const turnSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  ordinal: z.number(),
  source: turnSourceSchema,
  state: turnStateSchema,
  stopReason: z.string().nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  /** Snapshots of the folder when the turn started and ended; null outside git. */
  treeBefore: z.string().nullable(),
  treeAfter: z.string().nullable(),
  /**
   * What the reply cost in tokens, as its AI tool reported it once it settled: the input, the part of it read from the
   * tool's cache, and the output. Null where the tool reported nothing.
   */
  inputTokens: z.number().nullable().optional(),
  cacheReadTokens: z.number().nullable().optional(),
  /** What the reply wrote to the tool's cache; null where the tool gave no such figure or the reply was recorded before it was kept. */
  cacheWriteTokens: z.number().nullable().optional(),
  outputTokens: z.number().nullable().optional(),
});
export type Turn = z.infer<typeof turnSchema>;

/** One reply's token spend (`Turn.inputTokens` and the rest), as recorded when it settled. */
export interface TurnTokens {
  input: number;
  cacheRead: number;
  /** Absent where the tool sent no cache-write figure (never 0 for "not recorded"). */
  cacheWrite?: number;
  output: number;
}

export const itemSchema = z.object({
  sessionId: z.string(),
  /** The runner's stable key where it gives one, otherwise generated. One row per key. */
  itemId: z.string(),
  turnId: z.string().nullable(),
  /** Position in the session's transcript; fixed when the item first appears. */
  ordinal: z.number(),
  /** Starts at 1 and goes up by one with every update of the same item. */
  revision: z.number(),
  kind: itemKindSchema,
  payload: z.record(z.string(), z.unknown()),
  hidden: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Item = z.infer<typeof itemSchema>;
