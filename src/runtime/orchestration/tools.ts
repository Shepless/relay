import { z } from 'zod';
import type { Session } from '../../shared/contracts/journal';
import { validate } from '../../shared/validate';
import type { Outcome } from '../store/StoreCore';
import type { ReviewLoopInput } from '../review/ReviewLoop';
import type { Orchestrator } from './Orchestrator';

/** A knowledge pack as the tools hand it out (brief, section 12). */
export interface KnowledgePack {
  name: string;
  /** One line: what it covers and when to read it. */
  summary: string;
  text: string;
  hash: string;
  /** False for a pack that is not this agent's own: left out of its first message's list, still readable by name. */
  concerns?: boolean;
}

export interface ToolContext {
  orchestrator: Orchestrator;
  session(id: string): Session | undefined;
  /** The packs that match a session's agent. */
  knowledge(session: Session): KnowledgePack[];
  /** Records that a session was given a pack at a hash; false when it already had it. */
  recordDelivery(sessionId: string, pack: KnowledgePack): boolean;
  /** Keeps a suggestion for the project's knowledge until the user accepts or rejects it. */
  propose(caller: string, input: { kind: 'note' | 'topic'; topic?: string; title?: string; text: string; why?: string }): Outcome<Record<string, unknown>>;
  /** True when the session may coordinate workers of its own (the depth limit). */
  mayCoordinate(session: Session): boolean;
  /** The procedures the runtime runs itself: each returns at once and reports by mail. */
  procedures: {
    reviewLoop(caller: string, input: ReviewLoopInput): Outcome<Record<string, unknown>>;
    specSignoff(caller: string, input: { specPath: string; reviewers: string[] }): Outcome<Record<string, unknown>>;
    consult(caller: string, input: { agent: string; question: string }): Outcome<Record<string, unknown>>;
    check(caller: string, input: { runId: string }): Outcome<Record<string, unknown>>;
    roadmapStatus(caller: string): Outcome<Record<string, unknown>>;
    writeReport(caller: string, input: { title: string; content: string }): Outcome<Record<string, unknown>>;
    taskDone(caller: string, input: { task: number }): Outcome<Record<string, unknown>>;
    evidence(caller: string, input: { check: number; result: 'passed' | 'failed'; what: string; files?: string[] }): Outcome<Record<string, unknown>>;
  };
}

type Reply = Outcome<Record<string, unknown>> | Promise<Outcome<Record<string, unknown>>>;
type Audience = 'coordinator' | 'worker' | 'any';

interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  audience: Audience;
  description: string;
  input: S;
  run(context: ToolContext, caller: string, args: z.infer<S>): Reply;
}

const tool = <S extends z.ZodObject>(definition: Tool<S>): Tool => definition as unknown as Tool;
const id = (what: string) => z.string().min(1).describe(what);

/**
 * The agent-facing tool set (brief, section 9.2). Every tool returns at once with the ids and state
 * the next call needs and one line on what to do next. None waits for another agent's work.
 */
export const TOOLS: readonly Tool[] = [
  tool({
    name: 'run_create',
    audience: 'coordinator',
    description: 'Start a run: a piece of work you will coordinate by giving tasks to other agents. Returns the run id.',
    input: z.object({ objective: z.string().min(1).describe('What the run is to achieve, in a sentence or two.'), specPath: z.string().optional().describe('Path of the spec this run implements, if there is one.') }),
    run: (context, caller, args) => context.orchestrator.runCreate(caller, args),
  }),
  tool({
    name: 'task_create',
    audience: 'coordinator',
    description: 'Add a task to your run. A task is self-contained: the agent that gets it has not seen your conversation, so the spec must say what to change, where, the limits, and what proves it done.',
    input: z.object({
      runId: id('The run.'),
      title: z.string().min(1).describe('A short name for the task.'),
      spec: z.string().min(1).describe('The whole task: target, change, limits, and the evidence that proves it done.'),
      role: z.enum(['build', 'check', 'review', 'other']).optional(),
      dependsOn: z.array(z.string()).optional().describe('Ids of tasks that must be completed first.'),
    }),
    run: (context, caller, args) => context.orchestrator.taskCreate(caller, args),
  }),
  tool({
    name: 'worker_start',
    audience: 'coordinator',
    description: 'Give a ready task to an agent. Returns at once; the agent works on its own and its report arrives later as a message. After starting the workers you need, end your turn.',
    input: z.object({
      taskId: id('The task.'),
      agent: z.string().min(1).describe('The agent to give it to.'),
      worktree: z
        .enum(['run', 'current', 'new'])
        .optional()
        .describe('"run" (default): the run\'s own git worktree, shared by its workers. "new": a worktree for this task alone. "current": your own folder; only when the user asked for that.'),
      sessionId: z.string().optional().describe('For a follow-up: the session of a worker of yours that already knows the work.'),
    }),
    run: (context, caller, args) => context.orchestrator.workerStart(caller, args),
  }),
  tool({
    name: 'worker_stop',
    audience: 'coordinator',
    description: 'Stop a worker of yours. Returns at once.',
    input: z.object({ dispatchId: id('The dispatch to stop.') }),
    run: (context, caller, args) => context.orchestrator.workerStop(caller, args),
  }),
  tool({
    name: 'worker_read',
    audience: 'coordinator',
    description: 'Read what a worker of yours said and did, most recent last.',
    input: z.object({ dispatchId: id('The dispatch.'), limit: z.number().int().min(1).max(100).optional() }),
    run: (context, caller, args) => context.orchestrator.workerRead(caller, args),
  }),
  tool({
    name: 'run_finish',
    audience: 'coordinator',
    description: 'Record your run as finished. Refused while a worker is still working, or (for "completed") while a task is unfinished or failed.',
    input: z.object({ runId: id('The run.'), outcome: z.enum(['completed', 'failed']), summary: z.string().optional() }),
    run: (context, caller, args) => context.orchestrator.runFinish(caller, args),
  }),
  tool({
    name: 'send',
    audience: 'any',
    description: 'Send a message to a worker of yours (by dispatch id) or, if you are a worker, to "coordinator". It starts a new turn for them.',
    input: z.object({ to: z.string().min(1).describe('A dispatch id of one of your workers, or "coordinator".'), subject: z.string().min(1), body: z.string().min(1) }),
    run: (context, caller, args) => context.orchestrator.sendMail(caller, args),
  }),
  tool({
    name: 'reply',
    audience: 'any',
    description: 'Answer a message you received, by its message id.',
    input: z.object({ messageId: id('The message you are answering.'), body: z.string().min(1) }),
    run: (context, caller, args) => context.orchestrator.reply(caller, args),
  }),
  tool({
    name: 'inbox',
    audience: 'any',
    description: 'Your unread messages, including status notes that did not start a turn.',
    input: z.object({}),
    run: (context, caller) => context.orchestrator.inbox(caller),
  }),
  tool({
    name: 'gate_create',
    audience: 'any',
    description: 'Block a task on a decision. A worker\'s gate goes to its coordinator; a coordinator\'s goes to the user. Returns at once.',
    input: z.object({ taskId: id('The task to block.'), question: z.string().min(1), options: z.array(z.string().min(1)).min(2) }),
    run: (context, caller, args) => context.orchestrator.gateCreate(caller, args),
  }),
  tool({
    name: 'gate_resolve',
    audience: 'coordinator',
    description: 'Answer a decision gate one of your workers raised.',
    input: z.object({ gateId: id('The gate.'), resolution: z.string().min(1).describe('One of the gate\'s options.') }),
    run: (context, caller, args) => context.orchestrator.gateResolve(caller, args),
  }),
  tool({
    name: 'review_loop_start',
    audience: 'coordinator',
    description:
      'Have a change built, checked and reviewed. Relay gives the build to the builder, runs the project\'s tests itself when it knows the command for them (your result says whether it does; pass `check` when it does not), gives the result to the reviewers in parallel, and sends findings back to the builder, round after round. Returns at once; you get one message when it ends, with the verdict and the receipt.',
    input: z.object({
      runId: z.string().optional().describe('A run of yours to work in. A new one is made when left out.'),
      title: z.string().min(1),
      spec: z.string().min(1).describe('The whole build task: what to change, where, the limits, and what proves it done.'),
      builder: z.string().min(1).describe('The agent that builds.'),
      reviewers: z.array(z.object({ agent: z.string().min(1), shard: z.string().optional().describe('The part of the change this reviewer looks at, when the review is split.') })).describe('Who reviews. Name at least one; a chat the user set to "quick" builds and tests without them.'),
      maxRounds: z.number().int().min(1).max(10).optional(),
      lanes: z.array(z.string().min(1)).optional().describe('The paths the build may change, as globs.'),
      specPath: z.string().optional(),
      check: z.string().min(1).optional().describe('The command that runs this project\'s tests, from the project folder (for example "node --test calculator/"). Only needed when Relay cannot work it out from the project\'s own files. The user is asked before it is first run.'),
    }),
    run: (context, caller, args) => context.procedures.reviewLoop(caller, args),
  }),
  tool({
    name: 'spec_signoff_start',
    audience: 'coordinator',
    description: 'Have reviewers sign off a spec before it is built. Returns at once; you get one message with the result.',
    input: z.object({ specPath: z.string().min(1).describe('The spec, relative to the project.'), reviewers: z.array(z.string().min(1)).min(1) }),
    run: (context, caller, args) => context.procedures.specSignoff(caller, args),
  }),
  tool({
    name: 'check_start',
    audience: 'coordinator',
    description: 'Have Relay run the project check on a run of yours, as its files are now. Returns at once; the result arrives as a message.',
    input: z.object({ runId: id('The run.') }),
    run: (context, caller, args) => context.procedures.check(caller, args),
  }),
  tool({
    name: 'roadmap_status',
    audience: 'any',
    description: 'The project roadmap: milestones, slices and their derived status, and recent run receipts.',
    input: z.object({}),
    run: (context, caller) => context.procedures.roadmapStatus(caller),
  }),
  tool({
    name: 'write_report',
    audience: 'any',
    description: 'Save a report (markdown) in the project\'s .relay/reports folder, where the user and later runs can find it. Returns its path.',
    input: z.object({ title: z.string().min(1), content: z.string().min(1) }),
    run: (context, caller, args) => context.procedures.writeReport(caller, args),
  }),
  tool({
    name: 'report_done',
    audience: 'worker',
    description: 'Report the end of your task, exactly once, even when you could not do it. Then end your turn.',
    input: z.object({
      taskId: id('Your task id.'),
      dispatchId: id('Your dispatch id.'),
      outcome: z.enum(['succeeded', 'failed']),
      summary: z.string().min(1).describe('What you did, or what stopped you. A few lines.'),
      files: z.array(z.string()).optional().describe('The files you changed.'),
      verdict: z.enum(['approved', 'changes_needed']).optional().describe('For a review task only: your verdict. Put what must change in the summary.'),
    }),
    run: (context, caller, args) => context.orchestrator.reportDone(caller, args),
  }),
  tool({
    name: 'consult',
    audience: 'any',
    description: 'Ask another agent a quick question. It looks and answers; it does no work and changes no file. Returns at once: carry on or end your turn, and the answer arrives as a new message. For work to be done, give a task instead.',
    input: z.object({ agent: z.string().min(1).describe('The agent to ask.'), question: z.string().min(1).describe('The question, with what they need to know to answer it.') }),
    run: (context, caller, args) => context.procedures.consult(caller, args),
  }),
  tool({
    name: 'ask',
    audience: 'worker',
    description: 'Ask your coordinator a question. Returns at once: end your turn, and the answer arrives as a new message.',
    input: z.object({ question: z.string().min(1) }),
    run: (context, caller, args) => context.orchestrator.ask(caller, args),
  }),
  tool({
    name: 'status',
    audience: 'worker',
    description: 'Leave your coordinator a short progress note. It does not interrupt them.',
    input: z.object({ text: z.string().min(1) }),
    run: (context, caller, args) => context.orchestrator.status(caller, args),
  }),
  tool({
    name: 'task_done',
    audience: 'worker',
    description: 'Tick one task of your slice\'s plan as done, by its number in the list you were given. Call it as you finish each task, not all at the end: it is how the user sees how far the slice is.',
    input: z.object({ task: z.number().int().min(1).describe('The task\'s number in the plan\'s list.') }),
    run: (context, caller, args) => context.procedures.taskDone(caller, args),
  }),
  tool({
    name: 'evidence_record',
    audience: 'worker',
    description: 'Record what shows that one check of your slice is met, or that it is not: a test you ran, what you saw in the running product, a file that shows it. One call per thing shown. The user reads these under the slice\'s Evidence; they do not replace your report.',
    input: z.object({
      check: z.number().int().min(1).describe('The check\'s number in the plan\'s Acceptance list.'),
      result: z.enum(['passed', 'failed']),
      what: z.string().min(10).max(400).describe('What you did and what it showed, in one or two plain sentences.'),
      files: z.array(z.string()).max(5).optional().describe('Up to five files that show it (a test file, a screenshot), as paths from the project\'s top folder.'),
    }),
    run: (context, caller, args) => context.procedures.evidence(caller, args),
  }),
  tool({
    name: 'ask_user',
    audience: 'any',
    description: 'Ask the user a question, shown as a card in the chat. Returns at once: end your turn, and their answer arrives as a new message. Never wait in a loop.',
    input: z.object({ question: z.string().min(1), options: z.array(z.string().min(1)).optional().describe('Choices to offer. Leave out for a free-text answer.') }),
    run: (context, caller, args) => context.orchestrator.askUser(caller, args),
  }),
  tool({
    name: 'propose_note',
    audience: 'any',
    description: 'Suggest a note for one of this project\'s knowledge packs: something lasting you learned that the next agent should know (a rule, a pitfall, a decision and its reason). The user accepts or rejects it; nothing is written until they do. Returns at once.',
    input: z.object({ pack: z.string().min(1).describe('The pack the note belongs to, by name.'), note: z.string().min(10).max(1200).describe('The note, in one or two plain sentences that stand on their own.'), why: z.string().max(400).optional().describe('Why it is worth keeping.') }),
    run: (context, caller, args) => {
      const session = context.session(caller);
      const names = session ? context.knowledge(session).map((candidate) => candidate.name) : [];
      if (!names.includes(args.pack)) {
        return { ok: false, reason: 'not_found', detail: `there is no pack named ${args.pack}. Packs: ${names.join(', ') || 'none'}. To suggest a new one, use propose_knowledge.` };
      }
      return context.propose(caller, { kind: 'note', topic: args.pack, text: args.note, why: args.why });
    },
  }),
  tool({
    name: 'propose_knowledge',
    audience: 'any',
    description: 'Suggest a new knowledge pack for this project, for a subject that keeps coming up and that no pack covers. The user accepts or rejects it; nothing is created until they do. Returns at once.',
    input: z.object({ title: z.string().min(2).max(80).describe('What to call it.'), covers: z.string().min(10).max(400).describe('One line on what it would cover, so agents know when it applies.'), why: z.string().max(400).optional().describe('Why it is needed.') }),
    run: (context, caller, args) => context.propose(caller, { kind: 'topic', title: args.title, text: args.covers, why: args.why }),
  }),
  tool({
    name: 'knowledge_get',
    audience: 'any',
    description: 'Read one of this project\'s knowledge packs in full. Your first message listed the packs that concern you.',
    input: z.object({ pack: z.string().min(1).describe('The pack\'s name.'), again: z.boolean().optional().describe('True if you were given this pack before and no longer have it.') }),
    run: (context, caller, args) => {
      const session = context.session(caller);
      const pack = session && context.knowledge(session).find((candidate) => candidate.name === args.pack);
      if (!session || !pack) {
        const names = session ? context.knowledge(session).map((candidate) => candidate.name) : [];
        return { ok: false, reason: 'not_found', detail: `there is no pack named ${args.pack}. Packs: ${names.join(', ') || 'none'}` };
      }
      // Sent once per content: a pack this session already has is not sent again unless it says it lost it
      const fresh = context.recordDelivery(caller, pack);
      if (!fresh && !args.again) {
        return { ok: true, value: { pack: pack.name, hash: pack.hash, unchanged: true, next: 'You were already given this pack and it has not changed. Call again with again: true only if you no longer have it.' } };
      }
      return { ok: true, value: { pack: pack.name, hash: pack.hash, text: pack.text } };
    },
  }),
];

/** The tools a session may see: a worker gets the worker tools, and the coordinator tools only while the depth limit allows. */
export function toolsFor(context: ToolContext, caller: string): Tool[] {
  const session = context.session(caller);
  if (!session) {
    return [];
  }
  const worker = session.dispatchId !== null;
  return TOOLS.filter((candidate) => candidate.audience === 'any' || (candidate.audience === 'worker' ? worker : context.mayCoordinate(session)));
}

export function describeTools(context: ToolContext, caller: string): { name: string; description: string; inputSchema: unknown }[] {
  return toolsFor(context, caller).map((candidate) => ({ name: candidate.name, description: candidate.description, inputSchema: z.toJSONSchema(candidate.input) }));
}

/** Runs one tool for a caller. The result is short text for the agent; a refusal says why and what to do. */
/** The tools that start work or change the job: closed to an agent that was only asked to look and answer. */
const LOOK_ONLY_REFUSED = new Set(['run_create', 'task_create', 'worker_start', 'worker_stop', 'run_finish', 'review_loop_start', 'spec_signoff_start', 'check_start', 'consult', 'gate_create', 'gate_resolve', 'write_report', 'propose_note', 'propose_knowledge']);

export async function callTool(context: ToolContext, caller: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  const found = toolsFor(context, caller).find((candidate) => candidate.name === name);
  if (!found) {
    return { text: `Refused: you have no tool named ${name}.`, isError: true };
  }
  // An agent asked only to look and answer (a consult, a spec's reviewer) cannot start work through others
  if (context.session(caller)?.runner?.lookOnly && LOOK_ONLY_REFUSED.has(name)) {
    return { text: `Refused: you were asked to look and answer, so you cannot use ${name}. Say in your report what you found.`, isError: true };
  }
  const checked = validate(found.input, args ?? {});
  if (!checked.ok) {
    return { text: `Refused: the arguments are not valid (${checked.issues.join('; ')}).`, isError: true };
  }
  const reply = await found.run(context, caller, checked.value);
  return reply.ok ? { text: JSON.stringify(reply.value), isError: false } : { text: `Refused: ${reply.detail}`, isError: true };
}
