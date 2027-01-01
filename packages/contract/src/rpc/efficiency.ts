import { array, boolean, nullable, number, object, oneOf, optional, string } from '../schema';
import { REVIEW_VERDICTS } from '../pipeline';
import { COST_SOURCES } from '../pricing';
import { count, effort, lifecycleState, name, procedure, runId, runner, sessionId, sliceHold, sliceId, sliceKind, speed, timestamp, workflowKind } from './common';

const rate = nullable(number({ min: 0, max: 1 }));
const usd = number({ min: 0 });
/** Where a figure's dollars came from: the runner's own report, Relay's price list, both, or neither. */
const costSource = oneOf(COST_SOURCES);
/**
 * When a check ran: the first test of a slice's change (`initial`), the retest after merging main into it
 * (`merge_retest`), or a baseline of main with no step behind it.
 */
export const CHECK_PHASES = ['initial', 'merge_retest', 'baseline'] as const;

/** What one model, at one effort and speed, did on one step of one workflow: how often it passed first time, and its cost. */
const stepModelRanking = object({
  workflowSlug: name,
  workflowKind,
  stepName: name,
  stepType: name,
  runner,
  model: name,
  effort: nullable(effort),
  speed: nullable(speed),
  dispatches: count,
  firstAttemptCount: count,
  firstAttemptCostUsd: usd,
  firstAttemptActiveMs: count,
  firstAttemptTokens: count,
  firstPassCount: count,
  firstPassRate: rate,
  /** Share of first-attempt runs starting on this route that ultimately passed after retries/repairs; null when no first attempt ran. */
  finalPassRate: rate,
  repairCount: count,
  repairRate: rate,
  totalCostUsd: usd,
  reportedCostUsd: usd,
  estimatedCostUsd: usd,
  costSource,
  avgCostUsd: usd,
  /** Average first-attempt cost plus rework/repair/re-review cost caused by this route; null when no first attempt was priced. */
  effectiveCostUsd: nullable(usd),
  /** Total rework/repair/re-review cost attributed to failed first attempts on this route. */
  reworkCostUsd: usd,
  /** Total active milliseconds spent in rework/repair/re-review dispatches attributed to failed first attempts on this route. */
  reworkActiveMs: count,
  reworkTokens: count,
  totalActiveMs: count,
  avgActiveMs: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  /** Over runners that report cache tokens only; null when none did. */
  cacheHitRate: rate,
});

/** The window and filters the rankings and the report narrow by; every one optional. */
const rankingFilter = {
  workflowSlug: optional(name),
  workflowKind: optional(workflowKind),
  stepName: optional(name),
  sliceKind: optional(sliceKind),
  since: optional(timestamp),
  until: optional(timestamp),
};

/**
 * How one check command ran in one phase, in one folder of the repository, over a window: its runs and how they ended, how long they took, and, over the runs the
 * engine measured, the lease wait, CPU budget and use, peak memory and processes, and the host's load. A measure is null
 * when no run in the window recorded it. `cpuParallelism` is CPU time over wall time: above `avgCpuBudget`, the check
 * runs more in parallel than its lease allows.
 */
const checkStat = object({
  /** The repo-relative folder the command ran in; absent or `.` for the repository root. */
  cwd: optional(string(1)),
  command: string(1),
  phase: oneOf(CHECK_PHASES),
  runs: count,
  passed: count,
  failed: count,
  timedOut: count,
  didNotRun: count,
  totalDurationMs: count,
  avgDurationMs: count,
  maxDurationMs: count,
  measuredRuns: count,
  avgLeaseWaitMs: nullable(count),
  maxLeaseWaitMs: nullable(count),
  avgCpuBudget: nullable(number({ min: 0 })),
  cpuMs: nullable(count),
  cpuParallelism: nullable(number({ min: 0 })),
  peakRssMb: nullable(count),
  peakProcs: nullable(count),
  avgHostLoadBefore: nullable(number({ min: 0 })),
  maxHostLoadPeak: nullable(number({ min: 0 })),
});

/**
 * Check Health as of the last check a slice finished, whatever window the report covers: the worst few of each signal.
 * Empty lists mean nothing was found or Relay cannot tell.
 */
const checkHealth = object({
  /** Suites whose long runs mostly wait (disk, timers, one-at-a-time steps) instead of using their processors. */
  waits: array(object({ cwd: string(), command: string(), runs: count, avgDurationMs: count, cpuParallelism: number({ min: 0 }), avgCpuBudget: number({ min: 0 }) })),
  /** Commands whose recent comparable full runs take far longer than their best steady level on as many processors. */
  slowdowns: array(object({ cwd: string(), command: string(), runs: count, recentMs: count, baselineMs: count })),
  /** Test files (from the repository root) that failed, then passed though the repair changed nothing, on several slices this week. */
  flakes: array(object({ file: string(), slices: count, lastSeenAt: timestamp })),
  /** Worker machines whose checks keep failing where the same checks pass on another computer, with the slices each affected. */
  machines: optional(array(object({ workerId: name, slices: count, lastSeenAt: timestamp }))),
});

/** The Efficiency Advisor's rules: the model-route rules and the bad-actor rules over checks and runner aborts. */
const EFFICIENCY_SUGGESTION_KINDS = [
  'cache_bleed', 'over_provisioned', 'false_economy', 'bottleneck',
  'check_oversubscribed', 'check_contention', 'check_flaky_timeouts', 'check_high_memory', 'check_slow', 'merge_retest_overhead',
  'runner_abort_rate',
] as const;

/**
 * One suggestion: what it is about (a workflow step, a route `runner/model@effort:speed`, a check command), what to use
 * instead when there is something, and why, in a sentence. Fields that do not apply are null.
 */
const suggestion = object({
  kind: oneOf(EFFICIENCY_SUGGESTION_KINDS),
  workflowSlug: nullable(name),
  stepName: nullable(name),
  route: nullable(name),
  instead: nullable(name),
  command: optional(nullable(string(1))),
  /** The folder `command` ran in when it is not the repository root. */
  cwd: optional(string(1)),
  /** Estimated saving over the report window, only for a priced alternative. */
  savingUsd: optional(usd),
  /** Time affected over the window (wait, check runtime or retest overhead), not a guaranteed saving. */
  impactMs: optional(count),
  detail: string(),
});

/** Newest releases, each rolled up over its slices; a figure no slice could measure is null, never 0. */
const releaseEfficiency = object({
  releaseId: name,
  version: nullable(name),
  title: string(),
  milestoneCode: nullable(name),
  milestoneTitle: string(),
  state: name,
  createdAt: timestamp,
  releasedAt: nullable(timestamp),
  sliceCount: count,
  costedSliceCount: count,
  measuredSliceCount: count,
  totalCostUsd: nullable(usd),
  costPerSliceUsd: nullable(usd),
  reportedCostUsd: usd,
  estimatedCostUsd: usd,
  costSource,
  avgDeliveryMs: nullable(count),
  medianDeliveryMs: nullable(count),
  firstPassRate: rate,
  reworkRate: rate,
  repairDispatches: count,
});

const costSplit = { costUsd: usd, reportedCostUsd: usd, estimatedCostUsd: usd, costSource };

/** Everything spent in the window, by kind of work (Lead Chat included) and by delivery phase. */
const spend = object({
  totalCostUsd: usd,
  reportedCostUsd: usd,
  estimatedCostUsd: usd,
  costSource,
  uncostedTurns: count,
  categories: array(object({
    category: oneOf(['delivery', 'playbook', 'release', 'worker', 'lead_chat']),
    dispatches: count,
    turns: count,
    ...costSplit,
    activeMs: count,
    inputTokens: count,
    outputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    cacheHitRate: rate,
  })),
  phases: array(object({
    phase: oneOf(['build', 'review', 'repair', 'test', 'merge', 'playbook', 'release', 'worker', 'lead_chat']),
    dispatches: count,
    ...costSplit,
    activeMs: count,
  })),
});

/** Where delivery time went in the window: model time, checks by phase, lease waits, and queue and hold waits. */
const timeSplit = object({
  llmActiveMs: count,
  llmWaitMs: count,
  initialCheckMs: count,
  mergeRetestMs: count,
  baselineCheckMs: count,
  checkLeaseWaitMs: count,
  queueWaitMs: count,
  holdWaitMs: count,
  /**
   * How many slices built at once (active and not held), and why they queued: `depWaitMs + readyWaitMs` is
   * `queueWaitMs`, the first while a prerequisite was still unmerged, the rest ready but not yet admitted. Absent when
   * the history is too large or inconsistent to estimate from.
   */
  parallelism: optional(object({
    /** Null, like `singleSlicePct`, when nothing built. */
    avgConcurrency: nullable(number({ min: 0 })),
    peakConcurrency: count,
    /** 0..100: the share of build time with exactly one slice building. */
    singleSlicePct: nullable(number({ min: 0, max: 100 })),
    depWaitMs: count,
    readyWaitMs: count,
    slicesBuilt: count,
  })),
});

/** `failureKind` is a free name, not today's kinds, so a retired kind in old rows still parses. */
const failureStat = object({ failureKind: name, count, timeLostMs: count, costLostUsd: usd });
const verdictStat = object({ verdict: oneOf(REVIEW_VERDICTS), count, totalActiveMs: count, totalCostUsd: usd });

/** One runner and model's tokens, cost and prompt cache hit rate; null when none of its dispatches reported its cache. */
const modelCacheStat = object({
  runner,
  model: name,
  dispatches: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  thoughtTokens: count,
  totalCostUsd: usd,
  reportedCostUsd: usd,
  estimatedCostUsd: usd,
  costSource,
  cacheHitRate: rate,
});

/** One slice of a release: what it cost and how it went. A null cost, rate or time is unmeasured, never 0. */
const releaseSlice = object({
  sliceId: name,
  title: string(),
  sliceKind: name,
  state: lifecycleState,
  hold: nullable(sliceHold),
  workflowSlug: nullable(name),
  deliveryMs: nullable(count),
  activeMs: count,
  costUsd: nullable(usd),
  costSource,
  dispatches: count,
  repairs: count,
  firstPass: nullable(boolean()),
  finalVerdict: nullable(name),
});

/** A check run inside one step: how long it took, what it waited for, and the CPU and memory it used (null when never measured). */
const waterfallCheckRun = object({
  checkRunId: count,
  cwd: optional(string(1)),
  command: string(1),
  outcome: name,
  classification: nullable(name),
  phase: oneOf(CHECK_PHASES),
  durationMs: count,
  leaseWaitMs: nullable(count),
  cpuMs: nullable(count),
  peakRssMb: nullable(count),
  peakProcs: nullable(count),
});

const waterfallStep = object({
  dispatchId: name,
  /** The worker session that ran the step (its latest, when it had several); absent when none was recorded. */
  sessionId: optional(nullable(sessionId)),
  stepName: name,
  stepType: name,
  role: nullable(name),
  attempt: count,
  /** As a run history step's (`annotateParallelDispatches`). */
  round: optional(count),
  lane: optional(count),
  laneCount: optional(count),
  runner: nullable(name),
  model: nullable(name),
  effort: nullable(name),
  state: name,
  outcome: nullable(name),
  verdict: nullable(name),
  failureKind: nullable(name),
  summary: nullable(string()),
  costUsd: nullable(usd),
  costSource,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  thoughtTokens: count,
  activeMs: count,
  waitMs: count,
  createdAt: timestamp,
  endedAt: nullable(timestamp),
  checkRuns: array(waterfallCheckRun),
});

const waterfallRun = object({ runId: name, state: name, createdAt: timestamp, endedAt: nullable(timestamp), workflowSlug: nullable(name) });

const waterfallEvent = object({
  eventId: count,
  kind: name,
  fromState: nullable(name),
  toState: nullable(name),
  actor: string(),
  runId: nullable(name),
  dispatchId: nullable(name),
  at: timestamp,
});

/** What the chosen run took in all, every step counted whether or not the step limit shows it. */
const waterfallSummary = object({
  deliveryMs: nullable(count),
  queueWaitMs: nullable(count),
  holdWaitMs: nullable(count),
  llmActiveMs: count,
  checkDurationMs: count,
  checkLeaseWaitMs: count,
  costUsd: nullable(usd),
  reportedCostUsd: usd,
  estimatedCostUsd: usd,
  costSource,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  thoughtTokens: count,
  cacheHitRate: rate,
});

/** How many rows a drill-down returns at most: its own bound, so the report stays small however long the history. */
const drillLimit = optional(number({ integer: true, min: 1, max: 100 }));

/** Efficiency: what a run spent, and how each model ranks on each workflow step. */
export const EFFICIENCY_PROCEDURES = {
  'efficiency.runMeasures': procedure(
    object({ runId }),
    object({ activeMs: count, waitMs: count, heldMs: count, tokens: count, costUsd: usd }),
  ),
  'efficiency.stepRankings': procedure(object(rankingFilter), object({ rows: array(stepModelRanking) })),
  /**
   * The one efficiency report the Lead tool and the Efficiency screen both read, over `[since, until)` (by default the
   * last 30 days): the step rankings, each check command's stats by phase, the spend, time, failure, verdict and
   * model cache rollups, the newest `releaseLimit` releases (20 by default; not narrowed by the window), and the
   * advisor's suggestions unless `includeSuggestions` is false.
   */
  'efficiency.report': procedure(
    object({ ...rankingFilter, includeSuggestions: optional(boolean()), releaseLimit: optional(number({ integer: true, min: 1, max: 50 })) }),
    object({
      since: timestamp,
      until: timestamp,
      rows: array(stepModelRanking),
      checkStats: array(checkStat),
      checkHealth,
      releases: array(releaseEfficiency),
      spend,
      timeSplit,
      failures: array(failureStat),
      verdicts: array(verdictStat),
      cacheByModel: array(modelCacheStat),
      suggestions: optional(array(suggestion)),
    }),
  ),
  /** One release's first `limit` slices (50 by default) with what each cost and how it went; fails when there is no such release. */
  'efficiency.releaseSlices': procedure(
    object({ releaseId: name, limit: drillLimit }),
    object({ releaseId: name, version: nullable(name), title: string(), totalSlices: count, truncated: boolean(), slices: array(releaseSlice) }),
  ),
  /**
   * One slice's step waterfall: its runs, the first `limit` steps (50 by default) of `runId` (else its newest run) with
   * their check runs, and its latest events; fails when there is no such slice.
   */
  'efficiency.sliceWaterfall': procedure(
    object({ sliceId, runId: optional(runId), limit: drillLimit }),
    object({
      sliceId: name,
      title: string(),
      sliceKind: name,
      state: lifecycleState,
      hold: nullable(sliceHold),
      releaseId: nullable(name),
      runId: nullable(name),
      runs: array(waterfallRun),
      summary: waterfallSummary,
      steps: array(waterfallStep),
      events: array(waterfallEvent),
      truncated: boolean(),
    }),
  ),
} as const;
