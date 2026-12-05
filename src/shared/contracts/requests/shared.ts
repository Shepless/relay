import { z } from 'zod';

/**
 * Something an agent suggests be added to the project's knowledge: a note for a topic that exists,
 * or a new topic. It waits for the user; nothing is written until they accept it.
 */
export const proposalSchema = z.object({
  id: z.string(),
  kind: z.enum(['note', 'topic']),
  /** The agent that suggested it. */
  agent: z.string(),
  sessionId: z.string().nullable(),
  /** For a note: the topic it belongs to. */
  topic: z.string().nullable(),
  /** For a new topic: its name. */
  title: z.string().nullable(),
  /** The note itself, or one line on what the new topic covers. */
  text: z.string(),
  /** Why the agent thinks it is worth keeping. */
  why: z.string().nullable(),
  createdAt: z.number(),
});
export type Proposal = z.infer<typeof proposalSchema>;

/** An agent the user can start a chat with. */
export const agentInfoSchema = z.object({
  name: z.string(),
  runnerKind: z.string(),
  description: z.string().optional(),
  icon: z.string().optional(),
  /** True for an AI tool itself (a subscription), with no agent file: a plain chat with that tool. */
  plain: z.boolean().optional(),
  /** What an agent runs on, in a few words: "Claude Code · fable · medium". */
  runsOn: z.string().optional(),
  /** The agent new chats start with. */
  isDefault: z.boolean().optional(),
  /** The agents it may give work to. Left out for an agent with no file: it may ask anyone. */
  handoffs: z.array(z.string()).optional(),
  /** How many tries a build, check and review it starts gets, unless it says otherwise. */
  maxRounds: z.number().optional(),
});
export type AgentInfo = z.infer<typeof agentInfoSchema>;

export const sessionId = z.string().min(1);
export const sessionOnly = z.object({ sessionId });

/** How a project is released: by a command of its own, by a tag pushed with its branch, by publishing to a local Docker registry, or not at all (`ReleaseRecipe`). */
export const releaseRecipeSchema = z.union([
  z.object({ kind: z.literal('command'), command: z.string().min(1) }),
  z.object({ kind: z.literal('tag') }),
  z.object({ kind: z.literal('registry'), registry: z.string().min(1), image: z.string().min(1), dockerfile: z.string().min(1).optional() }),
  z.object({ kind: z.literal('none') }),
]);
export const dryRunSchema = z.object({ proven: z.array(z.string()), unproven: z.array(z.string()), problems: z.array(z.string()) });
export const savedRecipeSchema = z.object({ recipe: releaseRecipeSchema, from: z.string(), savedAt: z.number(), proved: dryRunSchema });
