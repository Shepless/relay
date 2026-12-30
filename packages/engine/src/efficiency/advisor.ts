// The Efficiency Advisor behind `efficiency.report`: fixed rules over the rollups, check stats and runner aborts, no
// model call, so the same history always gives the same suggestions in the same order.
import { describeProblem, ownerLabel, routeLabel, type ProblemParams, type ProblemReason, type RpcOutput } from '@relay-v3/contract';
import type { EfficiencyStore, HealthRun } from '@relay-v3/storage';
import { stripAnsi, VERDICT } from '../pipeline/log-excerpt';
import { CHANGED_FILES_ENV } from '../execution/check-execution';
import { isTestFile, rootedPath } from '../pipeline/scope-guard';
import type { StepRanking, StepTime } from './rollups';

/** Fewest dispatches a route needs before a rule judges it. */
const MIN_DISPATCHES = 3;
/** Below this share of prompt tokens read from cache, a route is re-sending its context each turn. */
const CACHE_BLEED_BELOW = 0.3;
/** A cheaper route within this many points of first-pass rate is as good. */
const PASS_RATE_TOLERANCE = 0.05;
/** A route is over-provisioned when an as-good one costs at most this share of it per dispatch. */
const CHEAPER_SHARE = 0.6;
/** How many of the slowest steps are named as bottlenecks. */
const TOP_BOTTLENECKS = 3;

type Report = RpcOutput<'efficiency.report'>;
type Suggestion = NonNullable<Report['suggestions']>[number];
type CheckStat = Report['checkStats'][number];
type RunnerAbortStat = ReturnType<EfficiencyStore['runnerAbortStats']>[number];

/** Fewest measured runs of a check before a resource rule (CPU, lease wait, memory) judges it. */
const MIN_MEASURED_RUNS = 3;
/** Fewest runs of a check before the duration and timeout rules judge it. */
const MIN_CHECK_RUNS = 3;
/** A check is oversubscribed when its CPU time over wall time exceeds its CPU budget by this factor. */
const OVERSUBSCRIBED_BY = 1.5;
/** A check is contended when it waits at least this long on average for its lease... */
const CONTENTION_WAIT_MS = 30_000;
/** ...and that wait is at least this share of how long it then runs. */
const CONTENTION_SHARE = 0.5;
/** A check flakes on timeouts when at least this share of its runs time out while others pass. */
const FLAKY_TIMEOUT_SHARE = 0.2;
/** Fewest timed-out runs before a check is called flaky. */
const MIN_TIMEOUTS = 2;
/** A check whose processes peak at this much resident memory is a memory hog. */
const HIGH_MEMORY_MB = 4_096;
/** A check that takes this long on average is slow. */
const SLOW_CHECK_MS = 5 * 60_000;
/** Fewest merge retests of a check before their overhead is judged. */
const MIN_RETESTS = 3;
/** Merge retests are overhead when at least this share fail (main moved under the slice and broke it)... */
const RETEST_FAIL_SHARE = 0.25;
/** ...or when they take at least this long in all. */
const RETEST_TOTAL_MS = 5 * 60_000;
/** Fewest finished dispatches on a runner and model before its abort rate is judged. */
const MIN_ABORT_DISPATCHES = 5;
/** A runner and model that abort at least this share of their dispatches are unreliable. */
const ABORT_RATE_AT = 0.2;

/** The bad-actor rules' inputs: each check command's stats and each runner and model's aborts over the report's window. */
export interface BadActorStats {
  readonly checkStats: readonly CheckStat[];
  readonly runnerAborts: readonly RunnerAbortStat[];
}

const routeOf = (row: StepRanking): string =>
  `${row.runner}/${row.model}${row.effort ? `@${row.effort}` : ''}${row.speed ? `:${row.speed}` : ''}`;
const percent = (rate: number): string => `${Math.round(rate * 100)}%`;
const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`;
const usd = (amount: number): string => `$${amount.toFixed(2)}`;
/** A shared problem sentence and its next step, as one line of advice. */
const worded = (reason: ProblemReason, params: ProblemParams): string => {
  const { body, nextStep } = describeProblem(reason, params);
  return nextStep === undefined ? body : `${body} ${nextStep}`;
};
const labelOf = (row: StepRanking): string => routeLabel(row);
const judged = (row: StepRanking): boolean => row.dispatches >= MIN_DISPATCHES;
/** A route with a real price: an unmetered one (Codex, an unreported runner) reads $0.00 and must never be compared as "cheaper". */
const priced = (row: StepRanking): boolean => row.costSource !== 'unknown' && row.avgCostUsd > 0;

/** Expected cost of one first-pass success: a dispatch's average cost over the share of first attempts that passed. */
const costPerPass = (row: StepRanking): number =>
  (row.firstPassRate !== null && row.firstPassRate > 0 ? row.avgCostUsd / row.firstPassRate : Infinity);

/** Ranking rows grouped by workflow step, in the order the rows came. */
function byStep(rows: readonly StepRanking[]): StepRanking[][] {
  const groups = new Map<string, StepRanking[]>();
  for (const row of rows) {
    const key = `${row.workflowSlug}\u0000${row.stepName}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

function cacheBleed(rows: readonly StepRanking[]): Suggestion[] {
  return rows
    .filter((row) => judged(row) && row.cacheHitRate !== null && row.cacheHitRate < CACHE_BLEED_BELOW)
    .map((row) => ({
      kind: 'cache_bleed', workflowSlug: row.workflowSlug, stepName: row.stepName, route: routeOf(row), instead: null,
      detail: `Only ${percent(row.cacheHitRate ?? 0)} of what the model read was reused: the start of its instructions keeps changing, so it pays to read them again.`,
    }));
}

/**
 * The cheapest judged route on the step that passes first time about as often as `row` for at most 60% of its cost,
 * and is no dearer per first-pass success (so it never contradicts `falseEconomy`). Only priced routes are compared.
 */
function asGoodAndCheaper(row: StepRanking, step: readonly StepRanking[]): StepRanking | undefined {
  const rate = row.firstPassRate;
  if (rate === null || !priced(row)) return undefined;
  return step
    .filter((other) => other !== row && judged(other) && priced(other) && other.firstPassRate !== null
      && other.firstPassRate >= rate - PASS_RATE_TOLERANCE && other.avgCostUsd <= row.avgCostUsd * CHEAPER_SHARE
      && costPerPass(other) <= costPerPass(row))
    .reduce<StepRanking | undefined>((best, other) => (!best || other.avgCostUsd < best.avgCostUsd ? other : best), undefined);
}

function overProvisioned(steps: readonly StepRanking[][]): Suggestion[] {
  return steps.flatMap((step) => step.filter(judged).flatMap((row): Suggestion[] => {
    const cheaper = asGoodAndCheaper(row, step);
    if (!cheaper) return [];
    const saving = (row.avgCostUsd - cheaper.avgCostUsd) * row.dispatches;
    return [{
      kind: 'over_provisioned', workflowSlug: row.workflowSlug, stepName: row.stepName, route: routeOf(row), instead: routeOf(cheaper),
      savingUsd: saving,
      detail: `${worded('cheaper_model_works', { model: labelOf(cheaper), cheaper: usd(cheaper.avgCostUsd), current: usd(row.avgCostUsd) })} About ${usd(saving)} saved over this period.`,
    }];
  }));
}

/** A route that is cheaper per dispatch than another on the step, yet dearer per first-pass success: its retries eat the saving. */
function falseEconomy(steps: readonly StepRanking[][]): Suggestion[] {
  const rated = (row: StepRanking): boolean => judged(row) && priced(row) && row.firstPassRate !== null;
  return steps.flatMap((step) => step.filter(rated).flatMap((row): Suggestion[] => {
    const better = step
      .filter((other) => other !== row && rated(other) && other.avgCostUsd > row.avgCostUsd && costPerPass(other) < costPerPass(row))
      .sort((a, b) => costPerPass(a) - costPerPass(b))[0];
    if (!better) return [];
    const perPass = Number.isFinite(costPerPass(row))
      ? `costs more for each first-time success (${usd(costPerPass(row))} against ${usd(costPerPass(better))})`
      : 'never got it right first time';
    return [{
      kind: 'false_economy', workflowSlug: row.workflowSlug, stepName: row.stepName, route: routeOf(row), instead: routeOf(better),
      detail: `Cheaper each run (${usd(row.avgCostUsd)} against ${usd(better.avgCostUsd)}) but it ${perPass}, so its retries cost more than they save.`,
    }];
  }));
}

const spent = (step: StepTime): number => step.activeMs + step.waitMs + step.heldMs;
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The steps that took the most time, slowest first (ties by workflow, then step); a step that took none is never one. */
function bottlenecks(steps: readonly StepTime[]): Suggestion[] {
  const total = steps.reduce((sum, step) => sum + spent(step), 0);
  const slowest = steps
    .filter((step) => spent(step) > 0)
    .sort((a, b) => spent(b) - spent(a) || compareText(a.workflowSlug, b.workflowSlug) || compareText(a.stepName, b.stepName))
    .slice(0, TOP_BOTTLENECKS);
  return slowest.map((step) => ({
    kind: 'bottleneck', workflowSlug: step.workflowSlug, stepName: step.stepName, route: null, instead: null,
    impactMs: step.waitMs + step.heldMs,
    detail: `${percent(spent(step) / total)} of all step time (${seconds(step.activeMs)} working, ${seconds(step.waitMs)} waiting, ${seconds(step.heldMs)} on hold).`,
  }));
}

/** The folder a check ran in when it is not the repository root. */
const subfolderOf = (check: CheckStat): string | undefined => (check.cwd === undefined || check.cwd === '.' ? undefined : check.cwd);

/** A suggestion about one check command in one folder and phase, the detail led by the folder and phase unless it is the root's initial check. */
const aboutCheck = (kind: Suggestion['kind'], check: CheckStat, detail: string, impactMs?: number): Suggestion => {
  const cwd = subfolderOf(check);
  const lead = [cwd, check.phase === 'initial' ? undefined : ownerLabel('checkPhase', check.phase)].filter((part) => part !== undefined).join(' · ');
  return {
    kind, workflowSlug: null, stepName: null, route: null, instead: null, command: check.command,
    ...(impactMs === undefined ? {} : { impactMs }),
    ...(cwd === undefined ? {} : { cwd }), detail: lead === '' ? detail : `${lead}: ${detail}`,
  };
};

/** The checks `keep` picks, worst (`measure` highest) first, ties by command, each turned into a suggestion. */
function worstChecks(checks: readonly CheckStat[], keep: (check: CheckStat) => boolean, measure: (check: CheckStat) => number,
  advise: (check: CheckStat) => Suggestion): Suggestion[] {
  return checks.filter(keep).sort((a, b) => measure(b) - measure(a) || compareText(a.command, b.command) || compareText(a.cwd ?? '.', b.cwd ?? '.')).map(advise);
}

/** CPU over wall time above its lease's budget: the check spawns more workers than it was given and slows its neighbours. */
const oversubscription = (check: CheckStat): number => (check.cpuParallelism ?? 0) / (check.avgCpuBudget ?? 1);
const checkOversubscribed = (checks: readonly CheckStat[]): Suggestion[] => worstChecks(checks,
  (check) => check.measuredRuns >= MIN_MEASURED_RUNS && check.cpuParallelism !== null && check.avgCpuBudget !== null
    && check.avgCpuBudget > 0 && check.cpuParallelism > check.avgCpuBudget * OVERSUBSCRIBED_BY,
  oversubscription,
  (check) => aboutCheck('check_oversubscribed', check,
    worded('check_uses_too_much', { used: (check.cpuParallelism ?? 0).toFixed(1), allowed: (check.avgCpuBudget ?? 0).toFixed(1) })));

const checkContention = (checks: readonly CheckStat[]): Suggestion[] => worstChecks(checks,
  (check) => check.measuredRuns >= MIN_MEASURED_RUNS && check.avgLeaseWaitMs !== null && check.avgLeaseWaitMs >= CONTENTION_WAIT_MS
    && check.avgLeaseWaitMs >= check.avgDurationMs * CONTENTION_SHARE,
  (check) => check.avgLeaseWaitMs ?? 0,
  (check) => aboutCheck('check_contention', check,
    `Waits ${seconds(check.avgLeaseWaitMs ?? 0)} on average (up to ${seconds(check.maxLeaseWaitMs ?? 0)}) for a free test slot before a ${seconds(check.avgDurationMs)} run${check.maxHostLoadPeak === null ? '' : `, while the computer’s load reached ${check.maxHostLoadPeak.toFixed(1)}`}. Run fewer slices at once, or use a quicker, narrower check.`,
    (check.avgLeaseWaitMs ?? 0) * check.measuredRuns));

const timeoutShare = (check: CheckStat): number => (check.runs > 0 ? check.timedOut / check.runs : 0);
const checkFlakyTimeouts = (checks: readonly CheckStat[]): Suggestion[] => worstChecks(checks,
  (check) => check.runs >= MIN_CHECK_RUNS && check.timedOut >= MIN_TIMEOUTS && check.passed > 0 && timeoutShare(check) >= FLAKY_TIMEOUT_SHARE,
  timeoutShare,
  (check) => aboutCheck('check_flaky_timeouts', check,
    `Timed out ${check.timedOut} of ${check.runs} runs yet passed ${check.passed}: a time limit that is only sometimes hit points to a busy computer or a stuck test, not the change. Find the slow test or allow it more time rather than changing code.`));

const checkHighMemory = (checks: readonly CheckStat[]): Suggestion[] => worstChecks(checks,
  (check) => check.measuredRuns >= MIN_MEASURED_RUNS && check.peakRssMb !== null && check.peakRssMb >= HIGH_MEMORY_MB,
  (check) => check.peakRssMb ?? 0,
  (check) => aboutCheck('check_high_memory', check,
    `Uses up to ${check.peakRssMb ?? 0} MB of memory${check.peakProcs === null ? '' : ` across ${check.peakProcs} processes`}. Ask Lead to make it use less, so other slices aren’t starved.`));

const checkSlow = (checks: readonly CheckStat[]): Suggestion[] => worstChecks(checks,
  (check) => check.runs >= MIN_CHECK_RUNS && check.avgDurationMs >= SLOW_CHECK_MS,
  (check) => check.avgDurationMs,
  (check) => aboutCheck('check_slow', check,
    `Takes ${seconds(check.avgDurationMs)} on average (longest ${seconds(check.maxDurationMs)}) over ${check.runs} runs, ${seconds(check.totalDurationMs)} in all: run only the affected tests when fixing, or split the tests into smaller groups.`,
    check.totalDurationMs));

const failShare = (check: CheckStat): number => (check.runs > 0 ? check.failed / check.runs : 0);
/** Retests after merging main that often fail or take long: the slice waits on main and is checked twice. */
const mergeRetestOverhead = (checks: readonly CheckStat[]): Suggestion[] => worstChecks(checks,
  (check) => check.phase === 'merge_retest' && check.runs >= MIN_RETESTS
    && (failShare(check) >= RETEST_FAIL_SHARE || check.totalDurationMs >= RETEST_TOTAL_MS),
  (check) => check.totalDurationMs,
  (check) => aboutCheck('merge_retest_overhead', check,
    `${check.runs} checks after merging main failed ${check.failed} (${percent(failShare(check))}) and took ${seconds(check.totalDurationMs)} in all. Merge slices that touch the same files one after another, or keep slices smaller.`,
    check.totalDurationMs));

function runnerAbortRate(aborts: readonly RunnerAbortStat[]): Suggestion[] {
  const label = (row: RunnerAbortStat): string => (row.model === null ? row.runner : `${row.runner}/${row.model}`);
  return aborts
    .filter((row) => row.dispatches >= MIN_ABORT_DISPATCHES && row.abortRate >= ABORT_RATE_AT)
    .sort((a, b) => b.abortRate - a.abortRate || b.dispatches - a.dispatches || compareText(label(a), label(b)))
    .map((row) => ({
      kind: 'runner_abort_rate', workflowSlug: null, stepName: null, route: label(row), instead: null, command: null,
      detail: worded('model_stops_early', { stopped: row.aborts, total: row.dispatches }),
    }));
}

/**
 * Suggestions from `rankings` (as `EfficiencyStore.stepRankings` orders them), `steps` (in any order) and, when given,
 * the bad-actor stats: cache bleed, over-provisioned routes, false-economy routes, the top bottlenecks, then
 * oversubscribed, contended, flaky-timeout, memory-hungry and slow checks, costly merge retests, then unreliable
 * runners, each worst first.
 */
export function adviseEfficiency(rankings: readonly StepRanking[], steps: readonly StepTime[], bad?: BadActorStats): Suggestion[] {
  const grouped = byStep(rankings);
  const checks = bad?.checkStats ?? [];
  return [
    ...cacheBleed(rankings), ...overProvisioned(grouped), ...falseEconomy(grouped), ...bottlenecks(steps),
    ...checkOversubscribed(checks), ...checkContention(checks), ...checkFlakyTimeouts(checks), ...checkHighMemory(checks),
    ...checkSlow(checks), ...mergeRetestOverhead(checks), ...runnerAbortRate(bad?.runnerAborts ?? []),
  ];
}

type CheckHealth = Report['checkHealth'];

/** A run this long is worth judging for waits or slowdown. */
const HEALTH_SLOW_MS = 60_000;
/** A long run using less than this share of its processor budget is mostly waiting. */
const WAITING_BELOW = 0.45;
/** Fewest long measured runs before a suite is called waiting. */
const MIN_WAITING_RUNS = 3;
/** The newest runs a suite is judged on, and how many earlier ones make one steady level. */
const HEALTH_SAMPLE = 10;
/** Waits and flakes are judged on this recent stretch, so a fixed one clears in days. */
export const HEALTH_WEEK_MS = 7 * 86_400_000;
/** A slowdown is judged on runs this recent, so a suite no longer run clears. */
const RECENT_MS = 30 * 86_400_000;
/** Recent runs this much slower than the best steady level are a slowdown. */
const SLOWDOWN_AT = 1.5;
/** Fewest recent runs left at normal host load for a slowdown to be judged. */
const MIN_RECENT_RUNS = 5;
/** A recent run that started above this multiple of the baseline's host load is not comparable. */
const BUSY_HOST_BY = 1.5;
/** A counted run of fewer tests is a narrowed or token run, never a full one. */
const MIN_FULL_TESTS = 50;
/** Slices an unchanged-then-passed repair of one test file must be seen on before it is called flaky. */
export const FLAKY_SLICES = 3;
/** Most entries each signal lists, worst first. */
const HEALTH_LISTED = 5;

interface TimedRun { readonly at: number; readonly ms: number; readonly load: number | null }
interface LongRun { readonly at: number; readonly ms: number; readonly cpuMs: number }

/** What a history is about: itself while short, else the hash of the blob holding it. Equal names are always kept alike, so either tells them apart. */
export type Kept<T extends object> = T | { readonly blob: string };
/** Answers what a kept name stands for; null when its blob is gone. */
export type OpenName = <T extends object>(identity: Kept<T>) => T | null;
/** One signal's entry before its name is opened. */
type Unnamed<T, K extends keyof T> = Omit<T, K> & { readonly identity: Kept<Pick<T, K>> };
type Wait = Unnamed<CheckHealth['waits'][number], 'cwd' | 'command'>;
type Slowdown = Unnamed<CheckHealth['slowdowns'][number], 'cwd' | 'command'> & Pick<SuiteHistory, 'cpuBudget'>;
type Flake = Unnamed<CheckHealth['flakes'][number], 'file'>;
type Machine = Unnamed<NonNullable<CheckHealth['machines']>[number], 'workerId'>;

/** What is kept of one command run in one folder on one processor grant: a fixed size, however often it runs. */
export interface SuiteHistory {
  readonly identity: Kept<Pick<HealthRun, 'cwd' | 'command'>>;
  /** Runs on different grants never compare; null when none was given. */
  readonly cpuBudget: number | null;
  readonly lastAt: number;
  /** The fastest median of any full block of runs before `recent`: it outlives the runs it came from, so a slow creep still shows. */
  readonly steady: { readonly ms: number; readonly load: number | null } | null;
  /** Runs that left `recent` and do not fill a block yet. */
  readonly block: readonly TimedRun[];
  /** The newest comparable runs, oldest first. */
  readonly recent: readonly TimedRun[];
  /** The newest long runs that measured their processor use, oldest first. */
  readonly long: readonly LongRun[];
}

/** One test file, from the repository root, and when each slice last saw it fail and then pass with nothing changed. */
export interface FlakeHistory {
  readonly identity: Kept<{ readonly file: string }>;
  readonly slices: Readonly<Record<string, number>>;
}

/** One worker machine, and when each slice last had its failed check overruled by a passing run on this computer. */
export interface MachineHistory {
  readonly identity: { readonly workerId: string };
  readonly slices: Readonly<Record<string, number>>;
}

const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** A command that names the changed-file list may have run only part of its tests in a step, so only its runs no step made compare. */
const isFullRun = (run: HealthRun): boolean =>
  (run.dispatchId === null || !run.command.includes(CHANGED_FILES_ENV)) && (run.passed === null || run.passed >= MIN_FULL_TESTS);

function withLongRun(long: SuiteHistory['long'], run: HealthRun): SuiteHistory['long'] {
  if (run.durationMs < HEALTH_SLOW_MS || run.cpuMs === null || run.cpuBudget === null) return long;
  return [...long, { at: run.createdAt, ms: run.durationMs, cpuMs: run.cpuMs }].slice(-HEALTH_SAMPLE);
}

/** The better of `steady` and a full block's level. */
function steadier(steady: SuiteHistory['steady'], block: readonly TimedRun[]): SuiteHistory['steady'] {
  const ms = median(block.map((run) => run.ms))!;
  return steady && steady.ms <= ms ? steady : { ms, load: median(block.flatMap((run) => run.load ?? [])) };
}

/** `history` (undefined: its first run) with the later passing `run` of the same command, folder and grant added. */
export function addRun(history: SuiteHistory | undefined, run: HealthRun): SuiteHistory {
  const { cwd, command, cpuBudget, createdAt: lastAt } = run;
  const kept = history ?? { identity: { cwd, command }, cpuBudget, lastAt, steady: null, block: [], recent: [], long: [] };
  const next = { ...kept, lastAt, long: withLongRun(kept.long, run) };
  if (!isFullRun(run)) return next;
  const runs = [...kept.recent, { at: lastAt, ms: run.durationMs, load: run.hostLoadBefore }];
  const recent = runs.slice(-HEALTH_SAMPLE);
  const block = [...kept.block, ...runs.slice(0, -HEALTH_SAMPLE)];
  if (block.length < HEALTH_SAMPLE) return { ...next, recent, block };
  return { ...next, recent, block: [], steady: steadier(kept.steady, block) };
}

/** A suite's finding, `cleared` when its runs show it has none, or `unknown` when too few of them can tell. */
type Judged<T> = T | 'cleared' | 'unknown';
const foundIn = <T extends object>(judged: Judged<T>): T[] => (typeof judged === 'string' ? [] : [judged]);

/** Too few long runs to judge a wait: it is over only if the suite still runs, and no longer takes long. */
function withoutLongRuns(grants: readonly SuiteHistory[], now: number): 'cleared' | 'unknown' {
  const week = grants.flatMap((grant) => grant.recent).filter((run) => run.at >= now - HEALTH_WEEK_MS);
  return week.length >= MIN_WAITING_RUNS && week.every((run) => run.ms < HEALTH_SLOW_MS) ? 'cleared' : 'unknown';
}

/** One command's long runs on every grant, each against its own budget. */
function waitingSuite(grants: readonly SuiteHistory[], now: number): Judged<Wait> {
  const long = grants
    .flatMap((grant) => grant.long.map((run) => ({ ...run, budget: grant.cpuBudget! })))
    .filter((run) => run.at >= now - HEALTH_WEEK_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, HEALTH_SAMPLE);
  if (long.length < MIN_WAITING_RUNS) return withoutLongRuns(grants, now);
  const total = long.reduce((sum, run) => sum + run.ms, 0);
  const cpuParallelism = long.reduce((sum, run) => sum + run.cpuMs, 0) / total;
  const avgCpuBudget = long.reduce((sum, run) => sum + run.budget * run.ms, 0) / total;
  if (cpuParallelism >= WAITING_BELOW * avgCpuBudget) return 'cleared';
  return { identity: grants[0]!.identity, runs: long.length, avgDurationMs: Math.round(total / long.length), cpuParallelism, avgCpuBudget };
}

function slowedGrant({ identity, cpuBudget, steady, recent }: SuiteHistory, now: number): Judged<Slowdown> {
  if (!steady) return 'unknown';
  const { ms: baselineMs, load } = steady;
  const comparable = recent.filter((run) => run.at >= now - RECENT_MS
    && (load === null || run.load === null || run.load <= load * BUSY_HOST_BY));
  if (comparable.length < MIN_RECENT_RUNS) return 'unknown';
  const recentMs = median(comparable.map((run) => run.ms))!;
  if (recentMs < HEALTH_SLOW_MS || recentMs < baselineMs * SLOWDOWN_AT) return 'cleared';
  return { identity, cpuBudget, runs: comparable.length, recentMs: Math.round(recentMs), baselineMs: Math.round(baselineMs) };
}

const slowedBy = ({ recentMs, baselineMs }: Slowdown): number => recentMs / baselineMs;

// Only a single relative file in the verdict's subject position is evidence. Test names,
// assertion messages and stack traces can all mention unrelated files under tests/.
const FAILED_SUBJECT = /^\s*(?:\[[^\]\n]*\]\s*)?(?:FAIL(?:ED)?|ERROR)\s+(?:\.\/)?((?:[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*\/)*[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*\.[a-zA-Z]\w{0,7})(?:::|\s+>\s|\s+-\s|\s*$)/u;

export function failingTestFiles(cwd: string, output: string): string[] {
  const files = new Set<string>();
  for (const line of stripAnsi(output).split('\n')) {
    if (!VERDICT.test(line)) continue;
    const file = FAILED_SUBJECT.exec(line)?.[1];
    if (file && isTestFile(file)) files.add(rootedPath(cwd, file));
  }
  return [...files];
}

/** A strike history seen on `FLAKY_SLICES` slices this week is a finding: a flaky file, or an unreliable machine. */
const struck = <I extends object>({ identity, slices }: { readonly identity: I; readonly slices: Readonly<Record<string, number>> }, now: number) => {
  const seen = Object.values(slices).filter((at) => at >= now - HEALTH_WEEK_MS);
  return seen.length < FLAKY_SLICES ? [] : [{ identity, slices: seen.length, lastSeenAt: Math.max(...seen) }];
};

const nameKey = ({ identity }: { readonly identity: object }): string => JSON.stringify(identity);

/** Every finding of the three Check Health signals, each worst first, its name not yet opened. A slowdown is one grant's. */
export interface CheckFindings {
  readonly waits: readonly Wait[];
  readonly slowdowns: readonly Slowdown[];
  readonly flakes: readonly Flake[];
  readonly machines: readonly Machine[];
}

/** Each command's histories, one per grant, in order of its name. */
function byCommand(suites: Iterable<SuiteHistory>): SuiteHistory[][] {
  const commands = new Map<string, SuiteHistory[]>();
  for (const suite of suites) {
    const key = nameKey(suite);
    commands.set(key, [...(commands.get(key) ?? []), suite]);
  }
  return [...commands].sort(([a], [b]) => compareText(a, b)).map(([, grants]) => grants);
}

export function checkFindingsOf(
  suites: Iterable<SuiteHistory>, flakes: Iterable<FlakeHistory>, now: number, machines: Iterable<MachineHistory> = [],
): CheckFindings {
  const groups = byCommand(suites);
  return {
    waits: groups.flatMap((grants) => foundIn(waitingSuite(grants, now))).sort((a, b) => b.avgDurationMs - a.avgDurationMs),
    slowdowns: groups.flat().flatMap((grant) => foundIn(slowedGrant(grant, now))).sort((a, b) => slowedBy(b) - slowedBy(a)),
    flakes: [...flakes].flatMap((flake) => struck(flake, now))
      .sort((a, b) => b.slices - a.slices || compareText(nameKey(a), nameKey(b))),
    machines: [...machines].flatMap((machine) => struck(machine, now))
      .sort((a, b) => b.slices - a.slices || compareText(nameKey(a), nameKey(b))),
  };
}

/** The histories not known to be clear of a wait (one for each command) or of a slowdown: found, or with too few runs to tell. */
export function unclearedSuites(suites: Iterable<SuiteHistory>, now: number): Record<'waits' | 'slowdowns', readonly SuiteHistory[]> {
  const groups = byCommand(suites);
  return {
    waits: groups.filter((grants) => waitingSuite(grants, now) !== 'cleared').map((grants) => grants[0]!),
    slowdowns: groups.flat().filter((grant) => slowedGrant(grant, now) !== 'cleared'),
  };
}

/** The findings that are shown: at most `HEALTH_LISTED` of each signal, a command's slowdown on its worst grant only. */
export function listedFindings({ waits, slowdowns, flakes, machines }: CheckFindings): CheckFindings {
  const worst = new Map<string, Slowdown>();
  for (const slow of slowdowns) if (!worst.has(nameKey(slow))) worst.set(nameKey(slow), slow);
  return { waits: waits.slice(0, HEALTH_LISTED), slowdowns: [...worst.values()].slice(0, HEALTH_LISTED), flakes: flakes.slice(0, HEALTH_LISTED), machines: machines.slice(0, HEALTH_LISTED) };
}

/** The listed findings with their names opened, and only theirs; no model call. */
export function checkHealthOf(findings: CheckFindings, open: OpenName): CheckHealth {
  const named = <T extends object, S extends object>(found: readonly (S & { readonly identity: Kept<T> })[]) =>
    found.flatMap(({ identity, ...stats }) => {
      const name = open(identity);
      return name ? [{ ...name, ...stats }] : [];
    });
  const { waits, slowdowns, flakes, machines } = listedFindings(findings);
  const timed = slowdowns.map(({ identity, runs, recentMs, baselineMs }) => ({ identity, runs, recentMs, baselineMs }));
  // Left out when none, so a project without a flagged machine keeps its report and stored alert as they were.
  return { waits: named(waits), slowdowns: named(timed), flakes: named(flakes), ...(machines.length > 0 ? { machines: named(machines) } : {}) };
}
