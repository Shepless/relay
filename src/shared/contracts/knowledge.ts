import { z } from 'zod';

/**
 * The Knowledge tab's picture (design, section 9): the project's knowledge topics, how healthy
 * each is, who owns it, and how much use it gets. "The map of the project: what is covered, what is
 * out of date, what is missing."
 */
/** Upkeep waiting or under way for a topic: which kind, why, and while it runs, since when and in which chat. */
export const upkeepStateSchema = z.object({
  state: z.enum(['none', 'waiting', 'running']),
  kind: z.enum(['quick', 'deep']).nullable(),
  why: z.string(),
  since: z.number().nullable(),
  sessionId: z.string().nullable(),
  /** Waiting for deep research while deep research is off (none a day): it will not start by itself. */
  off: z.boolean().optional(),
});

export const knowledgeTopicSchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  /** In this project, or shared by every project. */
  scope: z.enum(['project', 'shared']),
  /** Its essentials are given to every agent. */
  everyone: z.boolean(),
  /** Its folder. */
  dir: z.string(),
  files: z.number(),
  /** About how many tokens it is in full. */
  tokens: z.number(),
  /** The paths of the project it covers. */
  covers: z.array(z.string()),
  /** The agents that have it as their own. */
  owners: z.array(z.string()),
  /** The earliest "verified" date among its files, when they carry one. */
  verified: z.string().nullable(),
  /** What the last health check found, in plain words. */
  toCheck: z.array(z.object({ kind: z.string(), text: z.string(), file: z.string().nullable() })),
  /** How often agents were given it or read it, how often it was not re-sent because they had it, and about how many tokens that came to. */
  given: z.number(),
  saved: z.number(),
  tokensGiven: z.number(),
  lastGivenAt: z.number().nullable(),
  /** Upkeep waiting or under way for it: none, a quick check, or deep research; and why. */
  upkeep: upkeepStateSchema,
});
export type KnowledgeTopic = z.infer<typeof knowledgeTopicSchema>;

/** A topic's settings and files, for its editor page. */
export const topicEditSchema = z.object({
  name: z.string(),
  scope: z.enum(['project', 'shared']),
  settings: z.object({
    title: z.string(),
    description: z.string(),
    covers: z.array(z.string()),
    everyone: z.boolean(),
    reviewEvery: z.string(),
    minEffort: z.string(),
    reviewers: z.array(z.string()),
  }),
  /** Its files: each with where it is on disk, so it can be opened in place. */
  files: z.array(z.object({ rel: z.string(), heading: z.string(), /** What it is called in the topic's list of files: its first heading, else a name from its file name (`fileLabels`). Never its first line. */ label: z.string().optional(), tokens: z.number(), path: z.string().optional() })),
  owners: z.array(z.string()),
  /** Every agent, for the "who must review" choices. */
  agents: z.array(z.string()),
  upkeep: upkeepStateSchema,
});
export type TopicEdit = z.infer<typeof topicEditSchema>;

/**
 * Where one link in a topic's file goes (`resolveTopicLinks`): the web; another file of the topic (`rel`); a file of
 * the project to open in Relay's viewer (`path`); a file that is not there; or nothing to open.
 */
export const topicLinkSchema = z.object({ href: z.string(), to: z.enum(['web', 'topic', 'file', 'missing', 'none']), rel: z.string().optional(), path: z.string().optional() });
export type TopicLink = z.infer<typeof topicLinkSchema>;

export const knowledgeMapSchema = z.object({
  topics: z.array(knowledgeTopicSchema),
  /** When health was last checked; 0 when never. */
  checkedAt: z.number(),
  checking: z.boolean(),
  /** Whether a project folder is open to keep topics in. */
  hasProject: z.boolean(),
  /** What the two kinds of upkeep run on, in words. (Upkeep is always done by Relay itself: there is no asking first.) */
  runsOn: z.object({ quick: z.string(), deep: z.string() }),
});
export type KnowledgeMap = z.infer<typeof knowledgeMapSchema>;
