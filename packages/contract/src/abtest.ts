// Replay A/B tests: one challenger route replayed on 1–3 completed slices from the exact commits they landed from (a
// `build`) or to (a `review`), compared head-to-head against the telemetry their own run recorded (the Control). One
// run's progress is one card (`abtest:<runId>`, `noticeKind: 'abtest_run'`) in the chat it was started from.
import { REVIEW_VERDICTS } from './pipeline';
import { array, boolean, nullable, number, object, oneOf, optional, string, type Infer } from './schema';
import { count, name, runId, sessionId, sliceId, stepSlotConfig, timestamp } from './rpc/common';

/** The steps a challenger can be replayed on. */
export const ABTEST_STEPS = ['build', 'review'] as const;
/** Where a challenger that won goes: first in this project's step, first in the host's, or nowhere (the Control is kept). */
export const ABTEST_APPLY_TARGETS = ['project', 'global', 'keep'] as const;
/** At most this many slices are replayed in one run; a start naming none takes this many of the latest. */
export const ABTEST_MAX_SLICES = 3;

const usd = number({ min: 0 });
/** Where a cost came from (M48): the runner's own figure, Relay's estimate from tokens, both, or unknown. */
const costSource = nullable(oneOf(['reported', 'estimated', 'mixed']));
const starter = oneOf(['owner', 'lead']);

/** How one arm did on one slice; the same reading for the Control's recorded dispatch and the Challenger's replay. */
const arm = object({
  route: nullable(stepSlotConfig),
  /** `build`: its build and first check both passed. `review`: it gave a verdict. */
  passed: boolean(),
  durationMs: count,
  costUsd: usd,
  costSource,
  /** `build` only: the repairs the Control's run needed (a Challenger replays once, never repaired). */
  repairCount: optional(count),
  /** `review` only. */
  verdict: optional(nullable(oneOf(REVIEW_VERDICTS))),
  findingsCount: optional(count),
  summary: optional(nullable(string())),
  /** Why the arm could not run or failed, when it did. */
  error: optional(nullable(string())),
  /** The step session whose transcript the card opens. */
  sessionId: optional(nullable(sessionId)),
});

const trial = object({
  sliceId,
  /** The slice's display code (`M37/05`). */
  code: nullable(name),
  title: name,
  landedFrom: name,
  landedTo: name,
  status: oneOf(['pending', 'running', 'completed', 'failed', 'stopped']),
  /** Null when the slice's run recorded no Control for the step. */
  control: nullable(arm),
  challenger: nullable(arm),
  startedAt: nullable(timestamp),
  endedAt: nullable(timestamp),
});

/** Totals over completed trials; an average is null with nothing to average. */
const summary = object({
  completedTrials: count,
  controlPassed: count,
  challengerPassed: count,
  controlAvgMs: nullable(count),
  challengerAvgMs: nullable(count),
  controlTotalCostUsd: usd,
  challengerTotalCostUsd: usd,
  controlCostSource: costSource,
  challengerCostSource: costSource,
  controlAvgRepairs: nullable(number({ min: 0 })),
  controlAvgFindings: nullable(number({ min: 0 })),
  challengerAvgFindings: nullable(number({ min: 0 })),
});

export const abTestCard = object({
  runId,
  workflowSlug: name,
  workflowTitle: name,
  stepName: oneOf(ABTEST_STEPS),
  challenger: stepSlotConfig,
  initiatedBy: starter,
  state: oneOf(['running', 'completed', 'failed', 'stopped']),
  trials: array(trial),
  summary,
  /** How the owner or Lead settled it once it ended; null until then. */
  decision: nullable(object({ target: oneOf(ABTEST_APPLY_TARGETS), at: timestamp })),
  error: nullable(string()),
});

/** A completed or released slice that can be replayed: its landed commits, and whether its run recorded a Control for the step. */
export const abTestCandidate = object({ sliceId, code: nullable(name), title: name, landedFrom: name, landedTo: name, hasControl: boolean() });

export const abTestStart = {
  workflowSlug: name,
  stepName: oneOf(ABTEST_STEPS),
  challenger: stepSlotConfig,
  /** The slices replayed, at most ABTEST_MAX_SLICES; none takes the latest `count` (default ABTEST_MAX_SLICES), those with a Control first for a review. */
  sliceIds: optional(array(sliceId)),
  count: optional(number({ integer: true, min: 1, max: ABTEST_MAX_SLICES })),
  /** The chat the card goes in. */
  sessionId,
  initiatedBy: starter,
};

export type AbTestCard = Infer<typeof abTestCard>;
export type AbTestTrial = AbTestCard['trials'][number];
export type AbTestArm = NonNullable<AbTestTrial['control']>;
export type AbTestCandidate = Infer<typeof abTestCandidate>;
