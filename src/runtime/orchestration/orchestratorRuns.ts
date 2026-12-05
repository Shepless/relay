import type { SessionRoute } from '../sessions/SessionManager';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { TASK_TRANSITIONS, isTerminal } from '../store/transitions';
import type { Run, TaskRole } from '../../shared/contracts/orchestration';
import type { Tier } from '../review/risk';
import type { WorktreeChoice } from '../worktrees/RunFolders';
import type { CoreStep, OrchestratorHost, Reply, TaskEvent } from './orchestratorTypes';

/** Runs and tasks, moved out of `Orchestrator`: each takes the orchestrator as its first parameter. */

/** For a runtime procedure: one task given to one agent, on the run's behalf. Returns the event that ends it. */
export function startTask(host: OrchestratorHost, run: Run, input: { title: string; spec: string; role: TaskRole; agent: string; sessionId?: string; worktree?: WorktreeChoice; differFromSession?: string; secondOpinion?: boolean; /** The size of the check a review is part of: its effort follows it (D.7). */ tier?: Tier; /** The review round (1 = initial check, 2+ = re-check of prior findings). */ round?: number; route?: SessionRoute; /** The agent may look and answer, not change files, whatever it is usually allowed. */ lookOnly?: boolean; /** The agent may change files, even one that usually only looks (knowledge upkeep writes the topic's files). */ mayChange?: boolean; /** Folders outside its working folder it may work in too (a knowledge topic kept in Relay's records). */ folders?: string[]; /** Part of merging the job's work itself (settling a clash), so not held back while that is under way. */ whileMerging?: boolean; /** A step of the new core's pipeline (`CoreStep`): how its end is known, and the name it is found again by. */ core?: CoreStep }): Outcome<{ taskId: string; dispatchId: string; ended: Promise<TaskEvent> }> {
  const caller = run.coordinatorSessionId;
  const created = taskCreate(host, caller, { runId: run.id, title: input.title, spec: input.spec, role: input.role });
  if (!created.ok) {
    return created;
  }
  const taskId = created.value.taskId as string;
  // A task that must only look is never given to a chat that may change files: a new chat is opened for it
  const reuse = input.sessionId && input.lookOnly && !host.deps.journal.getSession(input.sessionId)?.runner?.lookOnly ? undefined : input.sessionId;
  const ended = host.observe(taskId);
  if (input.differFromSession || input.tier || input.round || input.route || input.lookOnly || input.mayChange || input.folders?.length || input.core) {
    const options = { differFromSession: input.differFromSession, secondOpinion: input.secondOpinion, tier: input.tier, round: input.round, route: input.route, lookOnly: input.lookOnly, mayChange: input.mayChange, folders: input.folders, core: input.core };
    host.rivals.set(taskId, options);
    // (kept with the task too: one restarted after the window closed is started the same way)
    host.deps.store.setTaskOptions(taskId, JSON.parse(JSON.stringify(options)) as Record<string, unknown>);
  }
  const started = host.workerStart(caller, { taskId, agent: input.agent, sessionId: reuse, worktree: input.worktree, byRelay: true, whileMerging: input.whileMerging });
  if (!started.ok) {
    host.observers.delete(taskId);
    host.rivals.delete(taskId);
    host.deps.store.setTaskState(taskId, 'failed', { result: { reason: 'not_started' } });
    return started;
  }
  return ok({ taskId, dispatchId: started.value.dispatchId as string, ended });
}

/**
 * A task that only looks and answers (research, a diagnosis, a design question): whoever does it may not change
 * files, and works in its coordinator's own folder. In a chat that is not building a slice, every task is one: a
 * change to the project is a slice (stage 2, docs/plans/relay-app.md B.1).
 */
export function lookOnlyTask(host: OrchestratorHost, taskId: string): void {
  const options = { ...((host.deps.store.taskOptions(taskId) as Record<string, unknown> | undefined) ?? {}), lookOnly: true };
  host.rivals.set(taskId, options);
  host.deps.store.setTaskOptions(taskId, options);
}

/** For a runtime procedure: its one message to the coordinator, when it ends. */
export function notifyCoordinator(host: OrchestratorHost, run: Run, coordinatorSessionId: string, mail: { subject: string; body: string; payload: Record<string, unknown> }): void {
  const copy = inItsCopy(host, run);
  host.send({ runId: run.id, from: 'relay', to: coordinatorSessionId, type: 'worker_done', ...mail, body: copy ? `${mail.body}\n${copy}` : mail.body });
}

/**
 * For the coordinator, when a job's work is in its own copy of the project: where it is, and that it
 * reaches the project only by being added (Relay does it, or the user from Home), never by copying.
 * Copying it as well puts the same files in the project twice.
 */
export function inItsCopy(host: OrchestratorHost, run: Run): string {
  const copy = run.worktreeId ? host.deps.worktrees?.get(run.worktreeId) : undefined;
  return copy?.state === 'ready'
    ? `The work is in the job's own copy of the project (${copy.path}). It reaches the project only when it is added, and Relay does that: a checked build of a slice is merged by itself, and anything written under .relay/ (a plan, knowledge) goes to the project's own .relay/ by itself, which Relay keeps committed. Do not tell the user to add either. Only other code, built outside the roadmap, waits for the user: once this job is at rest it is listed under Needs you on Relay's Home, to add or throw away. Do not copy files from the copy into the project yourself.`
    : '';
}

export function runCreate(host: OrchestratorHost, caller: string, input: { objective: string; specPath?: string }): Reply {
  const session = host.deps.journal.getSession(caller);
  if (!session) {
    return refuse('not_found', `session ${caller} does not exist`);
  }
  if (host.depthOf(session) >= host.limits.maxDepth) {
    return refuse('conflict', `workers may not start runs of their own at this depth (limit ${host.limits.maxDepth}); do the work yourself or report back`);
  }
  // (one job per slice: a slice already being built in another job is not started a second time, whatever form its path is given in)
  if (input.specPath) {
    const key = sliceKey(input.specPath);
    // (another job of it that is really at work: its chat working, or a build of it running. A job of a failed
    // build that was left open is no bar to starting it again)
    const atWork = (run: { id: string; coordinatorSessionId: string }) => ['working', 'starting'].includes(host.deps.journal.getSession(run.coordinatorSessionId)?.state ?? '') || host.deps.store.listLoops(run.id).some((loop) => loop.state === 'running');
    const other = host.deps.store.listRuns().find((run) => run.state === 'active' && run.specPath && sliceKey(run.specPath) === key && run.coordinatorSessionId !== caller && atWork(run));
    if (other) {
      return refuse('conflict', `that slice is already being built in another job (${other.id}); it is not started a second time`);
    }
  }
  const run = host.deps.store.createRun({ objective: input.objective, coordinatorSessionId: caller, specPath: input.specPath, worktreeId: session.worktreeId });
  host.deps.log.info('run.created', { runId: run.id, coordinator: caller });
  return ok({ runId: run.id, state: run.state, next: 'Create tasks with task_create, then start workers with worker_start.' });
}

export function taskCreate(host: OrchestratorHost, caller: string, input: { runId: string; title: string; spec: string; role?: TaskRole; dependsOn?: string[] }): Reply {
  const run = host.activeRunOf(caller, input.runId);
  if (!run.ok) {
    return run;
  }
  const known = new Set(host.deps.store.listTasks(input.runId).map((task) => task.id));
  const unknown = (input.dependsOn ?? []).filter((id) => !known.has(id));
  if (unknown.length) {
    return refuse('conflict', `unknown tasks in dependsOn: ${unknown.join(', ')}`);
  }
  const task = host.deps.store.createTask({ runId: input.runId, title: input.title, spec: input.spec, role: input.role ?? 'other', dependsOn: input.dependsOn });
  host.readyTasks(input.runId);
  const state = host.deps.store.getTask(task.id)?.state;
  return ok({ taskId: task.id, state, next: state === 'ready' ? 'Start it with worker_start.' : 'It becomes ready when the tasks it depends on are completed.' });
}

/** Marks the run finished. Refused while a task is unfinished or a worker is still on one. */
export function runFinish(host: OrchestratorHost, caller: string, input: { runId: string; outcome: 'completed' | 'failed'; summary?: string }): Reply {
  const run = host.activeRunOf(caller, input.runId);
  if (!run.ok) {
    return run;
  }
  // A slice's job is Relay's to close, once the slice's work is merged: until then the owner may still ask for
  // changes, which go back to the same job. Closing it here would leave that with nowhere to go
  if (run.value.specPath && host.deps.store.landedAt(input.runId) === null) {
    host.deps.log.info('run.finish_kept_open', { runId: input.runId });
    return ok({ runId: input.runId, state: run.value.state, next: "This is a slice's job: Relay closes it by itself once the slice's work is merged, so the user can still ask for changes on it. There is nothing to close; tell the user where the slice stands." });
  }
  const tasks = host.deps.store.listTasks(input.runId);
  const open = tasks.filter((task) => !isTerminal(TASK_TRANSITIONS, task.state) && task.state !== 'failed');
  const active = host.activeDispatches(input.runId);
  if (active.length || (input.outcome === 'completed' && open.length)) {
    return refuse(
      'conflict',
      `the run is not finished: ${active.length} worker${active.length === 1 ? ' is' : 's are'} still working, ${open.length} task${open.length === 1 ? ' is' : 's are'} not completed. Wait for their reports, or stop them first.`,
    );
  }
  if (input.outcome === 'completed' && tasks.some((task) => task.state === 'failed')) {
    return refuse('conflict', 'a task of this run failed; a run with a failed task cannot be recorded as completed. Retry the task or finish the run as failed.');
  }
  host.deps.store.setRunState(input.runId, input.outcome);
  host.deps.log.info('run.finished', { runId: input.runId, outcome: input.outcome });
  return ok({ runId: input.runId, state: input.outcome });
}

/** Whether the team has an agent of this name. */
export function hasAgent(host: OrchestratorHost, agent: string): boolean {
  return host.deps.agents().some((candidate) => candidate.name === agent);
}

/**
 * Whether the agent in a chat may give work to another agent: its file's `handoffs` says who.
 * An agent with no file may ask anyone.
 */
export function mayGive(host: OrchestratorHost, caller: string, agent: string): Outcome<true> {
  const from = host.deps.agents().find((candidate) => candidate.name === host.deps.journal.getSession(caller)?.agentName);
  if (!from?.handoffs || from.handoffs.includes(agent)) {
    return ok(true);
  }
  return refuse('conflict', `${from.name} may not give work to ${agent}. ${from.handoffs.length ? `It may give work to: ${from.handoffs.join(', ')}.` : 'It gives work to nobody: do the work yourself, or tell the user who should do it.'}`);
}

/** How many tries a build, check and review started from this chat gets: its agent's `max-rounds`, or 3. */
export function triesFor(host: OrchestratorHost, caller: string): number {
  return host.deps.agents().find((candidate) => candidate.name === host.deps.journal.getSession(caller)?.agentName)?.maxRounds ?? 3;
}

/** A slice's plan path in one form, however it was given (absolute, relative, records folder or project): from its milestones/ part on. */
function sliceKey(specPath: string): string {
  const path = specPath.replace(/\\/g, '/');
  const at = path.lastIndexOf('milestones/');
  return at >= 0 ? path.slice(at) : path;
}
