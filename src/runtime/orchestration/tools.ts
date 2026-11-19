import { z } from 'zod';
import type { Session } from '../../shared/contracts/journal';
import { validate } from '../../shared/validate';
import type { Outcome } from '../store/StoreCore';
import type { Orchestrator } from './Orchestrator';

/** A knowledge pack as the tools hand it out (brief, section 12). */
export interface KnowledgePack {
  name: string;
  /** One line: what it covers and when to read it. */
  summary: string;
  text: string;
  hash: string;
}

export interface ToolContext {
  orchestrator: Orchestrator;
  session(id: string): Session | undefined;
  /** The packs that match a session's agent. */
  knowledge(session: Session): KnowledgePack[];
  /** Records that a session was given a pack at a hash; false when it already had it. */
  recordDelivery(sessionId: string, pack: KnowledgePack): boolean;
  /** True when the session may coordinate workers of its own (the depth limit). */
  mayCoordinate(session: Session): boolean;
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
    name: 'report_done',
    audience: 'worker',
    description: 'Report the end of your task, exactly once, even when you could not do it. Then end your turn.',
    input: z.object({
      taskId: id('Your task id.'),
      dispatchId: id('Your dispatch id.'),
      outcome: z.enum(['succeeded', 'failed']),
      summary: z.string().min(1).describe('What you did, or what stopped you. A few lines.'),
      files: z.array(z.string()).optional().describe('The files you changed.'),
    }),
    run: (context, caller, args) => context.orchestrator.reportDone(caller, args),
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
    name: 'ask_user',
    audience: 'any',
    description: 'Ask the user a question, shown as a card in the chat. Returns at once: end your turn, and their answer arrives as a new message. Never wait in a loop.',
    input: z.object({ question: z.string().min(1), options: z.array(z.string().min(1)).optional().describe('Choices to offer. Leave out for a free-text answer.') }),
    run: (context, caller, args) => context.orchestrator.askUser(caller, args),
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
export async function callTool(context: ToolContext, caller: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  const found = toolsFor(context, caller).find((candidate) => candidate.name === name);
  if (!found) {
    return { text: `Refused: you have no tool named ${name}.`, isError: true };
  }
  const checked = validate(found.input, args ?? {});
  if (!checked.ok) {
    return { text: `Refused: the arguments are not valid (${checked.issues.join('; ')}).`, isError: true };
  }
  const reply = await found.run(context, caller, checked.value);
  return reply.ok ? { text: JSON.stringify(reply.value), isError: false } : { text: `Refused: ${reply.detail}`, isError: true };
}
