import { z } from 'zod';

/** The orchestration store: runs, tasks, dispatches, mail, gates and evidence (brief, section 7.2). */

export const RUN_STATES = ['active', 'completed', 'failed', 'stopped'] as const;
export const runStateSchema = z.enum(RUN_STATES);
export type RunState = z.infer<typeof runStateSchema>;

export const TASK_ROLES = ['build', 'check', 'review', 'other'] as const;
export const taskRoleSchema = z.enum(TASK_ROLES);
export type TaskRole = z.infer<typeof taskRoleSchema>;

export const TASK_STATES = ['pending', 'ready', 'dispatched', 'completed', 'failed', 'blocked'] as const;
export const taskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof taskStateSchema>;

export const DISPATCH_STATES = [
  'starting',
  'ready',
  'succeeded',
  'failed',
  'stopping',
  'stopped',
  'abandoned',
  'start_unknown',
  'stop_unknown',
] as const;
export const dispatchStateSchema = z.enum(DISPATCH_STATES);
export type DispatchState = z.infer<typeof dispatchStateSchema>;

/** What the worker itself reported, as opposed to the state the runtime observed. */
export const DISPATCH_OUTCOMES = ['succeeded', 'failed'] as const;
export const dispatchOutcomeSchema = z.enum(DISPATCH_OUTCOMES);
export type DispatchOutcome = z.infer<typeof dispatchOutcomeSchema>;

export const MESSAGE_TYPES = ['dispatch', 'worker_done', 'question', 'answer', 'status', 'escalation', 'decision_gate'] as const;
export const messageTypeSchema = z.enum(MESSAGE_TYPES);
export type MessageType = z.infer<typeof messageTypeSchema>;

export const GATE_STATES = ['open', 'resolved'] as const;
export const gateStateSchema = z.enum(GATE_STATES);
export type GateState = z.infer<typeof gateStateSchema>;

/** `not_started`: its command never got as far as running any tests (its program is not on this computer). It is no verdict on the work. */
export const CHECK_STATES = ['running', 'passed', 'failed', 'errored', 'interrupted', 'not_started'] as const;
export const checkStateSchema = z.enum(CHECK_STATES);
export type CheckState = z.infer<typeof checkStateSchema>;

export const REVIEW_VERDICTS = ['approved', 'changes_needed', 'failed'] as const;
export const reviewVerdictSchema = z.enum(REVIEW_VERDICTS);
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

export const PROCESS_STATES = ['running', 'exited', 'exit_unknown'] as const;
export const processStateSchema = z.enum(PROCESS_STATES);
export type ProcessState = z.infer<typeof processStateSchema>;

const json = z.record(z.string(), z.unknown());

export const runSchema = z.object({
  id: z.string(),
  objective: z.string(),
  coordinatorSessionId: z.string(),
  /** Set when the run is a roadmap slice. */
  specPath: z.string().nullable(),
  worktreeId: z.string().nullable(),
  state: runStateSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  endedAt: z.number().nullable(),
});
export type Run = z.infer<typeof runSchema>;

export const taskSchema = z.object({
  id: z.string(),
  runId: z.string(),
  title: z.string(),
  spec: z.string(),
  role: taskRoleSchema,
  dependsOn: z.array(z.string()),
  state: taskStateSchema,
  result: json.nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Task = z.infer<typeof taskSchema>;

export const dispatchSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  /** 1 for the first attempt at the task. */
  attempt: z.number(),
  agentName: z.string(),
  sessionId: z.string().nullable(),
  worktreeId: z.string().nullable(),
  state: dispatchStateSchema,
  outcome: dispatchOutcomeSchema.nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  endedAt: z.number().nullable(),
});
export type Dispatch = z.infer<typeof dispatchSchema>;

export const messageSchema = z.object({
  /** Order of arrival in the store; never reused. */
  sequence: z.number(),
  id: z.string(),
  runId: z.string(),
  from: z.string(),
  to: z.string(),
  type: messageTypeSchema,
  subject: z.string(),
  body: z.string(),
  payload: json.nullable(),
  threadId: z.string().nullable(),
  read: z.boolean(),
  createdAt: z.number(),
  deliveredAt: z.number().nullable(),
});
export type Message = z.infer<typeof messageSchema>;

export const gateSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  state: gateStateSchema,
  resolution: z.string().nullable(),
  resolvedBy: z.string().nullable(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
});
export type Gate = z.infer<typeof gateSchema>;

export const checkSchema = z.object({
  id: z.string(),
  runId: z.string(),
  command: z.string(),
  /** Hash of the worktree state the check ran against. */
  treeStamp: z.string(),
  state: checkStateSchema,
  exitCode: z.number().nullable(),
  passCount: z.number().nullable(),
  failCount: z.number().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  /** The end of its output, kept when it did not pass: what a person or an agent reads to find the cause. */
  tail: z.string().nullable().optional(),
});
export type Check = z.infer<typeof checkSchema>;

export const reviewSchema = z.object({
  id: z.string(),
  runId: z.string(),
  dispatchId: z.string().nullable(),
  reviewerAgent: z.string(),
  /** Which part of the change this reviewer looked at; '' when the review was not split. */
  shard: z.string(),
  round: z.number(),
  verdict: reviewVerdictSchema,
  treeStamp: z.string(),
  /** Why this reviewer was asked: named by the caller, or required by a path rule. */
  reason: z.string().nullable(),
  /** What the reviewer reported with its verdict: what it asks for, when it asks for changes. Null on reviews made before this was kept. */
  said: z.string().nullable().optional(),
  createdAt: z.number(),
});
export type Review = z.infer<typeof reviewSchema>;

/**
 * One point a reviewer raised in a check (stage 4, D.5): a `must` (it has to change before the slice is added) or a
 * `small` fix (made by the Coder without another check). The Coder answers it, fixed or disputed with why; a must is
 * settled only by the reviewer that raised it, in its next look: fixed, or dropped (with why). The owner is never asked.
 */
export const FINDING_STATES = ['open', 'fixed', 'disputed', 'dropped'] as const;
export const reviewFindingSchema = z.object({
  id: z.number(),
  runId: z.string(),
  loopId: z.string(),
  reviewerAgent: z.string(),
  shard: z.string(),
  /** The look of the check it was raised in: 1, or 2 for a reviewer looking again. */
  round: z.number(),
  text: z.string(),
  severity: z.enum(['must', 'small']),
  file: z.string().nullable(),
  line: z.number().nullable(),
  state: z.enum(FINDING_STATES),
  /** What the Coder said of it: fixed, or disputed (with why). Null until it has answered. */
  answer: z.enum(['fixed', 'disputed']).nullable(),
  answerWhy: z.string().nullable(),
  /** Why the reviewer dropped it, or kept it, when it ruled on it. */
  ruling: z.string().nullable(),
  /** The code it was raised on. */
  treeStamp: z.string().nullable(),
  createdAt: z.number(),
  settledAt: z.number().nullable(),
});
export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

export const processSchema = z.object({
  id: z.string(),
  pid: z.number(),
  /** The process's own start time; with the pid and command hash it tells our process from a reused pid. */
  startedAt: z.number(),
  commandHash: z.string(),
  sessionId: z.string().nullable(),
  state: processStateSchema,
  recordedAt: z.number(),
  closedAt: z.number().nullable(),
  /** The Relay home that started it (`RELAY_HOME`, else ~/.relay); null for one recorded before homes were (store 66). */
  home: z.string().nullable(),
});
export type ProcessRecord = z.infer<typeof processSchema>;

export const knowledgeDeliverySchema = z.object({
  sessionId: z.string(),
  packName: z.string(),
  packHash: z.string(),
  deliveredAt: z.number(),
});
export type KnowledgeDelivery = z.infer<typeof knowledgeDeliverySchema>;

/** A review loop or a spec sign-off: a procedure the runtime runs over tasks (brief, section 10.3). */
export const LOOP_STATES = ['running', 'approved', 'changes_needed', 'failed', 'stopped', 'interrupted'] as const;
export const loopStateSchema = z.enum(LOOP_STATES);
export type LoopState = z.infer<typeof loopStateSchema>;

export const loopSchema = z.object({
  id: z.string(),
  runId: z.string(),
  callerSessionId: z.string(),
  kind: z.enum(['review_loop', 'spec_signoff']),
  title: z.string(),
  state: loopStateSchema,
  round: z.number(),
  maxRounds: z.number(),
  config: json,
  /** Why it ended as it did, when that needs saying: rounds, unchanged, check_refused, builder_failed, ... */
  endedReason: z.string().nullable(),
  receiptPath: z.string().nullable(),
  createdAt: z.number(),
  endedAt: z.number().nullable(),
});
export type Loop = z.infer<typeof loopSchema>;
