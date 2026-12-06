import { z } from 'zod';
import { chatRequests } from './requests/chat';
import { sliceRequests } from './requests/slices';
import { projectRequests } from './requests/project';
export { releaseRecipeSchema, proposalSchema, agentInfoSchema } from './requests/shared';
export type { Proposal, AgentInfo } from './requests/shared';

/**
 * The runtime's one typed API (brief, section 6): requests, and a stream of change events. The host
 * and the MCP server are both clients of it. Every screen renders a request's result and asks again,
 * or patches, when a change event names what it shows.
 */

export const STORE_TABLES = [
  'proposals',
  'sessions',
  'turns',
  'items',
  'runs',
  'tasks',
  'dispatches',
  'messages',
  'gates',
  'checks',
  'reviews',
  'processes',
  'knowledge_deliveries',
  'worktrees',
  'standing_answers',
  'loops',
  'usage_limits',
  'git_actions',
  'slices',
  'milestones',
  'product_runs',
  'project_state',
  'file_changes',
  'review_findings',
  'baselines', 'investigations', 'decisions',
  // (a project's plan in Relay's store, `plan_*`: the id is the project)
  'plan',
] as const;
export type StoreTable = (typeof STORE_TABLES)[number];

/** One committed change. It carries ids only (and what kind of item), never content; a client re-queries what it needs. */
/**
 * The words a reply or a thought grew by, the moment its AI tool sent them: the one live line from a runner to an
 * open chat. Only ever text added at the end (`offset`: how long the text was before it), and only for the item
 * being written now. The store has the same text a moment later (written together, `STREAM_WRITE_MS`); a window that
 * missed a delta waits for the store, never guesses.
 */
export const streamDeltaSchema = z.object({
  sessionId: z.string().min(1),
  itemId: z.string().min(1),
  kind: z.enum(['assistant_message', 'reasoning']),
  offset: z.number().int().min(0),
  text: z.string(),
});
export type StreamDelta = z.infer<typeof streamDeltaSchema>;

export const changeEventSchema = z.object({
  table: z.enum(STORE_TABLES),
  op: z.enum(['insert', 'update']),
  id: z.string(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  /** For an item: its kind, so that what does not show a reply's text is not made again at every word of it. */
  kind: z.string().optional(),
  /** For a question: written already answered by Relay itself (a permission it allowed or refused), which no plan or dashboard shows. */
  settled: z.literal('auto').optional(),
});
export type ChangeEvent = z.infer<typeof changeEventSchema>;




export const runtimeRequests = {
  ...chatRequests,
  ...sliceRequests,
  ...projectRequests,
} as const;

export type RuntimeRequestName = keyof typeof runtimeRequests;
export type RuntimeParams<K extends RuntimeRequestName> = z.infer<(typeof runtimeRequests)[K]['params']>;
export type RuntimeResult<K extends RuntimeRequestName> = z.infer<(typeof runtimeRequests)[K]['result']>;

export type RuntimeResponse<K extends RuntimeRequestName> =
  | { ok: true; value: RuntimeResult<K> }
  | { ok: false; error: { code: 'unknown_request' | 'invalid_params' | 'not_found' | 'refused' | 'said_in_chat' | 'failed'; issues: string[] } };

/** The names of every request, for a client that must check one it was handed. */
export const RUNTIME_REQUEST_NAMES = Object.keys(runtimeRequests) as RuntimeRequestName[];
