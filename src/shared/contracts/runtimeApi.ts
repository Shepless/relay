import { z } from 'zod';
import { itemSchema, sessionSchema, turnSchema } from './journal';
import { checkSchema, dispatchSchema, gateSchema, messageSchema, reviewSchema, runSchema, taskSchema } from './orchestration';

/**
 * The runtime's one typed API (brief, section 6): requests, and a stream of change events. The host
 * and the MCP server are both clients of it. Every screen renders a request's result and asks again,
 * or patches, when a change event names what it shows.
 */

export const STORE_TABLES = [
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
] as const;

/** One committed change. It carries ids only, never content; a client re-queries what it needs. */
export const changeEventSchema = z.object({
  table: z.enum(STORE_TABLES),
  op: z.enum(['insert', 'update']),
  id: z.string(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
});
export type ChangeEvent = z.infer<typeof changeEventSchema>;

export const runtimeRequests = {
  'sessions.list': {
    params: z.object({}),
    result: z.array(sessionSchema),
  },
  'session.transcript': {
    params: z.object({ sessionId: z.string().min(1), afterOrdinal: z.number().int().optional() }),
    result: z.object({ session: sessionSchema, turns: z.array(turnSchema), items: z.array(itemSchema) }),
  },
  'runs.list': {
    params: z.object({}),
    result: z.array(runSchema),
  },
  'run.get': {
    params: z.object({ runId: z.string().min(1) }),
    result: z.object({
      run: runSchema,
      tasks: z.array(taskSchema),
      dispatches: z.array(dispatchSchema),
      gates: z.array(gateSchema),
      checks: z.array(checkSchema),
      reviews: z.array(reviewSchema),
    }),
  },
  'inbox.list': {
    params: z.object({ to: z.string().min(1), unreadOnly: z.boolean().optional(), afterSequence: z.number().int().optional() }),
    result: z.array(messageSchema),
  },
} as const;

export type RuntimeRequestName = keyof typeof runtimeRequests;
export type RuntimeParams<K extends RuntimeRequestName> = z.infer<(typeof runtimeRequests)[K]['params']>;
export type RuntimeResult<K extends RuntimeRequestName> = z.infer<(typeof runtimeRequests)[K]['result']>;

export type RuntimeResponse<K extends RuntimeRequestName> =
  | { ok: true; value: RuntimeResult<K> }
  | { ok: false; error: { code: 'unknown_request' | 'invalid_params' | 'not_found'; issues: string[] } };
