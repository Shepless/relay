import type { Dispatch, DispatchOutcome, DispatchState, Run, RunState, Task, TaskRole, TaskState } from '../../shared/contracts/orchestration';
import { ok, refuse, type Outcome } from './StoreCore';
import { DISPATCH_TRANSITIONS, RUN_TRANSITIONS, TASK_TRANSITIONS, isTerminal } from './transitions';
import { DISPATCH_COLUMNS, type Json, type OrchestrationStoreHost } from './orchestrationRows';

// Runs

export function createRun(host: OrchestrationStoreHost, input: { id?: string; objective: string; coordinatorSessionId: string; specPath?: string | null; worktreeId?: string | null }): Run {
  return host.core.transaction(() => {
    const id = input.id ?? host.core.ids.next();
    const now = host.core.clock.now();
    host.core.run(
      `INSERT INTO runs (id, objective, coordinator_session_id, spec_path, worktree_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      id,
      input.objective,
      input.coordinatorSessionId,
      input.specPath ?? null,
      input.worktreeId ?? null,
      now,
      now,
    );
    host.core.emit({ table: 'runs', op: 'insert', id, runId: id });
    return host.getRun(id) as Run;
  });
}

/** Records the worktree made for a run. */
export function setRunWorktree(host: OrchestrationStoreHost, id: string, worktreeId: string): void {
  host.core.transaction(() => {
    if (host.core.run('UPDATE runs SET worktree_id = ?, updated_at = ? WHERE id = ?', worktreeId, host.core.clock.now(), id).changes) {
      host.core.emit({ table: 'runs', op: 'update', id, runId: id });
    }
  });
}

export function setRunState(host: OrchestrationStoreHost, id: string, to: RunState): Outcome<Run> {
  const now = host.core.clock.now();
  return host.core.move({
    table: 'runs',
    id,
    to,
    map: RUN_TRANSITIONS,
    read: (key) => host.getRun(key),
    set: isTerminal(RUN_TRANSITIONS, to) ? { updated_at: now, ended_at: now } : { updated_at: now },
    event: (run) => ({ id: run.id, runId: run.id }),
  });
}

/** The job's work is in the project: recorded, and the job is completed. */
export function markLanded(host: OrchestrationStoreHost, runId: string): void {
  host.core.transaction(() => {
    host.core.run('UPDATE runs SET landing_json = NULL, landed_at = ? WHERE id = ?', host.core.clock.now(), runId);
    if (host.getRun(runId)?.state === 'active') {
      host.setRunState(runId, 'completed');
    }
  });
  host.core.emit({ table: 'runs', op: 'update', id: runId, runId });
}

// Tasks

export function createTask(host: OrchestrationStoreHost, input: { id?: string; runId: string; title: string; spec: string; role: TaskRole; dependsOn?: string[] }): Task {
  return host.core.transaction(() => {
    const id = input.id ?? host.core.ids.next();
    const now = host.core.clock.now();
    host.core.run(
      `INSERT INTO tasks (id, run_id, title, spec, role, depends_on_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id,
      input.runId,
      input.title,
      input.spec,
      input.role,
      JSON.stringify(input.dependsOn ?? []),
      now,
      now,
    );
    host.core.emit({ table: 'tasks', op: 'insert', id, runId: input.runId });
    return host.getTask(id) as Task;
  });
}

export function setTaskState(host: OrchestrationStoreHost, id: string, to: TaskState, detail: { result?: Json } = {}): Outcome<Task> {
  return host.core.move({
    table: 'tasks',
    id,
    to,
    map: TASK_TRANSITIONS,
    read: (key) => host.getTask(key),
    set: {
      updated_at: host.core.clock.now(),
      ...(detail.result === undefined ? {} : { result_json: JSON.stringify(detail.result) }),
    },
    event: (task) => ({ id: task.id, runId: task.runId }),
  });
}

// Dispatches

/**
 * Records one attempt at a task. Refused while an earlier attempt at the same task has not reached
 * a terminal state: a task has at most one active dispatch.
 */
export function createDispatch(host: OrchestrationStoreHost, input: { id?: string; taskId: string; agentName: string; sessionId?: string | null; worktreeId?: string | null }): Outcome<Dispatch> {
  return host.core.transaction(() => {
    const task = host.getTask(input.taskId);
    if (!task) {
      return refuse('not_found', `tasks ${input.taskId} does not exist`);
    }
    const earlier = host.listDispatches(input.taskId);
    const active = earlier.find((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state));
    if (active) {
      host.core.log.warn('store.dispatch_refused', { taskId: input.taskId, activeDispatchId: active.id, state: active.state });
      return refuse('conflict', `task ${input.taskId} already has an active dispatch (${active.id}, ${active.state})`);
    }
    const id = input.id ?? host.core.ids.next();
    const now = host.core.clock.now();
    host.core.run(
      `INSERT INTO dispatches (id, task_id, attempt, agent_name, session_id, worktree_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
      id,
      input.taskId,
      earlier.length + 1,
      input.agentName,
      input.sessionId ?? null,
      input.worktreeId ?? null,
      now,
      now,
    );
    host.core.emit({ table: 'dispatches', op: 'insert', id, runId: task.runId });
    return ok(host.getDispatch(id) as Dispatch);
  });
}

export function listRunDispatches(host: OrchestrationStoreHost, runId: string): Dispatch[] {
  return host.core.all<Dispatch>(
    `SELECT ${DISPATCH_COLUMNS} FROM dispatches WHERE task_id IN (SELECT id FROM tasks WHERE run_id = ?) ORDER BY created_at, rowid`,
    runId,
  );
}

/** Of these runs, each one found with its chat in charge and its dispatches (oldest first), in two queries however many there are. */
export function runsWithDispatches(host: OrchestrationStoreHost, runIds: readonly string[]): Map<string, { coordinatorSessionId: string; dispatches: Dispatch[] }> {
  const ids = JSON.stringify(runIds);
  const found = new Map(
    host.core
      .all<{ id: string; coordinatorSessionId: string }>('SELECT id, coordinator_session_id AS coordinatorSessionId FROM runs WHERE id IN (SELECT value FROM json_each(?))', ids)
      .map((run) => [run.id, { coordinatorSessionId: run.coordinatorSessionId, dispatches: [] as Dispatch[] }]),
  );
  const rows = host.core.all<Dispatch & { runId: string }>(
    `SELECT ${DISPATCH_COLUMNS}, (SELECT run_id FROM tasks WHERE tasks.id = task_id) AS runId FROM dispatches
       WHERE task_id IN (SELECT id FROM tasks WHERE run_id IN (SELECT value FROM json_each(?))) ORDER BY created_at, rowid`,
    ids,
  );
  for (const { runId, ...dispatch } of rows) {
    found.get(runId)?.dispatches.push(dispatch);
  }
  return found;
}

export function setDispatchState(host: OrchestrationStoreHost, id: string, to: DispatchState, detail: { outcome?: DispatchOutcome; lastError?: string; sessionId?: string } = {}): Outcome<Dispatch> {
  const now = host.core.clock.now();
  return host.core.move({
    table: 'dispatches',
    id,
    to,
    map: DISPATCH_TRANSITIONS,
    read: (key) => host.getDispatch(key),
    // What the worker reported must agree with the state it is recorded under
    guard: () =>
      detail.outcome !== undefined && (to === 'succeeded' || to === 'failed') && detail.outcome !== to
        ? `a dispatch reported as ${detail.outcome} cannot be recorded as ${to}`
        : undefined,
    set: {
      updated_at: now,
      ...(isTerminal(DISPATCH_TRANSITIONS, to) ? { ended_at: now } : {}),
      ...(detail.outcome === undefined ? {} : { outcome: detail.outcome }),
      ...(detail.lastError === undefined ? {} : { last_error: detail.lastError }),
      ...(detail.sessionId === undefined ? {} : { session_id: detail.sessionId }),
    },
    event: (dispatch) => ({ id: dispatch.id, runId: host.getTask(dispatch.taskId)?.runId }),
  });
}
