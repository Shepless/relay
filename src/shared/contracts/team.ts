import { z } from 'zod';
import { runnerCatalogSchema } from './subscriptions';

/**
 * The team as the Team tab and the agent editor see it (design, section 6.2): every agent, what it
 * runs on, who it may give work to, and where its file comes from.
 */

/** Where an agent comes from. Shown on its card as a mark. */
export const AGENT_SOURCES = ['builtin', 'builtin_changed', 'yours'] as const;
export type AgentSource = (typeof AGENT_SOURCES)[number];

export const teamAgentSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  icon: z.string().nullable(),
  /** The AI tool it runs on (a `relay.agents` entry), and what it is set to there. */
  runsOn: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  mode: z.string().nullable(),
  fallbacks: z.array(z.string()),
  /** The global model tier it runs on (`relay.modelTiers`) when set; absent or null: the step decides. */
  tier: z.enum(['fast', 'standard', 'deep']).nullable().optional(),
  /** The agents it may give work to. */
  handoffs: z.array(z.string()),
  knowledge: z.array(z.string()),
  maxRounds: z.number(),
  readOnly: z.boolean(),
  /** What it may do: read (read only), auto, ask; null when Relay's own setting decides. */
  access: z.enum(['read', 'auto', 'ask']).nullable(),
  isDefault: z.boolean(),
  nativeSubagents: z.boolean(),
  source: z.enum(AGENT_SOURCES),
  /** A built-in whose shared file differs from the one Relay ships. */
  canReset: z.boolean(),
  /** Things about this agent that will not work as written, in plain words. */
  checks: z.array(z.string()),
});
export type TeamAgent = z.infer<typeof teamAgentSchema>;

export const teamSchema = z.object({
  agents: z.array(teamAgentSchema),
  /** The AI tools that are set up (`relay.agents`). */
  runners: z.array(z.string()),
  /** Problems with the team as a whole, and agent files that could not be read. */
  problems: z.array(z.string()),
  /** What each AI tool offers, for the editor's choices. */
  catalog: z.record(z.string(), runnerCatalogSchema),
  /** The knowledge topics an agent can be given. */
  topics: z.array(z.object({ name: z.string(), title: z.string(), everyone: z.boolean() })),
});
export type Team = z.infer<typeof teamSchema>;

/** Agents are purely global across every project. */
export const EDIT_SCOPES = ['shared'] as const;
export type EditScope = (typeof EDIT_SCOPES)[number];

/** The keys of an agent file the editor edits, as text. Lists are comma separated. */
export const EDIT_KEYS = ['description', 'icon', 'agent', 'model', 'effort', 'access', 'fallbacks', 'tier', 'handoffs', 'knowledge', 'max-rounds', 'default', 'native-subagents'] as const;

export const agentEditSchema = z.object({
  name: z.string(),
  scope: z.enum(EDIT_SCOPES),
  /** False for a file that does not exist yet (a new agent). */
  exists: z.boolean(),
  /** What this file itself says. A key it leaves out is absent. */
  own: z.record(z.string(), z.string()),
  instructions: z.string(),
  source: z.enum(AGENT_SOURCES).nullable(),
  canReset: z.boolean(),
});
export type AgentEdit = z.infer<typeof agentEditSchema>;

export const agentSaveSchema = z.object({
  name: z.string().min(1),
  scope: z.enum(EDIT_SCOPES).optional(),
  values: z.record(z.string(), z.string()),
  instructions: z.string(),
  /** A new agent: refused when one of that name already exists. */
  isNew: z.boolean().optional(),
});
export type AgentSave = z.infer<typeof agentSaveSchema>;
