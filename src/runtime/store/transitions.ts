import type { SessionState, TurnState } from '../../shared/contracts/journal';
import type { CheckState, DispatchState, GateState, LoopState, ProcessState, RunState, TaskState } from '../../shared/contracts/orchestration';
import type { WorktreeState } from '../../shared/contracts/worktrees';

/**
 * Which state may follow which, per table (brief, section 7.2). A state that maps to an empty list
 * is terminal: it is written once and never changed. Nothing here is coerced; a move that is not
 * listed is refused by the store.
 */
export type TransitionMap<S extends string> = Readonly<Record<S, readonly S[]>>;

export const SESSION_TRANSITIONS: TransitionMap<SessionState> = {
  starting: ['idle', 'failed', 'stopped', 'interrupted'],
  // (needs_user from idle: a question asked through a tool outlives the turn that asked it)
  idle: ['working', 'needs_user', 'stopped', 'failed'],
  working: ['idle', 'needs_user', 'stopped', 'failed', 'interrupted'],
  needs_user: ['working', 'idle', 'stopped', 'failed', 'interrupted'],
  // A closed, failed or interrupted session can only come back through a resume, which starts it again
  stopped: ['starting'],
  failed: ['starting'],
  interrupted: ['starting', 'stopped'],
};

export const TURN_TRANSITIONS: TransitionMap<TurnState> = {
  // A queued turn can be withdrawn (stopped) or can fail to start; it cannot end without running
  queued: ['running', 'stopped', 'failed'],
  running: ['ended', 'stopped', 'failed', 'interrupted'],
  ended: [],
  stopped: [],
  failed: [],
  interrupted: [],
};

export const RUN_TRANSITIONS: TransitionMap<RunState> = {
  active: ['completed', 'failed', 'stopped'],
  completed: [],
  failed: [],
  stopped: [],
};

export const TASK_TRANSITIONS: TransitionMap<TaskState> = {
  pending: ['ready', 'blocked', 'failed'],
  ready: ['dispatched', 'blocked', 'failed'],
  // Back to ready when an attempt ended without completing the task and another may be made
  dispatched: ['completed', 'failed', 'blocked', 'ready'],
  // (back to dispatched when the gate was raised by the worker that is still on the task)
  blocked: ['pending', 'ready', 'dispatched', 'failed'],
  // A failed task may be retried on purpose; it is never turned into completed directly
  failed: ['ready'],
  completed: [],
};

export const DISPATCH_TRANSITIONS: TransitionMap<DispatchState> = {
  starting: ['ready', 'failed', 'stopping', 'abandoned', 'start_unknown'],
  start_unknown: ['ready', 'failed', 'stopping', 'abandoned'],
  ready: ['succeeded', 'failed', 'stopping', 'abandoned'],
  stopping: ['stopped', 'stop_unknown'],
  stop_unknown: ['stopped', 'abandoned'],
  succeeded: [],
  failed: [],
  stopped: [],
  abandoned: [],
};

export const GATE_TRANSITIONS: TransitionMap<GateState> = {
  open: ['resolved'],
  resolved: [],
};

export const CHECK_TRANSITIONS: TransitionMap<CheckState> = {
  running: ['passed', 'failed', 'errored', 'interrupted', 'not_started'],
  passed: [],
  failed: [],
  errored: [],
  not_started: [],
  interrupted: [],
};

export const PROCESS_TRANSITIONS: TransitionMap<ProcessState> = {
  running: ['exited', 'exit_unknown'],
  // Silence never proves an exit; only an observed exit closes the record
  exit_unknown: ['exited'],
  exited: [],
};

export const LOOP_TRANSITIONS: TransitionMap<LoopState> = {
  running: ['approved', 'changes_needed', 'failed', 'stopped', 'interrupted'],
  approved: [],
  changes_needed: [],
  failed: [],
  stopped: [],
  interrupted: [],
};

export const WORKTREE_TRANSITIONS: TransitionMap<WorktreeState> = {
  creating: ['ready', 'failed'],
  ready: ['removed'],
  failed: ['removed'],
  removed: [],
};

export function isTerminal<S extends string>(map: TransitionMap<S>, state: S): boolean {
  return map[state].length === 0;
}
