import type { Proposal } from '../../shared/contracts/runtimeApi';
import type { Check, CheckState, Dispatch, DispatchOutcome, DispatchState, Gate, Loop, Message, ProcessRecord, Run, RunState, Task } from '../../shared/contracts/orchestration';
import type { Outcome, StoreCore } from './StoreCore';

export const RUN_COLUMNS = `id, objective, coordinator_session_id AS coordinatorSessionId, spec_path AS specPath,
  worktree_id AS worktreeId, state, created_at AS createdAt, updated_at AS updatedAt, ended_at AS endedAt`;
export const TASK_COLUMNS = `id, run_id AS runId, title, spec, role, depends_on_json AS dependsOnJson, state,
  result_json AS resultJson, created_at AS createdAt, updated_at AS updatedAt`;
export const DISPATCH_COLUMNS = `id, task_id AS taskId, attempt, agent_name AS agentName, session_id AS sessionId,
  worktree_id AS worktreeId, state, outcome, last_error AS lastError, created_at AS createdAt,
  updated_at AS updatedAt, ended_at AS endedAt`;
export const MESSAGE_COLUMNS = `sequence, id, run_id AS runId, sender AS "from", recipient AS "to", type, subject, body,
  payload_json AS payloadJson, thread_id AS threadId, read, created_at AS createdAt, delivered_at AS deliveredAt`;
export const GATE_COLUMNS = `id, task_id AS taskId, question, options_json AS optionsJson, state, resolution,
  resolved_by AS resolvedBy, created_at AS createdAt, resolved_at AS resolvedAt`;
export const CHECK_COLUMNS = `id, run_id AS runId, command, tree_stamp AS treeStamp, state, exit_code AS exitCode,
  pass_count AS passCount, fail_count AS failCount, started_at AS startedAt, ended_at AS endedAt, tail`;
export const REVIEW_COLUMNS = `id, run_id AS runId, dispatch_id AS dispatchId, reviewer_agent AS reviewerAgent, shard, round,
  verdict, tree_stamp AS treeStamp, reason, said, created_at AS createdAt`;
export const FINDING_COLUMNS = `id, run_id AS runId, loop_id AS loopId, reviewer_agent AS reviewerAgent, shard, round, text, severity, file, line, state, answer,
  answer_why AS answerWhy, ruling, tree_stamp AS treeStamp, created_at AS createdAt, settled_at AS settledAt`;
export const LOOP_COLUMNS = `id, run_id AS runId, caller_session_id AS callerSessionId, kind, title, state, round, max_rounds AS maxRounds,
  config_json AS configJson, ended_reason AS endedReason, receipt_path AS receiptPath, created_at AS createdAt, ended_at AS endedAt`;
export const PROCESS_COLUMNS = `id, pid, started_at AS startedAt, command_hash AS commandHash, session_id AS sessionId, state,
  recorded_at AS recordedAt, closed_at AS closedAt, home`;

export type Json = Record<string, unknown>;
export type TaskRow = Omit<Task, 'dependsOn' | 'result'> & { dependsOnJson: string; resultJson: string | null };
export type MessageRow = Omit<Message, 'payload' | 'read'> & { payloadJson: string | null; read: number };
export type GateRow = Omit<Gate, 'options'> & { optionsJson: string };

export function toTask(row: TaskRow): Task {
  const { dependsOnJson, resultJson, ...rest } = row;
  return { ...rest, dependsOn: JSON.parse(dependsOnJson) as string[], result: resultJson === null ? null : (JSON.parse(resultJson) as Json) };
}
export function toMessage(row: MessageRow): Message {
  const { payloadJson, read, ...rest } = row;
  return { ...rest, payload: payloadJson === null ? null : (JSON.parse(payloadJson) as Json), read: read !== 0 };
}
export function toGate(row: GateRow): Gate {
  const { optionsJson, ...rest } = row;
  return { ...rest, options: JSON.parse(optionsJson) as string[] };
}

/** What the moved writes (`orchestrationRuns.ts`, `orchestrationMail.ts`, `orchestrationChecks.ts`, `orchestrationProcesses.ts`) reach of their `OrchestrationStore`. */
export interface OrchestrationStoreHost {
  readonly core: StoreCore;
  lastRecovery: { loops: string[] };
  getRun(id: string): Run | undefined;
  setRunState(id: string, to: RunState): Outcome<Run>;
  getTask(id: string): Task | undefined;
  getDispatch(id: string): Dispatch | undefined;
  listDispatches(taskId: string): Dispatch[];
  setDispatchState(id: string, to: DispatchState, detail?: { outcome?: DispatchOutcome; lastError?: string; sessionId?: string }): Outcome<Dispatch>;
  getMessage(id: string): Message | undefined;
  getGate(id: string): Gate | undefined;
  getCheck(id: string): Check | undefined;
  finishCheck(id: string, to: Exclude<CheckState, 'running'>): Outcome<Check>;
  getLoop(id: string): Loop | undefined;
  getProcess(id: string): ProcessRecord | undefined;
  listProposals(): Proposal[];
}
