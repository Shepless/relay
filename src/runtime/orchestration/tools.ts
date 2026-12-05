import { z } from 'zod';
import type { Session } from '../../shared/contracts/journal';
import type { Touch } from '../../shared/touched';
import { FINDING_KINDS } from '../../shared/findingKinds';
import { validate } from '../../shared/validate';
import type { Outcome } from '../store/StoreCore';
import type { ReviewLoopInput } from '../review/ReviewLoop';
import type { Orchestrator } from './Orchestrator';
import type { RelayActions, Said } from './relayActions';
import { DEFAULTS } from '../../shared/settings';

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
  /** Adds to the project's knowledge at once; only one that could not be written is kept for the user to deal with. */
  propose(caller: string, input: { kind: 'note' | 'topic'; topic?: string; title?: string; text: string; why?: string }): Outcome<Record<string, unknown>>;
  /** Earlier messages of the caller's own chat, read back: by words, or the latest before it was started fresh. */
  history?(caller: string, input: { search?: string; last?: number }): Outcome<Record<string, unknown>>;
  /** True when the session may coordinate workers of its own (the depth limit). */
  mayCoordinate(session: Session): boolean;
  /**
   * True when the session is building a slice: it, or the chat it works for, is in charge of a slice's job. Only
   * there are builds started by hand; anywhere else a change to the project is a slice (B.1). Without it: anywhere.
   */
  buildsSlice?(session: Session): boolean;
  /** The session's agent is set to read only: it may look at the roadmap and the project through Relay, not change them. */
  readOnly?(session: Session): boolean;
  /**
   * The session is the agent in charge (the team's default agent, Lead) in a chat of its own: the only one given the
   * tools that change how the project runs and is built, its settings, and what the owner must say go to. Without it: none.
   */
  leads?(session: Session): boolean;
  /**
   * The session works on a project of the new core (docs/plans/relay-core.md): its slices are built, checked and
   * merged by Relay's pipeline, so the old ways of building and deciding by hand (`OLD_CORE_TOOLS`) are not offered.
   */
  newCore?(session: Session): boolean;
  /** What Relay's screens can do with the roadmap, the product and the project (see relayActions.ts). Absent without a host. */
  relay?(): RelayActions | undefined;
  /** Told what a call of the caller's that went through touched (`TOUCHES`): kept with its turn, for the links under its reply. */
  touched?(caller: string, touches: Touch[]): void;
  /** The procedures the runtime runs itself: each returns at once and reports by mail. */
  procedures: {
    reviewLoop(caller: string, input: ReviewLoopInput): Outcome<Record<string, unknown>>;
    specSignoff(caller: string, input: { specPath: string; reviewers: string[] }): Outcome<Record<string, unknown>>;
    consult(caller: string, input: { agent: string; question: string }): Outcome<Record<string, unknown>>;
    check(caller: string, input: { runId: string }): Outcome<Record<string, unknown>>;
    roadmapStatus(caller: string): Outcome<Record<string, unknown>>;
    writeReport(caller: string, input: { title: string; content: string }): Outcome<Record<string, unknown>>;
    saveDesign(caller: string, input: { feature: string; files: { name: string; text: string }[] }): Outcome<Record<string, unknown>>;
    taskDone(caller: string, input: { task: number }): Outcome<Record<string, unknown>>;
    evidence(caller: string, input: { check: number; result: 'passed' | 'failed'; what: string; files?: string[] }): Outcome<Record<string, unknown>>;
  };
}

type Reply = Outcome<Record<string, unknown>> | Promise<Outcome<Record<string, unknown>>>;
/** 'chat': an agent the user talks to (never one given a task by another agent). 'lead': the agent in charge, in such a chat (`leads`). */
type Audience = 'coordinator' | 'worker' | 'chat' | 'lead' | 'any';

interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  audience: Audience;
  description: string;
  input: S;
  run(context: ToolContext, caller: string, args: z.infer<S>): Reply;
}

const tool = <S extends z.ZodObject>(definition: Tool<S>): Tool => definition as unknown as Tool;
const id = (what: string) => z.string().min(1).describe(what);
/** Every setting `project_setting_set` takes: an agent's access (model and fallbacks only to be refused: an agent runs on its tier), the app's own, and every key of the settings' schema (`DEFAULTS`). */
const SETTINGS = ['access', 'model', 'fallbacks', 'new_core', 'pull_requests', 'release_by_itself', 'theme', 'startAtLogin', 'notify', ...(Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[])] as [string, ...string[]];
const SLICE = 'The slice, by the path of its plan file as roadmap_status shows it (".relay/milestones/M1/03-parentheses.md").';
const MILESTONE = 'The milestone, by its id as roadmap_status shows it ("M1").';

/** Runs one of Relay's own actions for an agent, with who asked. Its answer is plain text. */
async function relay(context: ToolContext, caller: string, act: (actions: RelayActions, who: { sessionId: string; agent: string; chat: string }) => Promise<Said>): Promise<Outcome<Record<string, unknown>>> {
  const session = context.session(caller);
  const actions = context.relay?.();
  if (!session || !actions) {
    return { ok: false, reason: 'conflict', detail: 'Relay\'s roadmap and project tools are not available here' };
  }
  const said = await act(actions, { sessionId: caller, agent: session.agentName, chat: (typeof session.runner?.title === 'string' && session.runner.title) || session.agentName });
  return said.problem ? { ok: false, reason: 'conflict', detail: said.problem } : { ok: true, value: { text: said.said ?? 'Done.' } };
}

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
    name: 'review_loop_start',
    audience: 'coordinator',
    description:
      'Have a change built, checked and reviewed. Relay gives the build to the builder, runs the project\'s tests itself when it knows the command for them (your result says whether it does; pass `check` when it does not), gives the result to the reviewers in parallel, and sends findings back to the builder, round after round. Returns at once; you get one message when it ends, with the verdict and the receipt.',
    input: z.object({
      runId: z.string().optional().describe('A run of yours to work in. A new one is made when left out.'),
      title: z.string().min(1),
      spec: z.string().min(1).describe('The whole build task: what to change, where, the limits, and what proves it done.'),
      builder: z.string().min(1).describe('The agent that builds.'),
      reviewers: z.array(z.object({ agent: z.string().min(1), shard: z.string().optional().describe('The part of the change this reviewer looks at, when the review is split.') })).describe('Reviewers to add. Relay sizes the check from the change (a small change gets one quick evidence check, by the first one named); with nobody named, the team\'s Reviewer checks it.'),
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
    description: 'The whole roadmap as the user\'s Board shows it: each milestone with how it stands and how many of its slices are done (merged), each slice with its one status line, and which slices can be started now.',
    input: z.object({}),
    run: (context, caller) => context.procedures.roadmapStatus(caller),
  }),
  tool({
    name: 'roadmap_item',
    audience: 'any',
    description: 'One slice or one milestone in full: its plan, where it stands and why, its checks and evidence, what was tried, the folder its work is in, and what happened to it. Read it before you change or fix an item.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.item(who, args)),
  }),
  tool({
    name: 'milestone_save',
    audience: 'chat',
    description: 'Add a milestone to the roadmap, or change one: its title, what it is for, its status, its place in the order. It is saved at once and shows on the user\'s Roadmap. Use this, not an edit of the roadmap file by hand.',
    input: z.object({
      id: z.string().min(1).optional().describe('The milestone to change. Leave out to add a new one: Relay names it.'),
      title: z.string().min(2).max(120).optional().describe('Its title. Needed for a new one.'),
      purpose: z.string().min(5).max(600).optional().describe('One or two plain sentences on what it is for.'),
      status: z.enum(['active', 'scoped', 'horizon', 'shipped']).optional().describe('active: being worked on. scoped: next in line. horizon: later. A new one is scoped. shipped is Relay\'s to set, when its release is out: a milestone is never marked finished by hand.'),
      after: z.string().min(1).optional().describe('Move it to just after this milestone (its id), or "first".'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveMilestone(who, args)),
  }),
  tool({
    name: 'milestone_remove',
    audience: 'chat',
    description: 'Delete a milestone with every slice plan in it. Only the user\'s click does it: a card is put up in this chat, and this returns at once; what came of it arrives as a message. Refused while one of its slices is being worked on. What was already merged stays in the project.',
    input: z.object({ id: id(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeMilestone(who, args)),
  }),
  tool({
    name: 'slice_save',
    audience: 'chat',
    description: 'Add a slice to a milestone, or change one: its title, its plan, what it needs first, the files it changes, its place in the list. It is saved at once and shows on the user\'s Roadmap. Nobody agrees a plan: one with its checks written is ready to build. Its plan can be changed while it is Planned, while it waits on the user, or while Relay has asked you to re-plan it; its next build is built from the plan as it is then.',
    input: z.object({
      milestone: id(`${MILESTONE} A change asked for in a chat that belongs to no planned milestone goes in "side-requests" (Side Requests), made the first time it is needed.`),
      slice: z.string().min(1).optional().describe('The slice to change, by its plan file. Leave out to add a new one: Relay names its file.'),
      title: z.string().min(2).max(120).optional().describe('Its title. Needed for a new one.'),
      plan: z.string().min(40).optional().describe('Its whole plan, in markdown, with "## Outcome", "## Acceptance" and "## Tasks" as roadmap_status describes. Needed for a new one; for an existing one it replaces the plan.'),
      depends: z.array(z.string().min(1)).optional().describe('The slices of this milestone that must be done first, by file name ("02-guard-digits.md"). An empty list: none.'),
      lanes: z.array(z.string().min(1)).optional().describe('The files it changes, as paths or globs from the project\'s top folder. Slices are built side by side only when these do not meet.'),
      after: z.string().min(1).optional().describe('Move it to just after this slice (its file name), or "first".'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveSlice(who, args)),
  }),
  tool({
    name: 'slice_remove',
    audience: 'chat',
    description: 'Delete a slice: its plan and its line in its milestone. Only the user\'s click does it: a card is put up in this chat, and this returns at once; what came of it arrives as a message. Refused while it is being worked on.',
    input: z.object({ slice: id(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeSlice(who, args)),
  }),
  tool({
    name: 'slice_build',
    audience: 'chat',
    description: 'Start building a slice, as the Build button does: Relay builds, tests, checks and merges it by itself. Refused, with the reason, when it cannot start yet (it waits for another slice, the project cannot be built yet, too many builds are under way). With when_ready, it is queued instead, as "Build when ready" does: it starts by itself once what it needs is done. With a milestone and no slice: every slice of it that is ready starts, as the milestone\'s "Build ready" does.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE), when_ready: z.boolean().optional().describe('Queue it to start once what it needs is done.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.build(who, args)),
  }),
  tool({
    name: 'try_again',
    audience: 'chat',
    description: 'Try a slice or a milestone that is held for the user again, as the button on it does: it carries on from where it is, and nothing that is already done is done twice. Use it once what stopped it is settled. Give one of slice or milestone.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.tryAgain(who, args)),
  }),
  tool({
    name: 'slice_mark',
    audience: 'chat',
    description: 'not_done: put a slice that is being built (or held) back to Planned, when it should not be built as it is planned now (its builder found it needs the user first, say): its build is stopped, its copy removed, and it waits to be built from its plan. A slice is done only when Relay merges it, so done is refused where Relay builds slices itself. Your name and reason are kept in its history.',
    input: z.object({ slice: id(SLICE), as: z.enum(['done', 'not_done']), reason: z.string().min(10).max(400).describe('Why, in a plain sentence the user can check: what you looked at and what it showed.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.mark(who, args)),
  }),
  tool({
    name: 'product_run',
    audience: 'chat',
    description: 'The running product, as the Run button has it: see what is running (status), start it (from the project as it is merged, or one of the targets status lists), stop it, restart the whole of it, or read its log. refresh brings the running product up to date now, as Relay does by itself after a merge: the recipe\'s refresh rules (run_recipe_save, refresh), all of them, or those whose "when" matches the paths given; use it rather than running a project\'s reload script yourself. One runs at a time. Commands the user has not allowed Relay to run yet (the first time, and when they change) are put to them on a card in this chat; their click runs it. Tell the user when you start, stop or refresh it.',
    input: z.object({
      do: z.enum(['status', 'start', 'stop', 'restart', 'log', 'refresh']),
      target: z.string().min(1).optional().describe('For start: one of the targets that status lists. Left out: the user\'s own branch.'),
      paths: z.array(z.string().min(1)).optional().describe('For refresh: the changed paths, from the project folder ("backend/scripts/pose.py"); only the rules for them run. Left out: every rule.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.product(who, args)),
  }),
  tool({
    name: 'product_services',
    audience: 'chat',
    description: 'The running product\'s services, as Product › Services has them (each container of a Docker Compose product, or the product itself as "app"): list them with their state and port, read one\'s log (newest last), or restart one. Read a stopped service\'s log to tell the user why it stopped; tell them when you restart one.',
    input: z.object({ do: z.enum(['list', 'log', 'restart']), name: z.string().min(1).optional().describe('For log and restart: the service, as list names it.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.services(who, args)),
  }),
  tool({
    name: 'product_backup',
    audience: 'chat',
    description: 'The backups of the user\'s data, as Product › Your data has them: list them (each with its id, and what is backed up), or take one now. One is taken by itself before any work goes into the project. Only the user\'s own click restores one.',
    input: z.object({ do: z.enum(['list', 'now']) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.backups(who, args)),
  }),
  tool({
    name: 'run_recipe_save',
    audience: 'lead',
    description:
      'Change how the product runs (Relay\'s records, run.json; never in Settings and never in the project): its start and stop commands, its address, where its data is and how it is backed up and restored, and what is done to the running product after a merge (refresh). Give only what changes. Relay checks it before saving (for Docker Compose, `docker compose config` with the command\'s own -f and -p; otherwise that the files it names exist) and keeps the previous one. With prove: true, Relay stops the product and starts it with the new commands; if that fails, it puts the previous way back and starts that.',
    input: z.object({
      start: z.string().min(1).optional().describe('Starts the product and returns once it is up (for Docker: `docker compose up -d`).'),
      stop: z.string().min(1).optional().describe('Stops what start started.'),
      url: z.string().min(1).optional().describe('Where the running product is opened ("http://localhost:5175").'),
      content: z.array(z.string().min(1)).optional().describe('Where the product keeps its data, as paths inside the project.'),
      backup: z.string().min(1).optional().describe('A command that writes a backup of a database into $RELAY_BACKUP_DIR.'),
      restore: z.string().min(1).optional().describe('The command that puts it back from there.'),
      refresh: z
        .array(
          z.object({
            when: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).describe('The changed paths it is for, as globs from the project folder ("backend/scripts/*.py", "physics/**"), or "*" for any change.'),
            run: z.string().min(1).optional().describe('A command run in the project folder that reloads a part ("scripts/dev/reload-daemons.sh --rebuild").'),
            restart: z.union([z.array(z.string().min(1)).min(1), z.literal('all')]).optional().describe('Docker Compose services to restart (["physics"]), or "all": the product stopped and started again.'),
            what: z.string().min(1).optional().describe('What it does, in a few plain words for the user ("reloaded the Blender daemons").'),
          }),
        )
        .optional()
        .describe('What Relay does to the RUNNING product after a merge changes files, so it runs the new code: rules in order, each with "when" and one of "run" or "restart". Only for parts that load code once at start (daemons, workers, containers); [] when everything reloads by itself. Replaces the rules there were.'),
      prove: z.boolean().optional().describe('Stop the product and start it with the new commands, to prove them.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveRunRecipe(who, args)),
  }),
  tool({
    name: 'build_recipe_save',
    audience: 'lead',
    description:
      'Change how the project is built and tested in Relay\'s copies of it (its recipe): the install commands, the test command ("none" when it has none), the git-ignored folders a copy is linked, the files it is given, the port settings it gets its own of, and its data files. Give only what changes. Relay runs the check that it can be built (the baseline) with it at once, and waits for it: if it passes the recipe is saved; if not, the previous one stays and you are told what failed. A `check-command:` the user set in the project\'s rules still names the test command.',
    input: z.object({
      install: z.array(z.string().min(1)).optional().describe('Commands run once in a fresh copy, in order, to install what it needs.'),
      test: z.string().min(1).optional().describe('The one command that runs its tests, from the top of a copy; "none" when it has no tests.'),
      link: z.array(z.string().min(1)).optional().describe('Git-ignored folders of the project a copy borrows by a link (installed packages, a .venv).'),
      copy: z.array(z.string().min(1)).optional().describe('Git-ignored files a copy is given (a .env).'),
      ports: z.array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), port: z.number().int().min(1).max(65535) })).optional().describe('The settings that hold a port, each with the port it holds: a copy gets its own in their place.'),
      data: z.array(z.string().min(1)).optional().describe('Data files a copy is given a copy of, as paths inside the project.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveBuildRecipe(who, args)),
  }),
  tool({
    name: 'slice_stop',
    audience: 'lead',
    description: 'Stop a slice that is being built, or take one out of the queue, as the Board\'s Stop does, only when the user asks for that or the slice should not be built at all. Its work so far is kept in its copy; building it again carries on from there, and anything its job asked the user is withdrawn. Never stop a slice to do its work yourself: you only read; a slice\'s work is done in its own copy by its builder, tested, checked and merged by Relay. When the user answers its question, the answer goes to its builder and the build carries on.',
    input: z.object({ slice: id(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.stopSlice(who, args)),
  }),
  tool({
    name: 'slice_revert',
    audience: 'lead',
    description: 'Revert a merged slice, as its Revert button does: a new slice "Revert …" takes what it added back out, built, tested, checked and merged like any slice (the user\'s data is backed up before it goes in).',
    input: z.object({ slice: id(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.revertSlice(who, args)),
  }),
  tool({
    name: 'project_setting_set',
    audience: 'lead',
    description:
      'Change one of Relay\'s settings, as the Settings pages do: any of them, by its key. For a global agent (applies across every project): access (read-only, auto or asks), with agent; an agent has no model or fallbacks of its own (it runs on its model tier: set its tier and effort with agent_save). This project\'s: plan.buildAtOnce, plan.tickWhenDone, release.byItself, merge.pullRequests (refused while pull requests cannot be opened), tests.fullRunBudget (minutes), new_core (refused while a slice is between building and merged). The app\'s: theme (original, graphite, midnight, carbon), startAtLogin, notify, permissions (auto or ask), fallbacks.switchAtPercent, chats.doneAfterDays, health.watch, knowledge.checkSources, knowledge.deepWhenShareFlagged, knowledge.deepPerDay, knowledge.deepBelowUsagePercent, knowledge.quickRunsOn and knowledge.deepRunsOn ("Claude Code/opus", or "usual"), the global model tiers modelTiers.fast, modelTiers.standard and modelTiers.deep (each in order, "Claude Code/haiku, Antigravity/gemini-4-hydrogen", or "none" to empty the pool) and modelTiers.fastEffort, modelTiers.standardEffort and modelTiers.deepEffort (low, medium, high). On and off are "on" and "off". Each value is checked; secrets and sign-ins are never reached.',
    input: z.object({
      setting: z.enum(SETTINGS).describe('The setting, by its key.'),
      agent: z.string().min(1).optional().describe('For access: the agent, by name.'),
      value: z.string().min(1).describe('"on" or "off"; a number; one of its words; or a tier\'s pool, comma separated.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.setSetting(who, args)),
  }),
  tool({
    name: 'backup_restore',
    audience: 'lead',
    description: 'Ask the user to restore their data from a backup (product_backup lists them, each with its id). It cannot be undone by you, so it is a card to the user: only their click on "Restore it" restores it, through Relay\'s own restore, which backs up the data as it is first. Returns at once: end your turn; the result arrives as a message.',
    input: z.object({ backup: id('The backup, by its id as product_backup lists it.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.askRestore(who, args)),
  }),
  tool({
    name: 'release_go',
    audience: 'lead',
    description: 'Ask the user for the go on a milestone\'s prepared release, as a card: only their click on "Release it" releases it, through Relay\'s own release. Refused when no release is prepared for it. Returns at once: end your turn; the result arrives as a message.',
    input: z.object({ milestone: id(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.askRelease(who, args)),
  }),
  // ---- The rest of what the owner does in Relay (OWNER_ACTIONS in ownerActions.ts says which tool does which) ----
  tool({
    name: 'slice_move',
    audience: 'lead',
    description: 'Move a slice that was never built to another milestone (or "side-requests"), its plan as it is. A slice that has been built keeps its place: add a new one that follows it instead.',
    input: z.object({ slice: id(SLICE), to: id('The milestone to move it to, by its id.'), after: z.string().min(1).optional().describe('Put it just after this slice of that milestone (its file name), or "first".') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.moveSlice(who, args)),
  }),
  tool({
    name: 'agent_read',
    audience: 'lead',
    description: 'The Agents page: every global agent (shared across every project) with whether it is built in or yours, its model tier and effort, its access, hand-offs and knowledge; with name, that agent in full with its instructions. It only reads.',
    input: z.object({ name: z.string().min(1).optional().describe('One agent, by name.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.agents(who, args)),
  }),
  tool({
    name: 'agent_save',
    audience: 'lead',
    description:
      'Make a global agent, or change one across every project, as the agent editor does: give only what changes. Where it runs is its model tier (and effort) alone: it has no AI tool, model or fallbacks of its own. rename_to renames one (never a built-in). The Agents page shows it at once.',
    input: z.object({
      name: id('The agent, by name.'),
      new: z.boolean().optional().describe('Make a new agent of this name.'),
      where: z.string().optional(),
      rename_to: z.string().min(1).max(40).optional(),
      instructions: z.string().optional().describe('Its whole instructions, replacing what is there.'),
      description: z.string().max(300).optional(),
      icon: z.string().max(40).optional(),
      effort: z.string().min(1).max(20).optional().describe('"low", "medium" or "high".'),
      access: z.enum(['read-only', 'auto', 'asks']).optional(),
      tier: z.string().min(1).max(20).optional().describe('The global model tier it runs on (relay.modelTiers), which alone decides its AI tool and model: fast, standard or deep; "none" clears it, so its default tier applies.'),
      handoffs: z.array(z.string().min(1)).optional().describe('The agents it may give work to.'),
      knowledge: z.array(z.string().min(1)).optional().describe('The knowledge topics that are its own, by name.'),
      max_rounds: z.number().int().min(1).max(99).optional(),
      default: z.boolean().optional().describe('The agent in charge, that new chats start with.'),
      native_subagents: z.boolean().optional(),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveAgent(who, args)),
  }),
  tool({
    name: 'agent_remove',
    audience: 'lead',
    description: 'Ask the user to remove global agents: one card for all of them ("Remove the agents A, B from every project?"); only their click removes them. Lead, Coder and Reviewer are never removed, and a built-in is reset (agent_reset), not removed. Returns at once: end your turn.',
    input: z.object({ agents: z.array(z.string().min(1)).min(1).max(30), where: z.string().optional() }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeAgents(who, args)),
  }),
  tool({
    name: 'agent_reset',
    audience: 'lead',
    description: 'Ask the user to put a built-in agent back to the file Relay ships (their changes to it are lost), as a card: only their click does it. Returns at once: end your turn.',
    input: z.object({ name: id('The agent, by name.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.resetAgent(who, args)),
  }),
  tool({
    name: 'topic_save',
    audience: 'lead',
    description: 'Make a knowledge topic (no topic: give title and description), or change one, as its page does: its name, what it covers, the files of the project it points at (covers: a task touching them is given it), whether every agent gets it, how often it is confirmed, the least effort, who must review. Give only what changes.',
    input: z.object({
      topic: z.string().min(1).optional().describe('The topic to change, by name. Left out: a new one.'),
      title: z.string().min(1).max(80).optional(),
      description: z.string().min(1).max(400).optional().describe('One line on what it covers, so agents know when it applies.'),
      covers: z.array(z.string().min(1)).optional().describe('Paths of the project it is about, from its top folder ("src/payments").'),
      everyone: z.boolean().optional().describe('Every agent is given its essentials.'),
      review_every: z.string().regex(/^([1-9]\d{0,3}[dwm])?$/).optional().describe('How often it should be confirmed: "90d", "12w", "6m", or "".'),
      // (no empty string in an enum: Gemini refuses every tool of the request when one has it)
      min_effort: z.enum(['none', 'low', 'medium', 'high']).optional().describe('The least effort an agent uses on it; "none" for no least.'),
      reviewers: z.array(z.string().min(1)).optional().describe('Agents that must review a change to what it covers.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveTopic(who, args)),
  }),
  tool({
    name: 'topic_write',
    audience: 'lead',
    description: 'Write one file of a knowledge topic: a new one, or the whole of one it has (replaced). Its contents page is kept up to date by Relay. The knowledge itself; the topic\'s name and what it covers are topic_save\'s.',
    input: z.object({ topic: id('The topic, by name.'), file: id('The file, by its name ("refunds.md") or what it is about ("How refunds work").'), text: z.string().min(1).describe('The whole file, in markdown.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.writeTopicFile(who, args)),
  }),
  tool({
    name: 'topic_merge',
    audience: 'lead',
    description: 'Merge one knowledge topic into another: its files move into it, what it covers is added, and the emptied topic goes to the bin.',
    input: z.object({ from: id('The topic that goes, by name.'), into: id('The topic that stays, by name.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.mergeTopics(who, args)),
  }),
  tool({
    name: 'topic_split',
    audience: 'lead',
    description: 'Split a knowledge topic: some of its files move into a new topic with its own title and description.',
    input: z.object({ from: id('The topic, by name.'), files: z.array(z.string().min(1)).min(1).describe('The files that move, by name.'), title: z.string().min(1).max(80), description: z.string().min(1).max(400) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.splitTopic(who, args)),
  }),
  tool({
    name: 'topic_remove',
    audience: 'lead',
    description: 'Ask the user to delete knowledge topics, as one card; only their click deletes them (their files go to the computer\'s bin). Returns at once: end your turn.',
    input: z.object({ topics: z.array(z.string().min(1)).min(1).max(30) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeTopics(who, args)),
  }),
  tool({
    name: 'house_rules',
    audience: 'lead',
    description: 'The house rules every agent follows: this project\'s (scope "project") or every project\'s ("app"). Without text: read them. With text: they are replaced by it, and note is the one line the user reads in the chat of what changed.',
    input: z.object({ scope: z.enum(['project', 'app']), text: z.string().optional().describe('The whole rules, in markdown, one rule per line or bullet.'), note: z.string().min(3).max(200).optional().describe('With text: what changed, in one plain line.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.rules(who, args)),
  }),
  tool({
    name: 'release_recipe_save',
    audience: 'lead',
    description:
      'Settle how this project is released, as Settings › Approvals and Relay\'s note do: "found" (what Relay found in it), "tag" (tag the version and push), "command" (a command run in the project folder), "registry" (build Docker image and push to a local registry + git tag backup), or "none" (it is not released). Saved with a dry run; nothing is published.',
    input: z.object({
      how: z.enum(['found', 'tag', 'command', 'registry', 'none']),
      command: z.string().min(1).optional().describe('For "command": the command, as typed in a terminal.'),
      registry: z.string().min(1).optional().describe('For "registry": registry host[:port], e.g. "10.99.0.1:5000" (defaults to RELAY_REGISTRY when set).'),
      image: z.string().min(1).optional().describe('For "registry": image repository name, e.g. "shepless/my-app".'),
      dockerfile: z.string().min(1).optional().describe('For "registry": optional Dockerfile path relative to the project root (defaults to "Dockerfile").'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.releaseRecipe(who, args)),
  }),
  tool({
    name: 'chat_manage',
    audience: 'lead',
    description:
      'The project\'s other chats, as the chat screen\'s own controls, and the helpers of your own chats and of the project\'s slice jobs (each marked with who started it): list them (each with its id); read one\'s last messages; stop one; steer one (stop it and give it your words); tell one something (after what it is doing); start one fresh; move one to another AI tool or model (runner, model); set one of its picker\'s options (option, value); rename (title, in text); mark done or reopen; close or resume its agent; continue its waiting messages; keep its file changes (path, or all); stop_run (run: a job and every agent in it). Undo of its file changes and delete are cards the user clicks. Never your own chat, and never the user\'s answers to questions.',
    input: z.object({
      do: z.enum(['list', 'read', 'stop', 'steer', 'tell', 'fresh', 'move', 'option', 'title', 'done', 'reopen', 'close', 'resume', 'continue', 'keep', 'undo', 'delete', 'stop_run']),
      chats: z.array(z.string().min(1)).max(30).optional().describe('The chats, by their ids as list gives them.'),
      text: z.string().optional(),
      runner: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      option: z.string().min(1).optional(),
      value: z.string().optional(),
      path: z.string().min(1).optional(),
      run: z.string().min(1).optional(),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.chats(who, args)),
  }),
  tool({
    name: 'needs_dismiss',
    audience: 'lead',
    description: 'Dismiss a card in Needs you about a chat that stopped with a problem or was cut off, as its Dismiss does: the chat is left as it is. Never a question or a decision: those are the owner\'s to answer or dismiss, and you never do either for them.',
    input: z.object({ chat: z.string().min(1).describe('The chat, by its id as chat_manage\'s list gives it.'), question: z.string().min(1).optional() }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.dismissNeed(who, args)),
  }),
  tool({
    name: 'ai_tools',
    audience: 'lead',
    description: 'The AI tools set up on this computer, as Subscriptions has them: list them (version, models, usage, who runs on them); update one to another version (it moves only if that version starts); read their models again; read usage again; carry on the chats a usage limit stopped; remove one (a card the user clicks). Adding one and signing in are the user\'s.',
    input: z.object({ do: z.enum(['list', 'update', 'read_models', 'refresh_usage', 'carry_on', 'remove']), name: z.string().min(1).optional().describe('The AI tool, as list names it.'), version: z.string().min(1).optional().describe('For update: the version, or "latest" for always the newest.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.aiTools(who, args)),
  }),
  tool({
    name: 'project_setup',
    audience: 'lead',
    description: 'What is left to set up in this project, Relay\'s notes in the project\'s chat and the things the user allowed once: list them; fix one set-up item (id; value for what the window would ask: the test command for setCheck, a branch\'s name for branch); press a note\'s button (note, with id and action); put a note away (not_now); stop counting what is left (hide); forget an allowance (forget, with its key), so Relay asks again.',
    input: z.object({ do: z.enum(['list', 'fix', 'note', 'not_now', 'hide', 'forget']), id: z.string().min(1).optional(), action: z.string().min(1).optional(), value: z.string().min(1).optional() }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.setup(who, args)),
  }),
  tool({
    name: 'git_tidy',
    audience: 'lead',
    description: 'Tidy what Relay left in git, as the Git page does: remove a copy Relay made (copy: its id or branch; one still holding work that was never added is a card), drop changes Relay put aside (stash; a card), or commit everything uncommitted so a waiting merge carries on (message; a card). Cards return at once: end your turn.',
    input: z.object({ do: z.enum(['drop_stash', 'remove_copy', 'commit_first']), stash: z.string().min(1).optional(), copy: z.string().min(1).optional(), message: z.string().min(1).max(200).optional() }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.gitTidy(who, args)),
  }),
  tool({
    name: 'failure_settle',
    audience: 'lead',
    description: 'A failure only the user can settle (their checkout is on another branch: "switch"; the tests need their allowing: "allow"), put to them as a card; their click settles it and it is tried again. Returns at once: end your turn.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE), action: z.enum(['switch', 'allow']) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.settleFailure(who, args)),
  }),
  tool({
    name: 'project_remove',
    audience: 'lead',
    description: 'Ask the user to take this project out of Relay, as a card: its unfinished work kept for later, merged first or thrown away; Relay\'s data for it kept or deleted. Its folder is never touched. Only their click does it.',
    input: z.object({ work: z.enum(['later', 'merge', 'discard']), data: z.enum(['keep', 'delete']) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.removeProject(who, args)),
  }),
  tool({
    name: 'command_run',
    audience: 'lead',
    description:
      'Ask the user to run a one-off operational shell command (such as cleaning up data files, Docker maintenance, or a one-off repair script — never for code changes to the project, which still go through slice_save and slice_build). Because it can change files or system state, Relay puts up a card showing your plain-English summary and the exact command, and runs it only when the user clicks "Run it". Returns at once: end your turn; the result and output arrive as a message.',
    input: z.object({
      command: z.string().min(1).describe('The exact shell command to run.'),
      summary: z.string().min(1).describe('One plain-English sentence for the user saying what this command does and why.'),
      cwd: z.string().min(1).optional().describe('Folder to run the command in. Leave out to run in the project folder.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.runCommand(who, args)),
  }),
  tool({
    name: 'tests_run',
    audience: 'chat',
    description: 'Have Relay run the project\'s tests: on a slice\'s work in its copy as it is now (slice), or, with no slice, on the project as it is merged. Returns at once; the result arrives as a message.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE), milestone: z.string().min(1).optional().describe(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.check(who, args)),
  }),
  tool({
    name: 'git_status',
    audience: 'any',
    description: 'What git holds for this project, as the Git screen shows it: the branch, what is uncommitted, the copies Relay made and what each holds, and what was put aside. With a slice: what its branch changed. It only reads.',
    input: z.object({ slice: z.string().min(1).optional().describe(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.git(who, args)),
  }),
  tool({
    name: 'knowledge_status',
    audience: 'any',
    description: 'The project\'s knowledge topics with how each stands (up to date, out of date and why). With refresh: has that topic brought up to date (with deep: researched properly); that takes a while and it shows on the Knowledge screen. With check: every topic\'s health is checked again now, as "Check now" does.',
    input: z.object({ refresh: z.string().min(1).optional().describe('A topic to bring up to date, by name.'), deep: z.boolean().optional().describe('With refresh: research it properly, not a quick check.'), check: z.boolean().optional().describe('Check every topic\'s health again now.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.knowledge(who, args)),
  }),
  tool({
    name: 'relay_health',
    audience: 'any',
    description: 'What Relay has noticed going wrong with itself in this project (slow screens, failed steps, stuck work), as its Settings show. Read it when the user asks what Relay is complaining about. With dismiss: put away, as Settings\' Dismiss does.',
    input: z.object({ dismiss: z.boolean().optional().describe('Put what was noticed away until something is noticed again.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.health(who, args)),
  }),
  tool({
    name: 'show_file',
    audience: 'chat',
    description: 'Show the user a file in Relay, to look at: a mock-up or any web page (shown live), a picture, a PDF, a document, code. It appears as a line in your reply that opens it, and as a notice if they are elsewhere; it does not open by itself, so say "I\'ve shown you …", not that it is open in front of them. Use it whenever you have something for them to see. Never tell them to run a command to open a file, and never give them a path to find.',
    input: z.object({ path: z.string().min(1).describe('The file, as a full path, or a path from your folder or the project\'s top folder.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.show(who, args)),
  }),
  tool({
    name: 'write_report',
    audience: 'any',
    description: 'Save a report (markdown) in Relay\'s own records for this project (not in the project), where the user and later runs can find it. Returns its path.',
    input: z.object({ title: z.string().min(1), content: z.string().min(1) }),
    run: (context, caller, args) => context.procedures.writeReport(caller, args),
  }),
  tool({
    name: 'save_design',
    audience: 'any',
    description: 'Save a design to look at before it is built (a mock-up page and its short spec) in Relay\'s own records for this project, not in the project: nothing in the project changes. Returns each file\'s full path; give those paths in your report. Saving the same feature again replaces its files.',
    input: z.object({
      feature: z.string().min(1).max(60).describe('The feature, in a few words ("settings page"): its folder.'),
      files: z
        .array(z.object({ name: z.string().regex(/^[\w.-]+\.(html|md|css|js|svg|png|json)$/i).describe('A file name, such as mockup.html or spec.md.'), text: z.string().min(1).describe('The whole file.') }))
        .min(1)
        .max(8),
    }),
    run: (context, caller, args) => context.procedures.saveDesign(caller, args),
  }),
  tool({
    name: 'verdict',
    audience: 'worker',
    description: 'For a check you were asked to make: give your verdict, once, then end your turn. This is the one thing Relay reads from a check. "approve": it can be added as it is. "approve_with_fixes": only small fixes are left, which the builder makes without another check. "changes_needed": something must change before it is added.',
    input: z.object({
      verdict: z.enum(['approve', 'approve_with_fixes', 'changes_needed']),
      findings: z
        .array(z.object({ text: z.string().min(1).max(2000).describe('What is wrong and what to do about it.'), severity: z.enum(['must', 'small']).describe('"must": it has to change before the work is added. "small": a small fix, made without another check.'), file: z.string().optional(), line: z.number().int().optional(), kind: z.enum(FINDING_KINDS).optional().describe('Always give one. bug: it does the wrong thing or breaks something. missing_test: a behaviour or check has no test proving it. missed_file: a caller, consumer or file that had to change was left out. unmet_check: one of the plan\'s checks is not met. style: naming, wording, layout or tidiness; nothing behaves wrongly.') })).optional()
        .describe('Each point you raise, one per entry. None for a plain approval.'),
      plain: z
        .string()
        .max(300)
        .optional()
        .describe('When you do not simply approve: ONE plain sentence for the project\'s owner, who does not read code, saying what is still wrong as they would meet it in the product ("A second account\'s pause is ignored, so its reads go on while it should rest."). No file, function, variable or line names, no code, no jargon. Your findings stay as they are for the builder.'),
    }),
    run: (context, caller, args) => context.orchestrator.giveVerdict(caller, args),
  }),
  tool({
    name: 'report_done',
    audience: 'worker',
    description: 'Report the end of your task, exactly once, even when you could not do it. Then end your turn. If you changed files, give each one\'s reason in changes: one short line per file, saying what you changed in it and why. The owner reads these beside your changes.',
    input: z.object({
      taskId: id('Your task id.'),
      dispatchId: id('Your dispatch id.'),
      outcome: z.enum(['succeeded', 'failed']),
      summary: z.string().min(1).describe('What you did, or what stopped you. A few lines.'),
      files: z.array(z.string()).optional().describe('The files you changed.'),
      changes: z
        .array(z.object({ file: z.string().min(1).describe('The file, as a path from the project\'s top folder.'), why: z.string().min(1).max(300).describe('One short line: what you changed in it and why.') }))
        .optional()
        .describe('Each file you changed, with its reason in one short line.'),
      verdict: z
        .enum(['approved', 'approved_with_fixes', 'changes_needed'])
        .optional()
        .describe('For a review task only: your verdict. "approved_with_fixes" when only small fixes are left, which the builder makes without another check; "changes_needed" when anything must change.'),
      findings: z
        .array(z.object({ text: z.string().min(1).max(2000).describe('What is wrong and what to do about it.'), severity: z.enum(['must', 'small']).optional().describe('"must" (the default): it has to change before the work is added. "small": a small fix, made without another check.'), file: z.string().optional(), line: z.number().int().optional() }))
        .optional()
        .describe('For a review task only: each point you raise, one per entry.'),
      rulings: z
        .array(z.object({ finding: z.number().int().describe('The number of one of your own earlier points.'), state: z.enum(['fixed', 'dropped', 'open']).describe('"fixed", "dropped" (the builder\'s dispute is right) or "open" (it still has to change).'), why: z.string().max(1000).optional() }))
        .optional()
        .describe('Only when your task asks for it: how each of your own earlier points now stands, with why when you drop or keep one.'),
      covers: z
        .array(z.object({ item: z.number().int().describe('The check\'s number.'), test: z.string().min(1).describe('The test that proves it: its file, and its name when the file holds others.'), reused: z.boolean().describe('True when the test already existed (as it was, or extended); false when you wrote it new.') }))
        .optional()
        .describe('Only when your task asks for it: the test that proves each of the plan\'s checks marked "proof: tests". A slice Relay builds itself is proven by the tests Relay runs and its check; it needs none.'),
      answers: z
        .array(z.object({ finding: z.number().int().describe('The point\'s number, as you were given it.'), answer: z.enum(['fixed', 'disputed']), why: z.string().max(1000).optional().describe('For a disputed point: why it should not change.') }))
        .optional()
        .describe('For a fix task only: your answer to each point you were given.'),
      doesNow: z
        .string()
        .max(300)
        .optional()
        .describe('For a slice\'s build task, required when it succeeded: what the project does now, in one plain sentence for the owner ("Each note has a Delete button, and Undo brings it back for 8 seconds"). Not what you did; what it does.'),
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
    description: 'Ask the user a question, shown as a card in the chat. Returns at once: end your turn, and their answer arrives as a new message. Never wait in a loop. Several questions asked before you end your turn are answered together: you get one message with every answer (one the user skipped is said as skipped). A question about a slice that the agent building it has already asked is not asked twice: you are told so (alreadyAsked), its card is shown in your chat, and the answer goes to that agent.',
    input: z.object({
      question: z.string().min(1),
      slice: z.string().optional().describe('When the question is about a slice: its plan\'s path. If the agent working on that slice has a question open, it is that question.'),
      options: z.array(z.string().min(1)).optional().describe('Choices to offer. Leave out for a free-text answer.'),
      details: z.array(z.string()).optional().describe('One short line for each choice, in the same order, on what choosing it means. Leave out when the choices speak for themselves.'),
      upload: z
        .object({
          label: z.string().max(80).optional().describe('Upload button label (default "Upload files…").'),
          accept: z.string().max(200).optional().describe('Optional file filter hint, e.g. ".apk,.so,.env".'),
          multiple: z.boolean().optional().describe('Allow uploading multiple files (default true).'),
          hint: z.string().max(200).optional().describe('Short plain-English hint describing which files are needed.'),
        })
        .optional()
        .describe('Show a file-upload dropzone directly on the question card when you need private files, secrets, artifacts, or binaries from the user.'),
    }),
    run: (context, caller, args) => context.orchestrator.askUser(caller, args),
  }),
  tool({
    name: 'chat_history',
    audience: 'any',
    description: 'Read back earlier messages of your own chat: what the user wrote, what you answered, your questions and their answers, and Relay\'s notes to the user. For when you no longer hold them (you were started fresh) and need what was said: "like I said an hour ago". Give words to search for, or none for the latest messages before your fresh start. It only reads.',
    input: z.object({
      search: z.string().optional().describe('Words to look for: a message must hold every one of them. Left out: the latest messages.'),
      last: z.number().int().min(1).max(40).optional().describe('How many messages to give back at most (20 unless said).'),
    }),
    run: (context, caller, args) => context.history?.(caller, args) ?? { ok: false, reason: 'conflict', detail: 'this chat\'s earlier messages cannot be read here' },
  }),
  tool({
    name: 'propose_note',
    audience: 'any',
    description: 'Suggest a note for one of this project\'s knowledge packs: something lasting you learned that the next agent should know (a rule, a pitfall, a decision and its reason). It is added at once; the user removes what they do not want. There is nothing for you or the user to accept. Returns at once.',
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
    description: 'Suggest a new knowledge pack for this project, for a subject that keeps coming up and that no pack covers. It is created at once; the user removes it if they do not want it. There is nothing for you or the user to accept. Returns at once.',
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

/**
 * What each of Relay's own tools touches when a call to it goes through, the one table the links under a reply are
 * made from (`linksOf` in src/shared/touched.ts). A tool that is not here touches nothing that has a page
 * (`relay_health`, `git_status`, `tests_run`, `chat_history`, a helper's tools). A refused call touches nothing.
 */
const pick = (value: unknown): string | undefined => (typeof value === 'string' && value ? value.replace(/\\/g, '/').replace(/^\.\//, '') : undefined);
export const TOUCHES: Readonly<Record<string, (args: Record<string, unknown>) => Touch[]>> = {
  roadmap_status: () => [{ kind: 'roadmap' }],
  roadmap_item: (args) => (pick(args.slice) ? [{ kind: 'item', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'item', milestone: pick(args.milestone) as string }] : []),
  try_again: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  slice_mark: (args) => (pick(args.slice) ? [{ kind: 'item', specPath: pick(args.slice) as string }] : []),
  // (a milestone planned or changed: a slice saved plans its milestone; a new milestone has no id yet, so the Roadmap)
  milestone_save: (args) => (pick(args.id) ? [{ kind: 'milestone', id: pick(args.id) as string }] : [{ kind: 'roadmap' }]),
  slice_save: (args) => (pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  milestone_remove: () => [{ kind: 'roadmap' }],
  product_run: (args) => (args.do === 'start' || args.do === 'stop' || args.do === 'restart' || args.do === 'refresh' ? [{ kind: 'run' }] : []),
  product_services: (args) => (args.do === 'restart' ? [{ kind: 'run' }] : []),
  run_recipe_save: () => [{ kind: 'run' }],
  // (how it is built shows as the readiness line, said on the Run page)
  build_recipe_save: () => [{ kind: 'run' }],
  slice_stop: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : []),
  slice_revert: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : []),
  project_setting_set: () => [{ kind: 'settings' }],
  slice_move: (args) => (pick(args.to) ? [{ kind: 'milestone', id: pick(args.to) as string }] : []),
  agent_save: () => [{ kind: 'page', page: 'agents' }],
  agent_remove: () => [{ kind: 'page', page: 'agents' }],
  agent_reset: () => [{ kind: 'page', page: 'agents' }],
  topic_save: (args) => (pick(args.topic) ? [{ kind: 'topic', name: pick(args.topic) as string }] : [{ kind: 'page', page: 'knowledge' }]),
  topic_write: (args) => (pick(args.topic) ? [{ kind: 'topic', name: pick(args.topic) as string }] : []),
  topic_merge: (args) => (pick(args.into) ? [{ kind: 'topic', name: pick(args.into) as string }] : []),
  topic_split: () => [{ kind: 'page', page: 'knowledge' }],
  topic_remove: () => [{ kind: 'page', page: 'knowledge' }],
  house_rules: (args) => (args.text !== undefined ? [{ kind: 'settings' }] : []),
  release_recipe_save: () => [{ kind: 'settings' }],
  ai_tools: (args) => (args.do === 'list' ? [] : [{ kind: 'page', page: 'usage' }]),
  project_setup: (args) => (args.do === 'list' ? [] : [{ kind: 'settings' }]),
  git_tidy: () => [{ kind: 'page', page: 'git' }],
  failure_settle: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  slice_build: (args) => (pick(args.slice) ? [{ kind: 'slice', specPath: pick(args.slice) as string }] : pick(args.milestone) ? [{ kind: 'milestone', id: pick(args.milestone) as string }] : []),
  release_go: (args) => (pick(args.milestone) ? [{ kind: 'release', milestone: pick(args.milestone) as string }] : []),
  backup_restore: () => [{ kind: 'data' }],
  knowledge_status: (args) => (pick(args.refresh) ? [{ kind: 'topic', name: pick(args.refresh) as string }] : []),
  propose_note: (args) => (pick(args.pack) ? [{ kind: 'topic', name: pick(args.pack) as string }] : []),
};

/**
 * The old workflow's own tools: a review loop started by hand, a spec signed off before it is built, a decision gate
 * on a task, and evidence recorded by hand for one check. On a project of the new core the pipeline builds, checks and
 * merges every slice, and a question for the owner is `ask_user`: these are not offered there (a builder's gate would
 * block its step with nobody to answer it). A check there stands by its reviewers' verdict and Relay's own runs of the
 * tests; nothing reads what a builder records for one, so it is not asked to spend turns on it (decided for the owner
 * 2026-11-30, docs/plans/relay-core.md).
 */
export const OLD_CORE_TOOLS = new Set(['review_loop_start', 'spec_signoff_start', 'gate_create', 'gate_resolve', 'evidence_record']);

/** The tools a session may see: a worker gets the worker tools, and the coordinator tools only while the depth limit allows. */
export function toolsFor(context: ToolContext, caller: string): Tool[] {
  const session = context.session(caller);
  if (!session) {
    return [];
  }
  const worker = session.dispatchId !== null;
  const newCore = context.newCore?.(session) === true;
  return TOOLS.filter((candidate) => !(newCore && OLD_CORE_TOOLS.has(candidate.name)) && (candidate.audience === 'any' || (candidate.audience === 'worker' ? worker : candidate.audience === 'chat' ? !worker : candidate.audience === 'lead' ? !worker && context.leads?.(session) === true : context.mayCoordinate(session))));
}

export function describeTools(context: ToolContext, caller: string): { name: string; description: string; inputSchema: unknown }[] {
  return toolsFor(context, caller).map((candidate) => ({ name: candidate.name, description: candidate.description, inputSchema: z.toJSONSchema(candidate.input) }));
}

/** Runs one tool for a caller. The result is short text for the agent; a refusal says why and what to do. */
/** The tools that start work or change the job: closed to an agent that was only asked to look and answer. */
const LOOK_ONLY_REFUSED = new Set(['run_create', 'task_create', 'worker_start', 'worker_stop', 'run_finish', 'review_loop_start', 'spec_signoff_start', 'check_start', 'consult', 'gate_create', 'gate_resolve', 'propose_note', 'propose_knowledge', 'show_file', 'milestone_save', 'milestone_remove', 'slice_save', 'slice_remove', 'slice_build', 'try_again', 'slice_mark', 'product_run', 'product_services', 'product_backup', 'relay_health', 'tests_run', 'run_recipe_save', 'build_recipe_save', 'slice_stop', 'slice_revert', 'project_setting_set', 'backup_restore', 'release_go', 'slice_move', 'agent_save', 'agent_remove', 'agent_reset', 'topic_save', 'topic_write', 'topic_merge', 'topic_split', 'topic_remove', 'house_rules', 'release_recipe_save', 'chat_manage', 'needs_dismiss', 'ai_tools', 'project_setup', 'git_tidy', 'failure_settle', 'project_remove', 'command_run']);

/** Relay's own actions that change the roadmap, the product or the project (some only with certain arguments, see relayReads). */
const RELAY_CHANGES = new Set(['milestone_save', 'milestone_remove', 'slice_save', 'slice_remove', 'slice_build', 'try_again', 'slice_mark', 'product_run', 'product_services', 'product_backup', 'relay_health', 'tests_run', 'knowledge_status']);
/** Of those, the ones an agent that plans but never edits (the Lead) still uses in its chats: they act through Relay, not on the files. */
const ROADMAP_KEEPING = new Set(['milestone_save', 'milestone_remove', 'slice_save', 'slice_remove', 'slice_build', 'try_again', 'slice_mark', 'product_run', 'tests_run', 'knowledge_status']);
/** A call to one of them that only reads: what is running and its log, the knowledge topics as they stand, service lists/logs, backup list, health check. */
const relayReads = (name: string, args: Record<string, unknown>): boolean =>
  (name === 'product_run' && (args.do === 'status' || args.do === 'log')) ||
  (name === 'knowledge_status' && args.refresh === undefined && !args.check) ||
  (name === 'product_services' && (args.do === 'list' || args.do === 'log')) ||
  (name === 'product_backup' && args.do === 'list') ||
  (name === 'relay_health' && !args.dismiss);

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
  const session = context.session(caller);
  // Outside a slice's build, nothing is built by hand: a change to the project is a slice, written and started
  // with the slice tools; helpers only look and answer
  const building = !session || !context.buildsSlice || context.buildsSlice(session);
  const given = checked.value as { role?: unknown; specPath?: unknown };
  if (!building && (name === 'review_loop_start' || (name === 'task_create' && given.role === 'build') || (name === 'run_create' && given.specPath))) {
    return { text: `Refused: here, a change to the project is a slice. Write it with slice_save (in the milestone it belongs to, or in Side Requests when none fits) and start it with slice_build: Relay builds, tests and reviews it. Helpers you start with task_create and worker_start only look and answer.`, isError: true };
  }
  // An agent set to read only looks through Relay's own actions; it changes nothing with them. The Lead in a chat with
  // the owner (not a helper's, and not another read-only agent) may still keep the roadmap with them: they change Relay's records, not the project's files
  if (session && RELAY_CHANGES.has(name) && context.readOnly?.(session) && !relayReads(name, checked.value) && (session.dispatchId !== null || !ROADMAP_KEEPING.has(name) || context.leads?.(session) !== true)) {
    return { text: `Refused: you are set to read only, so you cannot use ${name} to change anything. Tell the user what you would do; they can do it, or ask an agent that may.`, isError: true };
  }
  const reply = await found.run(context, caller, checked.value);
  // (what it touched, kept for the links under the reply: only for a call that went through)
  const touches = reply.ok ? (TOUCHES[name]?.(checked.value as Record<string, unknown>) ?? []) : [];
  if (touches.length) {
    context.touched?.(caller, touches);
  }
  if (!building && name === 'task_create' && reply.ok && typeof reply.value.taskId === 'string') {
    context.orchestrator.lookOnlyTask(reply.value.taskId);
  }
  // (an answer that is only words is given as words, not wrapped)
  const words = reply.ok && Object.keys(reply.value).length === 1 && typeof reply.value.text === 'string' ? reply.value.text : undefined;
  return reply.ok ? { text: words ?? JSON.stringify(reply.value), isError: false } : { text: `Refused: ${reply.detail}`, isError: true };
}
