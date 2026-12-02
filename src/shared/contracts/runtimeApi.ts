import { jobViewSchema } from './jobView';
import { z } from 'zod';
import { measuresSchema } from './board';
import { fileChangeSchema } from './changes';
import { dashboardSchema, workSchema } from './dashboard';
import { questionAnswerSchema } from './items';
import { usageRowSchema } from './usage';
import { worktreeSchema } from './worktrees';
import { gitActivitySchema, gitCommitDetailSchema, gitCommitSchema, gitJobSchema, gitPreviewSchema, sliceChangesSchema } from './git';
import { activityEntrySchema, failureSchema, fileHistoryRowSchema, sliceCheckSchema, sliceEventSchema, sliceEvidenceSchema, sliceKnowledgeSchema, sliceRevisionSchema, sliceStepsSchema, sliceViewSchema } from './slices';
import { productServiceSchema, productViewSchema, runRecipeSchema } from './product';
import { itemSchema, sessionSchema, turnSchema } from './journal';
import { checkSchema, dispatchSchema, gateSchema, loopSchema, messageSchema, reviewSchema, runSchema, taskSchema } from './orchestration';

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
  'baselines',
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
});
export type ChangeEvent = z.infer<typeof changeEventSchema>;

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

const sessionId = z.string().min(1);
const sessionOnly = z.object({ sessionId });

/** How a project is released: by a command of its own, by a tag pushed with its branch, by publishing to a local Docker registry, or not at all (`ReleaseRecipe`). */
const releaseRecipeSchema = z.union([
  z.object({ kind: z.literal('command'), command: z.string().min(1) }),
  z.object({ kind: z.literal('tag') }),
  z.object({ kind: z.literal('registry'), registry: z.string().min(1), image: z.string().min(1), dockerfile: z.string().min(1).optional() }),
  z.object({ kind: z.literal('none') }),
]);
const dryRunSchema = z.object({ proven: z.array(z.string()), unproven: z.array(z.string()), problems: z.array(z.string()) });
const savedRecipeSchema = z.object({ recipe: releaseRecipeSchema, from: z.string(), savedAt: z.number(), proved: dryRunSchema });

export const runtimeRequests = {
  'agents.list': {
    params: z.object({}),
    result: z.array(agentInfoSchema),
  },
  'sessions.list': {
    params: z.object({}),
    result: z.array(sessionSchema),
  },
  /**
   * The project's own chat with the agent in charge: the one permanent conversation of the project in `cwd`, made
   * now when there is none yet (its agent starts with the owner's first message). `agentName`: the agent in charge
   * as the asker knows it; left out, the team's.
   */
  'project.chat': { params: z.object({ cwd: z.string().min(1), agentName: z.string().min(1).optional() }), result: sessionSchema },
  /**
   * "Chat with it": a chat with one agent alone, in `cwd`, opened at once with its agent not started (the owner's
   * first message starts it). One made this way that was never written in is given again, not a second empty one.
   */
  'agent.chat': { params: z.object({ agentName: z.string().min(1), cwd: z.string().min(1) }), result: sessionSchema },
  /**
   * A chat: its session, its turns and its items. With `afterUpdatedAt` (the newest `updatedAt` among the items the
   * asker already has), only the items written at or since then: an open chat catches up without the rest. `total`
   * is how many items the chat has and the sum of their revisions, always of the whole chat: an asker whose own copy
   * does not add up to it has missed something, and asks again without `afterUpdatedAt`. `slim`: steps as the app's
   * chat draws them, without what each tool was given and gave back (`slimItem`).
   */
  'session.transcript': {
    params: z.object({ sessionId, afterOrdinal: z.number().int().optional(), afterUpdatedAt: z.number().optional(), slim: z.boolean().optional() }),
    result: z.object({ session: sessionSchema, turns: z.array(turnSchema), items: z.array(itemSchema), draft: z.string(), total: z.object({ items: z.number(), revisions: z.number() }) }),
  },
  /** One item of a chat, by its id (a question's id is its item's): for reading one thing without the whole chat. */
  'session.item': { params: z.object({ sessionId, itemId: z.string().min(1) }), result: itemSchema },
  /** Starts a chat with an agent in a folder. */
  'session.open': {
    /** `model` and `effort` are for a plain chat with an AI tool: an agent's chat takes them from its file. */
    params: z.object({ agentName: z.string().min(1), cwd: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }),
    result: sessionSchema,
  },
  /**
   * Starts a chat with the owner's first message in it. Answers as soon as the chat and the message are written
   * (the session is `starting`, the turn `queued`); its agent is started behind that, and the message is sent the
   * moment it is live. A start that fails is said on that turn, and the message is kept.
   */
  'session.start': {
    params: z.object({
      agentName: z.string().min(1),
      cwd: z.string().min(1),
      model: z.string().optional(),
      effort: z.string().optional(),
      text: z.string(),
      images: z.array(z.object({ mimeType: z.string(), data: z.string() })).optional(),
      files: z.array(z.object({ path: z.string().min(1), name: z.string().min(1) })).max(20).optional(),
    }),
    result: sessionSchema,
  },
  /**
   * The user's message. Runs at once, or is queued behind the running turn. To a chat whose agent was closed, or is
   * still being started, it is written at once and sent when the agent is live.
   */
  'session.send': {
    params: z.object({
      sessionId,
      text: z.string(),
      images: z.array(z.object({ mimeType: z.string(), data: z.string() })).optional(),
      /** Files attached to the message, by where they are on disk: the agent is given each as a link to read. */
      files: z.array(z.object({ path: z.string().min(1), name: z.string().min(1) })).max(20).optional(),
    }),
    result: turnSchema,
  },
  /** Interrupts a working agent with a message: it stops where it is, reads the message next, and carries on with its task. */
  'session.interrupt': { params: z.object({ sessionId, text: z.string(), images: z.array(z.object({ mimeType: z.string(), data: z.string() })).optional(), files: z.array(z.object({ path: z.string().min(1), name: z.string().min(1) })).max(20).optional() }), result: turnSchema },
  'session.stop': { params: sessionOnly, result: z.object({ stopped: z.boolean() }) },
  /**
   * Takes back a message of the owner's that is still waiting to be sent ("Edit", "Cancel" on it): it leaves the chat
   * and its text is given back. Refused once it has been sent.
   */
  'session.takeBack': { params: z.object({ sessionId, turnId: z.string().min(1) }), result: z.object({ text: z.string() }) },
  /** Lets turns that a stop or a restart left queued run. */
  'session.continue': { params: sessionOnly, result: z.object({ waiting: z.number() }) },
  'session.answer': {
    params: z.object({ sessionId, questionId: z.string().min(1), answer: questionAnswerSchema }),
    result: itemSchema,
  },
  /**
   * The owner's answers to several questions of an agent's own, given together: each is answered (an option, or
   * their words) or skipped, and the agent is told all of them in one message.
   */
  /**
   * The owner dismisses a card in "Needs you" (`DISMISS` in src/shared/needs.ts): a question (or a decision) is
   * cancelled and its agent told "The owner dismissed this question."; a chat that has a problem or was cut off is
   * left as it is.
   */
  'needs.dismiss': {
    params: z.object({ sessionId, questionId: z.string().min(1).optional(), gateId: z.string().min(1).optional() }),
    result: z.object({ dismissed: z.literal(true) }),
  },
  'session.answers': {
    params: z.object({ sessionId, answers: z.array(z.object({ questionId: z.string().min(1), answer: z.union([questionAnswerSchema, z.object({ skip: z.literal(true) })]) })).min(1) }),
    result: z.object({ answered: z.number(), skipped: z.number() }),
  },
  /**
   * "Start fresh": the chat's agent starts again with a summary of the conversation and the project as it stands (a
   * hand-over note from the agent, then a new session with its AI tool for the same chat). The chat and everything in
   * it stay. Refused mid-reply and while a question of the agent's is open; when the agent cannot write the note,
   * Relay writes it from its records and starts fresh all the same. Answers once it is done.
   */
  'session.fresh': { params: sessionOnly, result: sessionSchema },
  /** The owner's pick in a chat's picker: applied to the running chat at once, and kept on the chat for every start after. */
  'session.setOption': {
    params: z.object({ sessionId, optionId: z.string().min(1), value: z.string() }),
    result: sessionSchema,
  },
  /**
   * The owner moves a chat to another AI tool (and model) in its picker: the same chat carries on there, started from a
   * note Relay writes from its records (`SessionManager.moveChat`). On the same tool it is a model pick.
   */
  'session.move': {
    params: z.object({ sessionId, runner: z.string().min(1), model: z.string().min(1).optional() }),
    result: sessionSchema,
  },
  /** Deletes a chat for good, with the chats of the agents that helped in it and the records of its jobs. Refused while any of them is working. */
  'session.delete': { params: sessionOnly, result: z.object({ sessions: z.array(z.string()) }) },
  /**
   * Starts one piece of knowledge upkeep in a chat of its own: a quick check of a topic, or
   * researching it properly. The agent is held to the knowledge folder. Returns once the chat is open.
   */
  'knowledge.upkeep': {
    params: z.object({
      cwd: z.string().min(1),
      task: z.object({
        topic: z.string().min(1),
        kind: z.enum(['quick', 'deep']),
        agent: z.string().min(1),
        title: z.string().min(1),
        spec: z.string().min(1),
        dir: z.string().min(1),
        route: z.object({ runner: z.string(), runnerKind: z.string(), model: z.string().optional(), effort: z.string().optional(), why: z.string(), tag: z.string() }).optional(),
      }),
    }),
    result: z.object({ sessionId: z.string() }),
  },
  /** What agents have suggested be added to the project's knowledge, waiting for the user. */
  'proposals.list': { params: z.object({}), result: z.array(proposalSchema) },
  /** Accepts a suggestion (it is written to the knowledge files) or rejects it (nothing is written). */
  'proposals.resolve': { params: z.object({ id: z.string().min(1), accept: z.boolean() }), result: z.object({ problem: z.string().nullable() }) },
  /** Marks a chat the user started as done, or opens it again. Refused while an agent in it is working. It stops and removes nothing. */
  'session.setDone': { params: z.object({ sessionId, done: z.boolean() }), result: sessionSchema },
  /** Names a chat, so it can be told from the others. An empty title goes back to what was first asked. */
  'session.setTitle': { params: z.object({ sessionId, title: z.string().max(200) }), result: sessionSchema },
  'session.close': { params: sessionOnly, result: sessionSchema },
  'session.resume': { params: sessionOnly, result: sessionSchema },
  /** Signs in to the chat's AI tool with the method chosen on its sign-in card, then starts the chat. */
  'session.signIn': { params: z.object({ sessionId, methodId: z.string().min(1) }), result: sessionSchema },
  'session.setDraft': { params: z.object({ sessionId, text: z.string() }), result: z.object({}) },
  /** The files that differ from the session's base snapshot: what there is to keep or undo. */
  'session.changes': { params: sessionOnly, result: z.object({ tracked: z.boolean(), files: z.array(fileChangeSchema) }) },
  /** Keep one file's changes (or all, without a path): they stop counting as pending. */
  'session.keep': { params: z.object({ sessionId, path: z.string().optional() }), result: z.object({ files: z.array(fileChangeSchema) }) },
  /** Undo one file's pending changes: the file goes back to the base snapshot. */
  'session.undo': { params: z.object({ sessionId, path: z.string().min(1) }), result: z.object({ files: z.array(fileChangeSchema) }) },
  /** A file's text in the base snapshot, for the diff editor's left side. */
  'session.fileAtBase': { params: z.object({ sessionId, path: z.string().min(1) }), result: z.object({ text: z.string().nullable() }) },
  /** The workers a session has started, newest state included: what the chat nests under the turn that started each. */
  'session.workers': {
    params: sessionOnly,
    result: z.array(
      z.object({
        dispatchId: z.string(),
        taskId: z.string(),
        runId: z.string(),
        title: z.string(),
        agent: z.string(),
        sessionId: z.string().nullable(),
        dispatchState: z.string(),
        taskState: z.string(),
        sessionState: z.string().nullable(),
        /** The worker's last Requested → Done summary, or its report. */
        lastResult: z.string().nullable(),
      }),
    ),
  },
  /** What a run has cost so far, from the store: time, replies, and how much text Relay sent. Counts only. */
  'run.measures': { params: z.object({ runId: z.string().min(1) }), result: measuresSchema },
  /** Stops a run and every worker in it. */
  'run.stop': { params: z.object({ runId: z.string().min(1) }), result: runSchema },
  /** The Dashboard: what needs the user, what is happening now as trees of agents, what finished lately, and usage. */
  'dashboard.get': { params: z.object({}), result: dashboardSchema },
  /** One chat's own tree: the agents helping it, and its build, check and review stories. For the chat's cards. */
  'session.work': { params: z.object({ sessionId: z.string().min(1) }), result: workSchema },
  /** The user's answer to a decision gate, from the run view. */
  'gate.resolve': { params: z.object({ gateId: z.string().min(1), resolution: z.string().min(1) }), result: z.object({ gateId: z.string(), state: z.string() }) },
  /** Starts a roadmap slice: a coordinator's chat, a run for the spec, and the kickoff. */
  'slice.start': { params: z.object({ specPath: z.string().min(1), cwd: z.string().min(1), agentName: z.string().min(1) }), result: z.object({ sessionId: z.string(), runId: z.string() }) },
  /** The engine's record of each slice of a project that has been started: the only truth about where a slice is. One with no record is planned. */
  /** The project's full test run against its budget (D.6): the last timed run, the budget, the command. */
  'tests.standing': {
    params: z.object({ project: z.string().min(1) }),
    result: z.object({
      last: z.object({ id: z.string(), project: z.string(), command: z.string(), startedAt: z.number(), endedAt: z.number().nullable(), passed: z.number().nullable(), failed: z.number().nullable(), slowest: z.array(z.object({ name: z.string(), ms: z.number() })) }).nullable(),
      budgetMinutes: z.number(),
      command: z.string().nullable(),
      over: z.boolean(),
    }),
  },
  'slices.list': { params: z.object({ project: z.string().min(1) }), result: z.array(sliceViewSchema) },
  /** What happened to a slice and when, oldest first: each move, each clash, each retry. */
  'slice.history': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.array(sliceEventSchema) },
  /** Where each check of a slice stands, as last ruled. Empty before its first review. */
  'slice.checks': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.array(sliceCheckSchema) },
  /** The evidence recorded for a slice, oldest first, and its revisions. */
  'slice.evidence': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.object({ evidence: z.array(sliceEvidenceSchema), revisions: z.array(sliceRevisionSchema) }) },
  /** The tasks of a slice's plan its builder has ticked as done, by their number in the plan's list. */
  /** The knowledge given to the agents that worked on a slice, over every build of it, oldest first. */
  'slice.knowledge': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.array(sliceKnowledgeSchema) },
  'slice.tasksDone': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.array(z.number()) },
  /** Retry of a failed slice: its approved work is merged again ('merge'), or it must be built again, which the caller starts ('build'). */
  'slice.retry': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.object({ did: z.enum(['merge', 'build']).nullable() }) },
  /** The engine's record of each milestone that has been started: its branch, and how merging it into the project went. */
  'milestones.list': {
    params: z.object({ project: z.string().min(1) }),
    result: z.array(z.object({ key: z.string(), title: z.string(), branch: z.string(), baseBranch: z.string().nullable(), state: z.enum(['open', 'awaiting', 'merging', 'done', 'failed']), reason: z.string().nullable(), mergeCommit: z.string().nullable(), mergedAt: z.number().nullable(), failure: failureSchema.nullable().optional(), path: z.string().nullable() })),
  },
  /**
   * The owner settles a failure that was theirs to settle, from its own card: switches the project back to the branch
   * a milestone is merged into, or allows the project's tests. It is then tried again by itself. Says why it could not be, or null.
   */
  'failure.settle': { params: z.object({ project: z.string().min(1), key: z.string().optional(), specPath: z.string().optional(), action: z.enum(['switch', 'allow']) }), result: z.object({ problem: z.string().nullable() }) },
  /** The owner stops a slice's build: its agents are stopped, and it is recorded as stopped with its work kept. */
  'slice.stop': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** A slice of the pipeline's is put back to Planned (its builder did not build it, on purpose): its job is stopped and its copy removed. `by`: who says so. */
  'slice.putBack': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1), by: z.string().optional() }), result: z.object({ problem: z.string().nullable() }) },
  /** Tries again to merge a milestone that could not be merged. */
  'milestone.retry': { params: z.object({ project: z.string().min(1), key: z.string().min(1) }), result: z.object({ retried: z.boolean() }) },
  /** "Commit first": commits everything uncommitted in the project's checkout with the user's message, then merges what was waiting on it. */
  'project.commitFirst': { params: z.object({ project: z.string().min(1), message: z.string() }), result: z.object({ problem: z.string().nullable() }) },
  /** Home's "Run the product": the project's run recipe, what can be run (main, or a milestone's work so far) and what is running. */
  'product.get': { params: z.object({ project: z.string().min(1) }), result: productViewSchema },
  /** Starts the product from a target, stopping whatever was running for the project first. A milestone runs on a copy of the owner's content. */
  'product.start': { params: z.object({ project: z.string().min(1), target: z.string().min(1) }), result: productViewSchema },
  'product.stop': { params: z.object({ project: z.string().min(1) }), result: productViewSchema },
  /** What the last start or stop printed. */
  'product.log': { params: z.object({ project: z.string().min(1) }), result: z.object({ log: z.string() }) },
  /** The product's services, each with its state and port (Docker Compose's, or the product itself as "app"). */
  'product.services': { params: z.object({ project: z.string().min(1) }), result: z.array(productServiceSchema) },
  /** A service's log, newest last: its last 300 lines. */
  'product.serviceLog': { params: z.object({ project: z.string().min(1), name: z.string().min(1) }), result: z.object({ log: z.string() }) },
  /** Restarts one service (Docker Compose), or the whole product ("app"). */
  /** Backs up the owner's data now. */
  'product.backup': { params: z.object({ project: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Puts the owner's data back from a backup (the data as it is now is backed up first). */
  'product.restore': { params: z.object({ project: z.string().min(1), id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Saves how the product runs, checked first (`ProductRuns.saveRecipe`): the owner's Run › How it runs, and Lead's tool. */
  'product.saveRecipe': { params: z.object({ project: z.string().min(1), recipe: runRecipeSchema }), result: z.object({ problem: z.string().nullable(), field: z.enum(['start', 'stop', 'url', 'backup', 'restore', 'refresh']).optional() }) },
  /** Starts it again with a newly saved recipe; the one before is put back when that start fails. */
  'product.startNew': { params: z.object({ project: z.string().min(1) }), result: productViewSchema },
  'product.restartService': { params: z.object({ project: z.string().min(1), name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** The running product refreshed now by the recipe's refresh rules: all of them, or those whose "when" matches the paths (`ProductRefresh.now`). */
  'product.refresh': { params: z.object({ project: z.string().min(1), paths: z.array(z.string().min(1)).optional() }), result: z.object({ ok: z.boolean(), text: z.string() }) },
  /** The knowledge packs of a folder's project, by name, with the one line each is indexed by. */
  'knowledge.list': { params: z.object({ sessionId: z.string().optional() }), result: z.array(z.object({ name: z.string(), summary: z.string(), hash: z.string(), characters: z.number() })) },
  'worktrees.list': { params: z.object({}), result: z.array(worktreeSchema) },
  /** What a run changed: its worktree against where it started, untracked files included. */
  'worktree.changes': { params: z.object({ worktreeId: z.string().min(1) }), result: z.object({ files: z.array(fileChangeSchema) }) },
  /** Library › Git for the project a folder is in: what Relay did with git and what it left behind (tidied first). */
  'git.view': { params: z.object({ cwd: z.string().min(1) }), result: gitActivitySchema },
  /** What one commit changed, by its id. */
  'git.commit': { params: z.object({ cwd: z.string().min(1), hash: z.string().regex(/^[0-9a-f]{7,40}$/) }), result: gitCommitDetailSchema },
  /** The latest commits of the branch checked out and of every milestone's and slice's branch, newest first, each with its parents: the shape of the project's branches. */
  'git.graph': { params: z.object({ cwd: z.string().min(1) }), result: z.array(gitCommitSchema) },
  /** For each job under way, what adding its work would do to the user's uncommitted edits (a dry run; nothing is touched). */
  'git.preview': { params: z.object({ cwd: z.string().min(1) }), result: z.array(gitPreviewSchema) },
  /** One job's git for its side panel (null when its copy is gone): its copy, work, tests, a dry run of adding it, and what Relay did. */
  'slice.changes': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: sliceChangesSchema.nullable() },
  /** A slice's Activity (`activityOf`): what happened to it, in order, under the step it happened in, with the plan as the host has it. */
  'slice.activity': {
    params: z.object({ project: z.string().min(1), specPath: z.string().min(1), plan: z.object({ text: z.string(), checks: z.number(), items: z.array(z.object({ n: z.number(), text: z.string(), proof: z.string().optional() })).optional() }).optional() }),
    result: z.array(activityEntrySchema),
  },
  /** A slice's timeline (`stepsOf`): its Activity grouped by its steps, each said in a line, the step it is in open. */
  'slice.steps': {
    params: z.object({ project: z.string().min(1), specPath: z.string().min(1), plan: z.object({ text: z.string(), checks: z.number(), items: z.array(z.object({ n: z.number(), text: z.string(), proof: z.string().optional() })).optional() }).optional() }),
    result: sliceStepsSchema,
  },
  /** A file's history (`fileHistory`): every recorded change to it by an agent for a slice, newest first. */
  'file.history': { params: z.object({ project: z.string().min(1), path: z.string().min(1) }), result: z.array(fileHistoryRowSchema) },
  'git.job': { params: z.object({ runId: z.string().min(1) }), result: gitJobSchema.nullable() },
  /** Drops one stash Relay made of the user's changes, as they asked. */
  'git.drop': { params: z.object({ cwd: z.string().min(1), stash: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** One stash Relay made of the user's changes, as a patch to read. */
  'git.patch': { params: z.object({ cwd: z.string().min(1), stash: z.string().min(1) }), result: z.object({ patch: z.string().nullable() }) },
  /** Removes a worktree. Refused while it holds unmerged work unless `discard` carries the user's confirmation. */
  'worktree.remove': { params: z.object({ worktreeId: z.string().min(1), discard: z.boolean().optional() }), result: worktreeSchema },
  /** The answers the user gave once to stand for later, for the settings screen. */
  /** Every runner's usage limits, as last heard. */
  /**
   * Asks an AI tool what it offers (models, effort levels, modes) by starting it and closing it
   * again, in a chat of Relay's own that no list shows. No message is sent, so it uses none of the
   * tool's allowance. `name` is the tool as the host starts it.
   */
  'runners.probe': {
    params: z.object({
      name: z.string().min(1),
      runnerKind: z.string().min(1),
      cwd: z.string().min(1),
      /** Try this start command instead of the tool's usual one: how a new version is tested before it is switched to. */
      launch: z.object({ command: z.string().min(1), args: z.array(z.string()), env: z.record(z.string(), z.string()).optional() }).optional(),
    }),
    result: z.object({ read: z.boolean() }),
  },
  'usage.get': { params: z.object({}), result: z.object({ limits: z.array(usageRowSchema) }) },
  /** Reads the limits again now, for one runner or for all. Costs no model call. */
  /** How a project is released: what the owner settled (with its dry run), and what Relay finds without asking. */
  'release.recipe': { params: z.object({ project: z.string().min(1) }), result: z.object({ saved: savedRecipeSchema.nullable(), suggestion: z.object({ recipe: releaseRecipeSchema, why: z.string() }).nullable() }) },
  /** Saves how a project is released, with a dry run of it: what could be proven without publishing, and what could not. */
  'release.saveRecipe': { params: z.object({ project: z.string().min(1), recipe: releaseRecipeSchema, from: z.string() }), result: z.object({ proved: dryRunSchema }) },
  /** The owner's go: releases a milestone that is ready, or tries one that failed again. Says why it could not be, or null. */
  'release.go': { params: z.object({ project: z.string().min(1), milestone: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** "Not yet": the milestone stays ready to release, quietly. */
  'release.notYet': { params: z.object({ project: z.string().min(1), milestone: z.string().min(1) }), result: z.object({ done: z.boolean() }) },
  /** Why pull requests cannot be opened for a project (gh missing or not signed in, no remote), or null when they can. */
  'pullRequests.cannot': { params: z.object({ project: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Looks at every open pull request now (it is also done every few minutes). */
  'pullRequests.check': { params: z.object({}), result: z.object({}) },
  /** Carries on the chats a usage limit stopped (those of one AI tool, or all): each is told to carry on from where it stopped. */
  'usage.carryOn': { params: z.object({ runnerKind: z.string().min(1).optional() }), result: z.object({ carriedOn: z.number() }) },
  'usage.refresh': { params: z.object({ runnerKind: z.string().optional() }), result: z.object({ limits: z.array(usageRowSchema) }) },
  'answers.list': { params: z.object({}), result: z.array(z.object({ key: z.string(), label: z.string(), value: z.string(), createdAt: z.number() })) },
  'answers.remove': { params: z.object({ key: z.string().min(1) }), result: z.object({}) },
  'runs.list': {
    params: z.object({}),
    result: z.array(runSchema),
  },
  /**
   * Adds a finished job's work to the project. In the job's own copy first: the project's latest
   * state is merged in and the tests run on the result. Only then is the project touched. A clash,
   * or tests that fail on the combined work, stops it with the project as it was.
   */
  'run.land': {
    // (setAside: the user's own changes in the way are kept in git's stash, named, and the stash is returned)
    params: z.object({ runId: z.string().min(1), setAside: z.boolean().optional() }),
    result: z.object({
      state: z.enum(['added', 'nothing', 'clash', 'tests_failed', 'refused', 'blocked', 'in_the_way']),
      files: z.array(z.string()),
      text: z.string(),
      commit: z.string().optional(),
      into: z.string().optional(),
      carried: z.array(z.string()).optional(),
      setAside: z.object({ stash: z.string(), label: z.string(), files: z.array(z.string()) }).optional(),
    }),
  },
  /** One job as a graph of who was given what, with its story in plain words. */
  'job.view': { params: z.object({ runId: z.string().min(1) }), result: jobViewSchema },
  'run.get': {
    params: z.object({ runId: z.string().min(1) }),
    result: z.object({
      run: runSchema,
      tasks: z.array(taskSchema),
      dispatches: z.array(dispatchSchema),
      gates: z.array(gateSchema),
      checks: z.array(checkSchema),
      reviews: z.array(reviewSchema),
      loops: z.array(loopSchema),
      worktree: worktreeSchema.nullable(),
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
  | { ok: false; error: { code: 'unknown_request' | 'invalid_params' | 'not_found' | 'refused' | 'said_in_chat' | 'failed'; issues: string[] } };

/** The names of every request, for a client that must check one it was handed. */
export const RUNTIME_REQUEST_NAMES = Object.keys(runtimeRequests) as RuntimeRequestName[];
