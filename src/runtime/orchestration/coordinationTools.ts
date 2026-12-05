import { z } from 'zod';
import { id, tool, type Tool } from './toolBase';

/** The tools that coordinate a run: runs, tasks, workers, messages, gates and the check. */
export const COORDINATION_TOOLS: readonly Tool[] = [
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
    description: 'Record your run as finished. Refused while a worker is still working, or (for "completed") while a task is unfinished or failed. A slice\'s job is closed by Relay when the slice is merged, not by you.',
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
    name: 'check_start',
    audience: 'coordinator',
    description: 'Have Relay run the project check on a run of yours, as its files are now. Returns at once; the result arrives as a message.',
    input: z.object({ runId: id('The run.') }),
    run: (context, caller, args) => context.procedures.check(caller, args),
  }),
];
