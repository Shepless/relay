import { z } from 'zod';
import { measuresSchema } from '../board';
import { fileChangeSchema } from '../changes';
import { dashboardSchema, workSchema } from '../dashboard';
import { failureSchema, sliceCheckSchema, sliceEventSchema, sliceEvidenceSchema, sliceKnowledgeSchema, sliceRevisionSchema, sliceViewSchema } from '../slices';
import { sessionSchema } from '../journal';
import { runSchema } from '../orchestration';
import { sessionId, sessionOnly, proposalSchema } from './shared';

export const sliceRequests = {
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
} as const;
