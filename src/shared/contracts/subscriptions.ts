import { z } from 'zod';
import { MODEL_TIERS } from '../settings';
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
  /** Who is signed in, when the tool has said: shown on its card only. */
  account: z.object({ label: z.string().nullable(), email: z.string().nullable(), plan: z.string().nullable() }).nullable(),
  /** How many of its agents are at work right now (an agent waiting for a message does not count). */
  working: z.number(),
  limits: z.array(usageRowSchema),
  /** Whether Relay can read this tool's usage at all. */
  usageSupported: z.boolean(),
  /** The models it offers, as it last told Relay. */
  models: z.array(z.object({ id: z.string(), label: z.string() })),
  /** Where reading its models stands: read, being read now, could not be read (often: not signed in), or not tried yet. */
  modelsState: z.enum(['read', 'reading', 'failed', 'unknown']),
  /** When its models were last read, in this run of Relay: they are read when a place that shows them is opened, not on a timer. */
  modelsReadAt: z.number().nullable().optional(),
  /** Which version of the tool Relay starts, and whether a newer tested one is there to move to. */
  version: z.object({
    /** fixed: stays on one version until the user updates. newest: takes every release as it comes. own: the tool looks after its own version. */
    kind: z.enum(['fixed', 'newest', 'own']),
    current: z.string().nullable(),
    /** The version the public list of tools names, when that is not the one in use. */
    available: z.string().nullable(),
    /** A version being tried right now. */
    trying: z.string().nullable(),
    /** What the last update did, in plain words, and the version to go back to if it can be undone. */
    note: z.object({ text: z.string(), bad: z.boolean(), undo: z.string().nullable() }).nullable(),
  }),
  /** The agents that run on it. */
  agents: z.array(z.string()),
  /** The agents that run on another tool and fall back to this one when theirs runs out. */
  fallbacks: z.array(z.string()).optional(),
  /** The global model tiers whose pool names this tool (`relay.modelTiers`), fastest first. */
  tiers: z.array(z.enum(MODEL_TIERS)).optional(),
});
export type Subscription = z.infer<typeof subscriptionSchema>;

/** What an AI tool offers, for the agent editor's choices. */
export const runnerCatalogSchema = z.object({
  models: z.array(z.object({ id: z.string(), label: z.string() })),
  efforts: z.array(z.string()),
  modes: z.array(z.string()),
});
export type RunnerCatalog = z.infer<typeof runnerCatalogSchema>;
