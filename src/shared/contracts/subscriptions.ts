import { z } from 'zod';
import { usageRowSchema } from './usage';

/**
 * A subscription: one AI tool Relay can run agents on (an entry of `relay.agents`), with what is
 * known about it: its usage, its models, and who runs on it.
 */
export const subscriptionSchema = z.object({
  name: z.string(),
  /** Which provider's tool it is, for the things only that provider reports (usage, sign-in). */
  kind: z.string(),
  /** The command that starts it. */
  command: z.string(),
  /** How many chats are open on it now. */
  open: z.number(),
  limits: z.array(usageRowSchema),
  /** Whether Relay can read this tool's usage at all. */
  usageSupported: z.boolean(),
  /** The models it offers, as it last told Relay. */
  models: z.array(z.object({ id: z.string(), label: z.string() })),
  /** Where reading its models stands: read, being read now, could not be read (often: not signed in), or not tried yet. */
  modelsState: z.enum(['read', 'reading', 'failed', 'unknown']),
  /** The agents that run on it, or fall back to it. */
  agents: z.array(z.string()),
});
export type Subscription = z.infer<typeof subscriptionSchema>;

/** What an AI tool offers, for the agent editor's choices. */
export const runnerCatalogSchema = z.object({
  models: z.array(z.object({ id: z.string(), label: z.string() })),
  efforts: z.array(z.string()),
  modes: z.array(z.string()),
});
export type RunnerCatalog = z.infer<typeof runnerCatalogSchema>;
