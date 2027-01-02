import { ABTEST_APPLY_TARGETS, ABTEST_STEPS, abTestCandidate, abTestCard, abTestStart } from '../abtest';
import { MERGE_PHASES, REVIEW_VERDICTS } from '../pipeline';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, record, refine, string } from '../schema';
import {
  count,
  dispatchId,
  done,
  holdDetail,
  lifecycleState,
  milestoneId,
  name,
  none,
  page,
  procedure,
  runId,
  sessionId,
  signOffDetail,
  sliceAttachment,
  sliceHold,
  sliceId,
  standing,
  stepSlotConfig,
  timestamp,
  toMilestone,
  toSlice,
} from './common';

/** A check as set: the folder it runs in (the repository root when left out), its command and an optional short name. */
const projectCheckInput = object({ cwd: optional(nullable(string())), command: name, name: optional(nullable(string())) });
/** A check as kept: its folder relative to the repository (`.` for the root), its command and its name, if it has one. */
const projectCheck = object({ cwd: name, command: name, name: optional(name) });

/** What a step was handed from the one before it, by the role it plays. */
const DISPATCH_HANDOFF_KINDS = ['plan', 'build_to_review', 'review_to_repair', 'gate_note', 'step_output'] as const;
const dispatchHandoffKind = oneOf(DISPATCH_HANDOFF_KINDS);
export type DispatchHandoffKind = (typeof DISPATCH_HANDOFF_KINDS)[number];

/** The compact handoff a step carries: a preview only (at most 300 bytes); the full text is read lazily with `pipeline.dispatchHandoff`. */
const stepHandoffSummary = object({ kind: dispatchHandoffKind, tokens: count, preview: string(), fromStep: optional(nullable(name)) });

/** One step's latest attempt; `sessionId` is the worker session that ran it (null when none was recorded), with its agent and the attempt's times. */
const stepFields = {
  sessionId: optional(nullable(sessionId)),
  agent: optional(nullable(name)),
  startedAt: optional(timestamp),
  endedAt: optional(nullable(timestamp)),
  /** The attempt's runner and model as dispatched, what it reported when it ended, and its attempt number. */
  runner: optional(nullable(name)),
  model: optional(nullable(string())),
  summary: optional(nullable(string())),
  attempt: optional(count),
  /** The step's 1-based parallel round, and where that round ran side by side its 1-based lane and lane count (`annotateParallelDispatches`). */
  round: optional(count),
  lane: optional(count),
  laneCount: optional(count),
  /** A review's ruling on this dispatch; null when it gave none. */
  verdict: optional(nullable(oneOf(REVIEW_VERDICTS))),
  /** The attempt's reasoning effort and what it spent; `partialTelemetry` when some of its turns reported no usage. */
  effort: optional(nullable(string())),
  inputTokens: optional(count),
  outputTokens: optional(count),
  cacheReadTokens: optional(count),
  cacheWriteTokens: optional(count),
  thoughtTokens: optional(count),
  costUsd: optional(number({ min: 0 })),
  partialTelemetry: optional(boolean()),
  /** The remote worker that runs or ran the attempt; null for this computer's. */
  workerId: optional(nullable(string())),
  handoff: optional(stepHandoffSummary),
};

const runSummary = object({
  runId,
  sliceId: nullable(sliceId),
  sessionId: nullable(sessionId),
  step: nullable(name),
  status: oneOf(['running', 'succeeded', 'failed', 'stopped']),
  startedAt: timestamp,
  endedAt: nullable(timestamp),
  /** Every dispatch of the run (each dual-review lane and earlier attempt too), each with its worker session. */
  steps: optional(array(object({ name, type: name, status: name, dispatchId: optional(dispatchId), ...stepFields }))),
});

/** How one acceptance check of a slice was ruled, and on what. */
const check = object({
  checkId: name,
  n: count,
  status: oneOf(['met', 'not-met', 'unknown']),
  reason: nullable(string()),
  evidence: array(string()),
  ruledBy: name,
  ruledAt: timestamp,
});

/** The most check runs one `pipeline.slice` read can name. */
export const CHECK_RUNS_MAX = 50;
const checkRunIds = refine(array(count), (ids) => (ids.length >= 1 && ids.length <= CHECK_RUNS_MAX ? null : `expected 1 to ${CHECK_RUNS_MAX} check runs`));

/** One piece of evidence recorded for a check (or the slice as a whole, without a check). */
const evidence = object({
  id: count,
  checkRunId: optional(count),
  highlights: optional(array(string())),
  checkId: nullable(name),
  kind: oneOf(['tests', 'review', 'shown']),
  result: oneOf(['passed', 'failed', 'unknown']),
  text: string(),
  files: array(name),
  by: name,
  at: timestamp,
  current: boolean(),
  /** A review's findings, one line each. */
  findings: optional(array(string())),
  /** A review's hunks to read closely (at most 5): explicit callouts, else derived from its findings. `by` names the reviewer of a dual review. */
  lookClosely: optional(array(object({ file: string(), line: optional(count), note: string(), by: optional(name) }))),
});

/** One revision of a slice's work put up for its checks, with the owner's review of it. */
const revision = object({
  n: count,
  commit: nullable(name),
  at: timestamp,
  met: count,
  total: count,
  current: boolean(),
  outcome: nullable(oneOf(['approved', 'approved_with_fixes', 'changes', 'needs_decision'])),
  outcomeText: nullable(string()),
});

const stopActor = oneOf(['owner', 'lead', 'relay']);

/** Slices in execution: build, stop, retry, gates and failures, runs and the project check. */
export const PIPELINE_PROCEDURES = {
  'pipeline.build': procedure(
    discriminated(
      'target',
      object({ target: literal('slice'), sliceId, whenReady: optional(boolean()), leadSessionId: optional(sessionId) }),
      object({ target: literal('ready'), milestoneId: optional(milestoneId), leadSessionId: optional(sessionId) }),
      // A standalone quick task, created and queued at once; a repeated `requestKey` answers the task it already made.
      object({ target: literal('quick'), intent: name, title: optional(name), fileHints: optional(array(name)), requestKey: optional(name), leadSessionId: optional(sessionId) }),
    ),
    // `notice` says what the owner should know of what was queued, as that no project check will verify it.
    object({ queued: array(sliceId), notice: optional(string()) }),
  ),
  'pipeline.stop': procedure(
    discriminated(
      'target',
      object({ target: literal('slice'), sliceId, unqueue: optional(boolean()), actor: optional(stopActor) }),
      object({ target: literal('run'), runId, actor: optional(stopActor) }),
    ),
    done,
  ),
  /**
   * Runs a thinking workflow (a playbook) once on `objective`, outside any slice: its steps in order, each handed what
   * the ones before left, its progress kept as one card in chat `sessionId`. A run Lead started (`initiatedBy: 'lead'`)
   * mails Lead its outcome; one the owner started does not. A `model` runs every enabled model step of this one run on that route alone; the saved workflow is untouched. Stopped with `pipeline.stop` `run`.
   */
  'pipeline.runWorkflow': procedure(
    object({ slug: name, objective: name, sessionId, initiatedBy: oneOf(['owner', 'lead']), model: optional(stepSlotConfig) }),
    object({ runId }),
  ),
  /**
   * Replay A/B tests of one challenger route on a delivery workflow's `build` or `review` step: the slices it can replay
   * (`candidates`), a replay started in the background with its card in chat `sessionId` (`start`), a run's card
   * (`status`), and how an ended run is settled (`apply`: the challenger first in this project's step or the host's, or
   * `keep` the Control). Stopped with `pipeline.stop` `run`.
   */
  'pipeline.abTest': procedure(
    discriminated(
      'op',
      object({ op: literal('candidates'), workflowSlug: name, stepName: oneOf(ABTEST_STEPS) }),
      object({ op: literal('start'), ...abTestStart }),
      object({ op: literal('status'), runId }),
      object({ op: literal('apply'), runId, target: oneOf(ABTEST_APPLY_TARGETS) }),
    ),
    discriminated(
      'op',
      object({ op: literal('candidates'), slices: array(abTestCandidate) }),
      object({ op: literal('start'), runId }),
      object({ op: literal('status'), card: abTestCard }),
      object({ op: literal('apply'), applied: oneOf(ABTEST_APPLY_TARGETS), workflowSlug: name, stepName: oneOf(ABTEST_STEPS) }),
    ),
  ),
  'pipeline.retry': procedure(discriminated('target', toSlice, toMilestone, object({ target: literal('land'), runId })), done),
  'pipeline.putBack': procedure(object({ sliceId, reason: name }), done),
  'pipeline.revert': procedure(object({ sliceId }), object({ sliceId })),
  'pipeline.resolve': procedure(
    discriminated(
      'of',
      /** An owner gate: approve, refuse (holds it), or `revise` (with approve false and a note): send the slice to its repair step with the note as the owner's feedback. */
      object({ of: literal('gate'), sliceId, approve: boolean(), note: optional(string()), revise: optional(boolean()) }),
      /** A thinking playbook paused at its human gate: approve to carry on (the note is handed to the steps after), stop it, or `revise` (with approve false and a note): send the step before the gate back with the note as feedback. `expectedGate` (an approval card's) refuses the answer unless the run is parked at that gate and revision. */
      object({ of: literal('playbookGate'), runId, approve: boolean(), note: optional(string()), revise: optional(boolean()), expectedGate: optional(object({ gateStep: name, revision: count })) }),
      /** A held failure: a `retry` with a `note` on a `needs_decision` hold sends the slice to its repair step with the note as the owner's feedback. */
      object({ of: literal('failure'), sliceId, settle: oneOf(['retry', 'accept', 'putBack']), note: optional(string()), expectedHold: optional(signOffDetail.shape.expectedHold) }),
    ),
    object({ ok: boolean(), stale: optional(object({ hold: nullable(sliceHold), holdDetail: nullable(holdDetail) })) }),
  ),
  'pipeline.baseline': procedure(
    none,
    object({
      standing,
      checkedAt: nullable(timestamp),
      /** Optional label for the failing check (for example, "Tests"). */
      checkLabel: optional(nullable(string())),
      /** Optional extracted failure highlight lines for compact display. */
      highlights: optional(array(string())),
      /** Optional raw technical details for the collapsed details view. */
      detail: optional(nullable(string())),
    }),
  ),
  /** One slice as it is being built: why it is held, its workflow and steps, checks, evidence, revisions and ticked tasks, and a window of its events (`before` an event's time; events of one instant are never split between windows).
   * `evidence` is its newest check runs and reviews or, with `checkRunIds`, exactly those check runs of the slice, however old. */
  'pipeline.slice': procedure(
    object({ sliceId, checkRunIds: optional(checkRunIds), ...page }),
    object({
      sliceId,
      state: lifecycleState,
      hold: nullable(sliceHold),
      holdDetail: nullable(holdDetail),
      nextRetryAt: nullable(timestamp),
      /** The workflow this slice runs. */
      workflowSlug: name,
      currentStep: nullable(name),
      /** The latest run's full ordered workflow steps (repair only once dispatched), so steps not yet reached show as upcoming; absent while the slice waits to be built. */
      stepNames: optional(array(name)),
      /** Finished outcomes of the latest attempts on the track. Steps with no such outcome are pending or current. */
      stepOutcomes: optional(record(oneOf(['succeeded', 'failed']))),
      /** The active return arrow from the recovery/gate/replan origin back to where checks restarted. */
      loopBack: optional(object({ from: name, to: name })),
      /** Live merge progress while the slice sits at the merge step; absent otherwise. */
      mergeActivity: optional(object({ phase: oneOf(MERGE_PHASES), count: optional(count) })),
      /** Present when the project has checks turned off at the merge step. */
      checksOff: optional(literal(true)),
      /** Each step of the latest run as its latest attempt stands; `durationMs` once that attempt ended; `dispatchId`: that attempt. */
      steps: array(object({ name, type: name, status: name, durationMs: optional(nullable(count)), dispatchId: optional(dispatchId), ...stepFields })),
      /** Every dispatch still running in the latest run, each with its worker session: dual-review lanes of one step share a name, so `steps` shows only one of them. Absent when none runs. */
      lanes: optional(array(object({ dispatchId, sessionId: nullable(sessionId) }))),
      checks: array(check),
      evidence: array(evidence),
      revisions: array(revision),
      tasksDone: array(count),
      /** The records it is built from: its own, then its milestone's (`effectiveAttachments`); absent when it has none. */
      attachments: optional(array(sliceAttachment)),
      events: array(object({ at: timestamp, kind: name, detail: string() })),
      more: boolean(),
    }),
  ),
  /** Runs, newest first: a window of a slice's or a chat's runs (`before` a run's start time), every run with a step running now, or one run. */
  'pipeline.runs': procedure(
    discriminated(
      'scope',
      object({ scope: literal('list'), sliceId: optional(sliceId), sessionId: optional(sessionId), ...page }),
      object({ scope: literal('running') }),
      object({ scope: literal('one'), runId }),
    ),
    /** `total` counts all of a slice's runs, however many this page holds; absent for other scopes. */
    object({ runs: array(runSummary), more: boolean(), total: optional(count) }),
  ),
  /** The full text a step was handed (`text` is '' and `kind` null for a step from before handoffs were kept). */
  'pipeline.dispatchHandoff': procedure(
    object({ dispatchId }),
    object({ dispatchId, kind: nullable(dispatchHandoffKind), tokens: count, text: string(), fromStep: nullable(name) }),
  ),
  /**
   * The project's checks: read them, replace them (`checks`, the ordered list, or the legacy `command`, one check at the root; never
   * both; empty clears), `run` them all on the repository as it is, keeping the outcome as `HEAD`'s baseline, or choose whether
   * separate subfolders' checks run side by side (`setParallel`, which starts the collision count afresh).
   */
  'pipeline.tests': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('set'), checks: optional(array(projectCheckInput)), command: optional(nullable(string())) }),
      object({ op: literal('run') }),
      object({ op: literal('setParallel'), enabled: boolean() }),
    ),
    object({
      checks: array(projectCheck),
      /** `collisions`: runs where a folder failed beside the others and passed alone; the second one turns it off. */
      parallel: object({ enabled: boolean(), collisions: count }),
      /** The legacy single-command view: the command when the checks are one at the repository root, else null. */
      command: nullable(name),
      standing,
    }),
  ),
} as const;
