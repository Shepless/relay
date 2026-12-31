// ArchitectureService: cached zero-token snapshots, sparkline history, "Keep as-is" suppressions,
// debounced post-merge scans, code-reading AI passes (map, saved as soon as it is drawn, then quality review) under `agent` leases (one
// for a whole Fast review, one per pass of a Deep audit, whose passes run side by side and save each answer),
// live multi-stage checking progress, cancel support, and compact RPC views.
import { defaultScheduleForAutoRefresh, deepOptionsProblem, findingAreaOf, type ArchitectureAuditSchedule, type ArchitectureFindingArea, type ArchitectureWindowDays, type RpcHandlerMap, type RpcOutput, type StepSlotConfig, type ViewPatch } from '@relay-v3/contract';
import { ItemPayloads, sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { liveLeadChatSql } from '../acp/usage-sync';
import { AcpSession, type AcpSessionOptions } from '../acp/session';
import { AccountError } from '../execution/agent-launch';
import { runnerLaunch, secretEnvFor, spawnRunner } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { runGit } from '../git/git';
import type { Worktrees } from '../git/worktrees';
import type { Leased, ResourceBudget } from '../pipeline/containment';
import { DeliveryDeferred } from '../events/dispatcher';
import type { Subscription } from '../events/subscription';
import { architectureRoute, overrideProblem } from '../routing/router';
import { messageOf, payloadOf } from '../views/chat-items';
import { BACKGROUND_OWNER } from '../views/chat-reads';
import { baselineReview, type AuditHeader, type SlotAnswer } from './audit-checkpoint';
import { AuditJournal, dropSupersededAudits } from './audit-journal';
import { preflightDeep, unplanned, type DeepOverrides, type DeepPlan, type FrozenAudit, type Preflight } from './audit-preflight';
import { AuditProgress, type AuditPass } from './audit-progress';
import { askAuditPass, auditOutcome, type AuditContext, type AuditOutcome, type PassLaunch } from './audit-run';
import {
  buildBlueprintPrompt, buildCheckingSteps, buildRepoInventory, extractToolCallTarget,
  countOpenAreas, mapSignature, mergeBlueprintData, parseBlueprintResponse, resolveBlueprintView, type RepoInventory,
} from './blueprint';
import { scheduleAudit } from './deep-review';
import {
  AUTO_REFRESH_RETRY_MS, isReviewVersionStale, mergeScopedQuality, reverifyStoredReviewQuotes, reviewedPaths, scopeReview, shouldAutoRecheckFast, shouldAutoRefreshDaily,
  stillQuoted,
} from './freshness';
import { summarizeArchitectureHealth } from './health-summary';
import {
  buildQualityReviewPrompt, finishQualityReview, parseQualityReviewResponse, passBudget, qualityLimits, splitAccepted, trimToVerified,
} from './quality-review';
import { addReadPaths, eligiblePaths, stillAudited, toolCallReads, unionReceipts } from './read-coverage';
import {
  endedCard, saveReviewProgress, settleInterruptedReviews, settleReview, watchReview,
  type ReviewCardRoute, type ReviewEnd,
} from './review-report';
import { boundViewSize, mapBaseline, type ArchitectureReviewData, type ReviewDepth } from './review';
import { scanProjectArchitecture, SCANNER_VERSION } from './scanner';
import {
  addActiveReview, ADD_REVIEW_SESSION, CLOSE_REVIEW_SESSION, ENSURE_BACKGROUND_OWNER, LAST_ASSISTANT_ITEM, LAST_TOOL_CALL_ITEM, TOOL_CALL_ITEMS,
  listedFindingCount, isArchitectureEnabled, latestScannerVersion, latestSnapshotRow, parseStoredSnapshot,
  latestReview, nextScheduledRunAt, readAuditScheduleConfig, readAutoRefresh, readHistory, readViewSettings, readSuppressions, recordAutoRefresh, saveSnapshotRow, setArchitectureEnabled,
  latestSnapshotId, markPublished, reviewDetail, writeAutoRefresh, saveSkippedAudit, setAuditSchedule, updateSnapshotReview, upsertSuppression, writeSnapshotReview,
  type StoredSnapshot, type SuppressionEntry,
} from './store';

type ArchitectureView = RpcOutput<'architecture.get'>;
type CheckingProgress = ArchitectureView['checking'];
type CheckingFile = CheckingProgress['files'][number];

const DEFAULT_WINDOW_DAYS: ArchitectureWindowDays = 30;
const DEFAULT_DEBOUNCE_MS = 250;
const MAX_CHECKING_FILES = 24;
const PASS_TIMEOUT_MS = 600_000;
/** How long a Deep pass waits for a host slot, and a whole audit may run; what it saved is resumed by the next one. */
const DEEP_SLOT_WAIT_MS = 300_000;
const DEEP_RUN_CAP_MS = 2 * 60 * 60 * 1_000;
/** A pass that says nothing for this long is stalled; anything it streams starts the wait again. */
const IDLE_TIMEOUT_MS = 300_000;
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;
const CANCEL_REASON = 'Blueprint update cancelled.';
/** Why `close` ends a review: nobody cancelled it, so its chats are told by the next engine's `recover`. */
const ENGINE_STOPPING = 'The engine is stopping.';
const FAST_RUNNING = 'A Fast review is already running. Wait for it to finish or cancel it, then start the Deep audit.';
const JSON_REPAIR_PROMPT = 'Your last reply could not be read as the JSON asked for. Do not read any more files. Send your answer again '
  + 'as ONE complete JSON object in exactly the shape requested above: no prose, no Markdown fences.';

type AnalyzeSnapshots = Parameters<typeof architectureRoute>[0] & {
  readonly secrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
};
/** One per tool call the model makes. */
interface AnalyzeProgressUpdate { readonly file?: string }
interface AnalyzePromptRequest {
  readonly pass: 'map' | 'quality' | 'reader' | 'synthesis';
  readonly depth: ReviewDepth;
  /** The model a Deep audit is pinned to for this pass; a Fast pass is routed at launch. */
  readonly route?: StepSlotConfig | undefined;
  /** False refuses every tool call: all the pass may judge is in its prompt. */
  readonly tools?: boolean;
  readonly prompt: string;
  readonly files: readonly string[];
  /** Where the model reads the code: a disposable worktree when `isolated`, else the repository itself. */
  readonly cwd: string;
  readonly isolated: boolean;
  /** The pass's own host slot's budget, which contains its runner; a Deep audit only. */
  readonly budget?: ResourceBudget | undefined;
  readonly signal: AbortSignal;
  readonly onProgress?: (update: AnalyzeProgressUpdate) => void;
  /** Names the session the pass runs in, and null once it has ended. */
  readonly onSession?: (sessionId: string | null) => void;
  /** Whether a reply can be used; a live session is asked once to resend one that cannot. */
  readonly validate?: (text: string) => boolean | Promise<boolean>;
}
interface AnalyzePromptResult {
  readonly text: string; readonly model: string | null;
  /** Paths the model's read tool calls named, as the runner sent them. */
  readonly reads?: readonly string[];
}
type ArchitectureAnalyzeRunner = (request: AnalyzePromptRequest) => Promise<AnalyzePromptResult>;

type ChangeBusConn = SqlConnection & {
  onChange?(listener: (change: { readonly table: string; readonly entityId: string | number }) => void): () => void;
};

interface ArchitectureServiceOptions {
  readonly conn: ChangeBusConn;
  readonly repoDir: string;
  /** Gives each AI review a throwaway checkout of the scanned commit; without it the review reads `repoDir` read-only. */
  readonly worktrees?: Pick<Worktrees, 'createReplay' | 'remove'>;
  readonly recordsDir?: string;
  readonly blobs?: BlobStore;
  readonly snapshots?: () => AnalyzeSnapshots;
  readonly lease?: Leased;
  /** The `agent` slot of a Deep pass, whose `lost` signal ends it once the slot is no longer certainly held; `lease` when unset. */
  readonly strictLease?: Leased;
  /** How many Deep reviewers may run at once; one when unset. The host still grants each its slot. */
  readonly parallelism?: () => number;
  readonly spawn?: AcpSessionOptions['spawn'];
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  readonly analyzeRunner?: ArchitectureAnalyzeRunner;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly maxFiles?: number;
  readonly maxCommits?: number;
}

interface AnalyzePassParams {
  readonly rowId: string; readonly stored: StoredSnapshot; readonly priorReview: ArchitectureReviewData | null;
  readonly targets: ReturnType<typeof pickReviewTargets>;
  readonly changedPaths: readonly string[]; readonly inventory: RepoInventory; readonly files: readonly CheckingFile[];
  readonly windowDays: ArchitectureWindowDays; readonly signal: AbortSignal;
  readonly depth: ReviewDepth;
  /** Why this review could not start, for the chats watching it. */
  readonly run: ReviewRun;
  /** The owner's "Keep as-is" choices as the review began. */
  readonly suppressions: ReadonlyMap<string, SuppressionEntry>;
  /** Set on a Fast update after an audit, which judges only the changed code. */
  readonly scoped: boolean;
  /** Every scanned file read by any pass of this review so far, as repo paths. */
  readonly reads: Set<string>;
  /** The run's clean checkout of the scanned commit: replies are verified against it, and a Fast review reads it. */
  readonly cwd: string;
  readonly isolated: boolean;
}

/** Where one AI pass's runner works. */
type Reviewer = Pick<AnalyzePromptRequest, 'cwd' | 'isolated' | 'budget'>;

/** What the owner or Lead asked of one Deep audit beyond its window. */
interface DeepRequest extends DeepOverrides {
  /** Confirms the plan it was shown; a plan that has since changed is not started. */
  readonly planId?: string | undefined;
}

/** The live review the work rail shows. */
type ArchitectureRailState = NonNullable<Extract<ViewPatch['view'], { name: 'workRail' }>['value']['architecture']>;

interface AsyncAnalyzeStart extends ReviewCardRoute {
  readonly started: true;
  readonly alreadyRunning: boolean;
  readonly runId: string;
  readonly depth: ReviewDepth;
}

/** One review under way. */
interface ReviewRun extends ReviewCardRoute {
  readonly runId: string;
  readonly depth: ReviewDepth;
  readonly windowDays: ArchitectureWindowDays;
  readonly startedAt: number;
  /** What `checking` reads as this review begins. */
  readonly checking: CheckingProgress;
  readonly request: DeepRequest;
  /** Why the audit was not started, when its plan did not allow it. */
  refusal?: string;
  /** Set when nothing needed reviewing, so no AI pass ran. */
  skipped?: true;
}

interface Analysis {
  readonly work: Promise<ArchitectureView>;
  readonly controller: AbortController;
  readonly run: ReviewRun;
}

const idleChecking = (): CheckingProgress => ({
  active: false, total: 0, done: 0, files: [], startedAt: null, error: null, steps: [], progressPct: 0,
});
const messageFrom = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const normalizeWindowDays = (value: number | undefined): ArchitectureWindowDays =>
  value === 7 || value === 30 || value === 90 ? value : DEFAULT_WINDOW_DAYS;

const OTHER_MODELS_RUNNING = 'A Deep audit with other models is already running. Wait for it to finish or cancel it first.';

/** Whether a request names a model the running audit was not started with; one that names none joins it. */
const conflicts = (running: DeepRequest, asked: DeepRequest): boolean => (['architectModel', 'readerModel'] as const)
  .some((role) => asked[role] !== undefined && JSON.stringify(asked[role]) !== JSON.stringify(running[role]));

/** Why a planned Deep audit must not start, or null. A plan that is already current starts nothing and is no refusal. */
function refusalOf(plan: DeepPlan, confirmed: string | undefined): string | null {
  if (plan.state === 'current') return null;
  if (plan.state === 'blocked') return plan.reason ?? 'This Deep audit cannot start.';
  if (confirmed !== undefined) return confirmed === plan.planId ? null : 'The plan has changed since it was shown. Check the new plan, then start it.';
  return null;
}

function assertDeepOptions(asked: Parameters<typeof deepOptionsProblem>[0]): void {
  const problem = deepOptionsProblem(asked);
  if (problem) throw new Error(problem);
}

/** A plan as it is shown once refused: with why, cut to the reason's bound. */
const refusedPlan = (plan: DeepPlan, refusal: string): DeepPlan => ({ ...plan, reason: refusal.slice(0, 240) });

/** What the schedule shows for an automatic audit that did not run. */
const skipReason = (plan: DeepPlan): string => `No automatic Deep audit: ${plan.reason ?? 'it cannot start.'}`.slice(0, 240);

/** A directory with nothing in it, for a pass that is handed everything in its prompt. */
async function inEmptyDir<T>(work: (dir: Pick<AnalyzePassParams, 'cwd' | 'isolated'>) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-audit-'));
  try {
    return await work({ cwd, isolated: true });
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch((error: unknown) => console.warn('relay-engine: removing an audit directory failed', error));
  }
}

type Settings = Pick<ArchitectureView, 'enabled' | 'autoRefresh' | 'lastAutoRefreshAt' | 'schedule' | 'nextRunAt'>;

/** How often a time-based Deep audit schedule is checked for being due. */
const SCHEDULE_TICK_MS = 60_000;

/** The open Lead chat to tell about a review the owner started; never creates one. */
function liveLeadSession(conn: SqlConnection): string | undefined {
  const found = conn.prepare(liveLeadChatSql).get() as { id: string } | undefined;
  return found?.id;
}

function emptyView(windowDays: ArchitectureWindowDays, checking: CheckingProgress, settings: Settings): ArchitectureView {
  return boundViewSize({
    ...settings, hasSnapshot: false, commitSha: null, reviewCommitId: null, historyUnavailable: false, hasBuildHistory: false, truncated: false,
    windowDays, scannedAt: null, fileCount: 0, healthPct: 100, watchPct: 0, troublePct: 0, troubleCount: 0, watchCount: 0,
    cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], changedFiles: 0, changedFilesSinceReview: 0,
    changedPathsSinceReview: [], systemSummary: null, review: null, parts: [], links: [], tiers: [], roles: [], flows: [],
    patterns: [], patternSummary: { goodCount: 0, rethinkCount: 0, mixedCount: 0, totalCount: 0 },
    coChangeGroups: [], findings: [], bugCount: 0, structureCount: 0, history: [], checking,
  });
}

function candidatePathsForInitialReview(stored: StoredSnapshot, suppressions: ReadonlyMap<string, SuppressionEntry>): string[] {
  const paths = new Set<string>();
  for (const finding of stored.findings) {
    if (suppressions.get(finding.key)?.keptAsIs) continue;
    paths.add(finding.path);
    for (const linked of finding.linkedFiles) paths.add(linked);
  }
  return [...paths].sort();
}

async function computeChangedSinceReview(
  repoDir: string, stored: StoredSnapshot, reviewCommitId: string | null,
  suppressions: ReadonlyMap<string, SuppressionEntry>, signal?: AbortSignal,
): Promise<string[]> {
  if (!reviewCommitId) return candidatePathsForInitialReview(stored, suppressions);
  try {
    if (!COMMIT_SHA.test(reviewCommitId)) throw new Error('Invalid architecture review commit');
    if (stored.commitSha?.toLowerCase() === reviewCommitId.toLowerCase()) return [];
    // Without renames a moved file also lists its old path, so findings on it are seen as touched.
    const output = await runGit(repoDir, ['diff', '--name-only', '--no-renames', `${reviewCommitId}..HEAD`], signal);
    return [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))].sort();
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('relay-engine: architecture diff failed, reviewing all candidates', error);
    return [...new Set([...candidatePathsForInitialReview(stored, suppressions), ...stored.files.map((file) => file.path)])].sort();
  }
}

/** What changed since the audited stamps were last brought up to date. A partly failed audit does that at its own commit,
 *  ahead of the last full review's. Without any commit to compare with, every file counts as changed. */
async function computeChangedSinceAudited(
  repoDir: string, stored: StoredSnapshot, changedSinceReview: readonly string[],
  suppressions: ReadonlyMap<string, SuppressionEntry>, signal: AbortSignal,
): Promise<readonly string[]> {
  const { review } = stored;
  if (!review?.auditedFiles) return [];
  // A partly finished audit brings the stamps up to its own commit, ahead of the last full review's.
  const partial = review.qualityPending && review.deepAudit?.state === 'partial' ? review.deepAudit.commitSha : null;
  const auditedAt = partial ?? review.reviewCommitId;
  if (auditedAt === null) return stored.files.map((file) => file.path);
  return auditedAt === review.reviewCommitId ? changedSinceReview : computeChangedSinceReview(repoDir, stored, auditedAt, suppressions, signal);
}

const intersectPaths = (partPath: string, changedPaths: readonly string[]): boolean => {
  if (partPath === '.') return changedPaths.length > 0;
  const prefix = partPath.endsWith('/') ? partPath : `${partPath}/`;
  return changedPaths.some((file) => file === partPath || file.startsWith(prefix));
};

function pickReviewTargets(
  stored: StoredSnapshot, review: ArchitectureReviewData | null,
  changedPaths: readonly string[], suppressions: ReadonlyMap<string, SuppressionEntry>,
) {
  const changedSet = new Set(changedPaths);
  const targetParts = stored.parts.filter((part) => !review?.parts[part.id] || intersectPaths(part.path, changedPaths));
  const targetFindings = stored.findings.filter((finding) => {
    if (suppressions.get(finding.key)?.keptAsIs) return false;
    return !review?.findings[finding.key] || changedSet.has(finding.path) || finding.linkedFiles.some((file) => changedSet.has(file));
  });
  return { targetParts, targetFindings, changedPaths };
}

const isMapDue = (stored: StoredSnapshot, review: ArchitectureReviewData | null): boolean =>
  !review?.systemSummary || !review.roles?.length || review.mapSignature !== mapSignature(stored.parts, stored.links);

/** What a map saved before any quality review carries in place of quality results. */
const NO_QUALITY_YET = { patterns: [], semanticFindings: [], reviewCommitId: null, reviewedAt: 0, model: null, blueprintVersion: 0, includesAudit: false };

/** The map is redrawn only when it is missing or the parts or their links changed; quality follows any code change. */
function duePasses(stored: StoredSnapshot, review: ArchitectureReviewData | null, changedPaths: readonly string[]) {
  const map = isMapDue(stored, review);
  // Reviews from before quote verification are redone once.
  const quality = map || Boolean(review?.qualityPending) || isReviewVersionStale(review) || changedPaths.length > 0;
  return { map, quality };
}

function collectCheckingFiles(
  targetParts: readonly StoredSnapshot['parts'][number][],
  targetFindings: readonly StoredSnapshot['findings'][number][],
  changedPaths: readonly string[],
): CheckingFile[] {
  const seen = new Set<string>();
  const add = (path: string): void => { if (path && !seen.has(path) && seen.size < MAX_CHECKING_FILES) seen.add(path); };
  for (const finding of targetFindings) add(finding.path);
  for (const path of changedPaths) add(path);
  for (const part of targetParts) for (const file of part.topFiles.slice(0, 2)) add(file.path);
  return [...seen].map((path) => ({ path, name: basename(path), status: 'pending' }));
}

/** A Fast update keeps what an audit found outside the changed code. An outdated review is redone whole. */
const isIncremental = (prior: ArchitectureReviewData | null): boolean => prior?.includesAudit === true && !isReviewVersionStale(prior);

/** Where one Fast pass sits in the progress bar. */
interface PassSlot {
  readonly start: number;
  readonly end: number;
}

/** Tool calls after which a pass shows half of its share: a pass's length is unknown, so it only ever nears the end. */
const HALFWAY_CALLS = 8;

/** The passes split 5-95% evenly. */
function passSlot(index: number, total: number): PassSlot {
  const at = (pass: number): number => 5 + Math.round((90 * pass) / total);
  return { start: at(index), end: at(index + 1) };
}

const passPct = ({ start, end }: PassSlot, calls: number): number =>
  start + Math.floor(((end - 1 - start) * calls) / (calls + HALFWAY_CALLS));

/** How one running pass shows in the progress. */
interface PassReporter {
  /** The pass has its host slot. */
  readonly granted: () => void;
  readonly session: (sessionId: string | null) => void;
  /** Absent on a Deep audit, which counts finished passes and not what each one reads. */
  readonly read?: (file: string | undefined) => void;
  /** The pass is over, with or without a verified answer. */
  readonly settle: (succeeded: boolean) => void;
}

/** What a saved review records about how its quality review ran; nothing for older reviews. */
const coverageOf = (review: ArchitectureReviewData | null) => ({
  ...(review?.depth === undefined ? {} : { depth: review.depth }),
  ...(review?.filesRead === undefined ? {} : { filesRead: review.filesRead }),
});

/** A review from an older reviewer never judged quality, so it is not reported as a quality check. */
function qualityCheckOf(
  review: ArchitectureReviewData | null, auditable: ReadonlySet<string>, changedSinceAudited: readonly string[],
): ArchitectureView['review'] {
  if (!review || isReviewVersionStale(review)) return null;
  return {
    reviewCommitId: review.reviewCommitId, reviewedAt: review.reviewedAt, model: review.model, systemSummary: review.systemSummary,
    ...coverageOf(review), ...(review.deepAudit ? { deepAudit: review.deepAudit } : {}),
    ...(review.auditedFiles === undefined ? {} : {
      filesAudited: Object.keys(stillAudited(review.auditedFiles, auditable, changedSinceAudited)).length,
    }),
  };
}

/** Snapshots saved before `hasBuildHistory` existed show it through their files. */
const hasBuildHistoryOf = (stored: StoredSnapshot): boolean => stored.hasBuildHistory ?? stored.files.some((f) => f.failedBuilds > 0);

function buildView(
  stored: StoredSnapshot, windowDays: ArchitectureWindowDays, suppressions: ReadonlyMap<string, SuppressionEntry>,
  changed: { readonly sinceReview: readonly string[]; readonly sinceAudited: readonly string[] },
  history: ArchitectureView['history'], checking: CheckingProgress, settings: Settings, area?: ArchitectureFindingArea,
): ArchitectureView {
  const review = stored.review ?? null;
  const auditable = eligiblePaths(stored.files);
  const { health: { parts, ...health }, findings } = summarizeArchitectureHealth(stored, suppressions);
  const blueprint = resolveBlueprintView(stored, review, findings);
  return boundViewSize({
    ...settings, hasSnapshot: true, commitSha: stored.commitSha, reviewCommitId: review?.reviewCommitId ?? null,
    historyUnavailable: stored.historyUnavailable, hasBuildHistory: hasBuildHistoryOf(stored), truncated: stored.truncated, windowDays, scannedAt: stored.scannedAt,
    fileCount: stored.fileCount, auditableFileCount: auditable.size, ...health, cycleCount: stored.cycleCount, cycles: stored.cycles,
    outdatedDocCount: stored.outdatedDocCount, outdatedDocs: stored.outdatedDocs, changedFiles: stored.changedFiles,
    changedFilesSinceReview: changed.sinceReview.length, changedPathsSinceReview: [...changed.sinceReview],
    systemSummary: review?.systemSummary || null,
    review: qualityCheckOf(review, auditable, changed.sinceAudited),
    parts, links: stored.links, ...blueprint, coChangeGroups: stored.coChangeGroups,
    // Filtered after health and the map are worked out, and before the size limit, so the chosen group keeps its room.
    findings: area ? findings.filter((f) => findingAreaOf(f) === area) : findings, ...countOpenAreas(findings), history, checking,
    ...(stored.deepPlan ? { deepPlan: stored.deepPlan } : {}),
  });
}

/** Runs `work` with a signal that also ends it, saying why, once an audit has run for {@link DEEP_RUN_CAP_MS}. */
async function withinRunCap<T>(signal: AbortSignal, work: (capped: AbortSignal) => Promise<T>): Promise<T> {
  const cap = new AbortController();
  const timer = setTimeout(
    () => cap.abort(new Error('The audit reached its two-hour limit. The next one continues from what was saved.')), DEEP_RUN_CAP_MS,
  );
  timer.unref();
  try {
    return await work(AbortSignal.any([signal, cap.signal]));
  } finally {
    clearTimeout(timer);
  }
}

/** What a pass may do: nothing without tools, anything in its own throwaway checkout, otherwise only read. */
function permissionsOf({ tools, isolated }: AnalyzePromptRequest): { readonly permissions?: 'none' | 'read-only' } {
  if (tools === false) return { permissions: 'none' };
  return isolated ? {} : { permissions: 'read-only' };
}

/** Reports each new tool call of a session as progress, until the returned function is called. */
function watchToolCalls(
  conn: ArchitectureServiceOptions['conn'], blobs: BlobStore, sessionId: string, { onProgress, cwd }: AnalyzePromptRequest,
): () => void {
  let lastCallId: number | null = null;
  const off = onProgress && conn.onChange?.(({ table }) => {
    if (table !== 'items') return;
    const callRow = conn.prepare(LAST_TOOL_CALL_ITEM).get(sessionId) as { id: number } | undefined;
    if (!callRow || callRow.id === lastCallId) return;
    lastCallId = callRow.id;
    const file = extractToolCallTarget(payloadOf(new ItemPayloads(conn, blobs).read(callRow.id)), cwd);
    onProgress(file ? { file } : {});
  });
  return off ?? (() => undefined);
}

/** Manages architecture snapshots, post-merge auto-scans, suppressions, and code-reading AI Architect passes. */
export class ArchitectureService {
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly abort = new AbortController();
  private readonly scanTimers = new Map<ArchitectureWindowDays, NodeJS.Timeout>();
  private readonly scans = new Map<ArchitectureWindowDays, Promise<void>>();
  private readonly rescanPending = new Set<ArchitectureWindowDays>();
  private readonly analyses = new Map<ArchitectureWindowDays, Analysis>();
  /** The review whose progress `checking` shows, and the session its current AI pass runs in. */
  private current: ReviewRun | null = null;
  private passSessionId: string | null = null;
  /** When a merge may retry a failed daily refresh. Kept in memory: after a restart the 24-hour wait simply applies. */
  private refreshRetryAt: number | null = null;
  /** Kept in memory: after a restart the next merge may simply re-check. */
  private lastFastRecheckAt: number | null = null;
  /** When an automatic Deep audit was last found too big or unable to start, and whether one is being planned now. */
  private auditSkippedAt: number | null = null;
  private planningRefresh = false;
  /** A scheduled audit is scanning or planning, so a second trigger cannot start another. */
  private scheduledRun = false;
  private scheduleTimer: NodeJS.Timeout | undefined;
  private readonly versionChecked = new Set<ArchitectureWindowDays>();
  private checking: CheckingProgress = idleChecking();
  private stopScanInvalidation: (() => void) | undefined;
  private started = false;
  private closed = false;

  constructor(private readonly options: ArchitectureServiceOptions) {
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  async get(requestedWindow?: ArchitectureWindowDays, area?: ArchitectureFindingArea): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const enabled = isArchitectureEnabled(this.options.conn);
    const settings = (): Settings => ({ enabled, ...readViewSettings(this.options.conn) });
    if (enabled) this.healInBackground(windowDays);
    const inFlight = this.scans.get(windowDays);
    if (enabled && inFlight && !latestSnapshotRow(this.options.conn, windowDays)) await inFlight;
    const row = latestSnapshotRow(this.options.conn, windowDays);
    const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
    if (!row || !stored) return emptyView(windowDays, this.snapshotChecking(), settings());
    const suppressions = readSuppressions(this.options.conn);
    const { repoDir } = this.options;
    const sinceReview = await computeChangedSinceReview(repoDir, stored, stored.review?.reviewCommitId ?? null, suppressions, this.abort.signal);
    const sinceAudited = await computeChangedSinceAudited(repoDir, stored, sinceReview, suppressions, this.abort.signal);
    return buildView(stored, windowDays, suppressions, { sinceReview, sinceAudited }, readHistory(this.options.conn, row.windowDays), this.snapshotChecking(), settings(), area);
  }

  async setEnabled(enabled: boolean, requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const wasEnabled = isArchitectureEnabled(this.options.conn);
    setArchitectureEnabled(this.options.conn, enabled);
    if (!enabled) {
      for (const timer of this.scanTimers.values()) clearTimeout(timer);
      this.scanTimers.clear();
      this.rescanPending.clear();
      this.abortActiveAnalysis();
      return this.get(windowDays);
    }
    if (!wasEnabled) { await this.runScan(windowDays); this.maybeAutoAnalyze(windowDays); }
    return this.get(windowDays);
  }

  async setAutoRefresh(enabled: boolean, requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    return this.setSchedule(defaultScheduleForAutoRefresh(enabled), requestedWindow);
  }

  /** Chooses when the Deep audit runs on its own; a time-based schedule counts from now, so choosing it never fires it at once. */
  async setSchedule(schedule: ArchitectureAuditSchedule, requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    setAuditSchedule(this.options.conn, schedule, this.now());
    this.syncScheduleTimer();
    return this.get(requestedWindow);
  }

  auditSubscription(event: Extract<ArchitectureAuditSchedule, { mode: 'event' }>['event']): Subscription {
    const { conn } = this.options;
    const windowDays = DEFAULT_WINDOW_DAYS;
    const revision = (destination: string): number | null => {
      if (destination !== 'architecture' || !isArchitectureEnabled(conn) || !readAutoRefresh(conn).autoRefresh) return null;
      const { schedule, updatedAt } = readAuditScheduleConfig(conn);
      // Fast checks remain eligible between Deep audits, including on a time-based schedule.
      if (event === 'after_merge') return updatedAt ?? 0;
      return schedule.mode === 'event' && schedule.event === event ? updatedAt : null;
    };
    const available = (signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!this.isIdle() || this.scheduledRun || this.scans.has(windowDays)) throw new DeliveryDeferred('Architecture review busy');
    };
    return {
      revision,
      prepare: async ({ signal: attempt, destination }) => {
        const signal = AbortSignal.any([attempt, this.abort.signal]);
        if (revision(destination) === null) return 'skipped';
        available(signal);
        this.scheduledRun = true;
        try {
          // This scan also satisfies the pending free map refresh for the same merge.
          clearTimeout(this.scanTimers.get(windowDays));
          this.scanTimers.delete(windowDays);
          await this.runScan(windowDays, signal);
          signal.throwIfAborted();
          const candidate = event === 'after_merge'
            ? await this.mergeReview(windowDays, signal)
            : { target: await this.changedAuditTarget(windowDays, signal), depth: 'deep' as const, fastAfterSkip: () => false };
          if (!candidate?.target || !this.canAutoAnalyze(candidate.depth)) return 'skipped';
          const { target } = candidate;
          const planned = await this.planEventAudit(windowDays, { ...candidate, target }, signal);
          if (planned === null) return 'skipped';
          const { run, skipped } = planned;
          return () => {
            available(signal);
            if (latestSnapshotId(conn, windowDays) !== target.rowId) throw new Error('Architecture snapshot changed');
            if (skipped) saveSkippedAudit(conn, target.rowId, skipped.plan);
            if (run) this.store(run);
            if (run?.depth === 'deep') writeAutoRefresh(conn, run.startedAt);
            // The dispatcher may still roll this transaction back on a lost receipt fence.
            void Promise.resolve().then(async () => {
              if (!this.isOpen()) return;
              if (skipped) {
                const row = latestSnapshotRow(conn, windowDays);
                if (row?.id !== target.rowId || parseStoredSnapshot(row.snapshotJson)?.deepPlan?.reason !== skipped.plan.reason) return;
                this.coolDownSkipped(skipped.at);
              }
              if (!run || !reviewDetail(conn, run.runId)) return;
              if (run.depth === 'deep') {
                this.auditSkippedAt = null;
                return this.runDailyRefresh(run);
              }
              this.lastFastRecheckAt = run.startedAt;
              await this.launch(run, false);
            }).catch((error: unknown) => {
              if (!this.closed) console.warn('relay-engine: scheduled architecture audit failed', error);
            });
            return 'delivered';
          };
        } finally {
          this.scheduledRun = false;
        }
      },
    };
  }

  /** The run an event's audit starts, with the skip it saves instead of a Deep audit that cannot be planned; null when neither. */
  private async planEventAudit(
    windowDays: ArchitectureWindowDays,
    { target, depth, fastAfterSkip }: { target: { stored: StoredSnapshot }; depth: ReviewDepth; fastAfterSkip: (skippedAt: number) => boolean },
    signal: AbortSignal,
  ): Promise<{ run: ReviewRun | null; skipped: { plan: DeepPlan; at: number } | null } | null> {
    if (depth === 'fast') return { run: this.newRun(windowDays, 'fast', {}), skipped: null };
    const plan = await this.withDeepPlan(windowDays, target.stored.review ?? null, {}, signal, async result => result.plan);
    signal.throwIfAborted();
    if (plan.state === 'blocked') {
      // Like the clock's audit: save why, cool Deep down for a day, and still re-check flagged items Fast.
      const skipped = { plan: { ...plan, reason: skipReason(plan) }, at: this.now() };
      const fast = fastAfterSkip(skipped.at) && this.canAutoAnalyze('fast');
      return { run: fast ? this.newRun(windowDays, 'fast', {}) : null, skipped };
    }
    if (plan.state !== 'ready' || !plan.planId) return null;
    if (plan.commitSha !== target.stored.commitSha) throw new Error('Architecture revision changed');
    return { run: this.newRun(windowDays, 'deep', { planId: plan.planId }), skipped: null };
  }

  /** Runs every audit a time-based schedule has made due; the periodic timer calls it, and `start` once to catch up.
   *  Settles once that run (if it started) ends; it never rejects. */
  runDueSchedule(): Promise<void> {
    const { conn } = this.options;
    if (!this.isIdle() || !isArchitectureEnabled(conn)) return Promise.resolve();
    const dueAt = nextScheduledRunAt(conn);
    return dueAt !== null && this.now() >= dueAt ? this.runScheduledAudit(DEFAULT_WINDOW_DAYS) : Promise.resolve();
  }

  /** Scans fresh, then audits only when the scan shows a source file changed or no complete audit stands for it; else spends nothing. */
  private async runScheduledAudit(windowDays: ArchitectureWindowDays): Promise<void> {
    const { conn } = this.options;
    if (!this.isIdle() || this.scheduledRun || !isArchitectureEnabled(conn)) return;
    const nowMs = this.now();
    this.scheduledRun = true;
    // Claimed before the first await, so the next tick or a second event cannot start another and a skipped run is not retried at once.
    recordAutoRefresh(conn, nowMs);
    try {
      await this.runScan(windowDays);
      if (this.canAutoAnalyze('deep') && await this.changedAuditTarget(windowDays, this.abort.signal) && this.isIdle()) {
        await this.refreshDeep(windowDays, nowMs);
      }
    } catch (error: unknown) {
      if (!this.closed) console.warn('relay-engine: scheduled architecture audit failed', error);
    } finally {
      this.scheduledRun = false;
    }
  }

  /**
   * The snapshot a scheduled audit needs to judge: due without a complete current-version Deep audit, or when the map is due
   * or a source file it tracks changed since that audit's commit. A commit touching only docs or config costs nothing.
   */
  private async changedAuditTarget(windowDays: ArchitectureWindowDays, signal: AbortSignal) {
    const target = this.autoTarget(windowDays);
    if (!target) return null;
    const { stored } = target;
    const review = stored.review ?? null;
    const audit = review?.deepAudit;
    if (!review || audit?.state !== 'complete' || isReviewVersionStale(review) || isMapDue(stored, review)) return target;
    const changed = await computeChangedSinceReview(this.options.repoDir, stored, audit.commitSha, readSuppressions(this.options.conn), signal);
    const tracked = reviewedPaths(review, stored.files, stored.candidates ?? []);
    return changed.some((path) => tracked.has(path) || review.auditedFiles?.[path] !== undefined) ? target : null;
  }

  /** When the host must wake the engine for a time-based Deep audit; null while Architecture is off or nothing is scheduled.
   *  Read from the database alone, so the drain still reports it after `close`. */
  nextScheduleAt(): number | null {
    const { conn } = this.options;
    return isArchitectureEnabled(conn) ? nextScheduledRunAt(conn) : null;
  }

  /** Keeps one periodic timer while the schedule is time-based, none otherwise. */
  private syncScheduleTimer(): void {
    const { mode } = readAuditScheduleConfig(this.options.conn).schedule;
    const timed = !this.closed && (mode === 'daily' || mode === 'weekly');
    if (timed && !this.scheduleTimer) this.scheduleTimer = setInterval(() => void this.runDueSchedule(), SCHEDULE_TICK_MS).unref();
    if (!timed && this.scheduleTimer) { clearInterval(this.scheduleTimer); this.scheduleTimer = undefined; }
  }

  async scan(requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    await this.runScan(windowDays);
    return this.get(windowDays);
  }

  scheduleScan(windowDays: ArchitectureWindowDays = DEFAULT_WINDOW_DAYS): void {
    if (this.closed || !this.options.conn.db.isOpen || !isArchitectureEnabled(this.options.conn)) return;
    clearTimeout(this.scanTimers.get(windowDays));
    const timer = setTimeout(() => {
      this.scanTimers.delete(windowDays);
      if (this.closed || !this.options.conn.db.isOpen || !isArchitectureEnabled(this.options.conn)) return;
      if (this.scans.has(windowDays)) { this.rescanPending.add(windowDays); return; }
      void this.runScan(windowDays)
        .catch((error: unknown) => { if (!this.closed) console.error('relay-engine: architecture auto-scan failed', error); });
    }, this.debounceMs);
    this.scanTimers.set(windowDays, timer.unref());
  }

  async keepAsIs(input: {
    readonly findingKey: string; readonly keptAsIs: boolean;
    readonly note?: string | null | undefined; readonly windowDays?: ArchitectureWindowDays | undefined;
  }): Promise<ArchitectureView> {
    upsertSuppression(this.options.conn, input, this.now());
    return this.get(input.windowDays);
  }

  async cancel(requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    this.abortActiveAnalysis();
    return this.get(windowDays);
  }

  /** What a Deep audit would read and cost, from a fresh scan of the committed code. No model is started. */
  async planDeep(requestedWindow?: ArchitectureWindowDays, overrides: DeepOverrides = {}): Promise<DeepPlan> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const row = latestSnapshotRow(this.options.conn, windowDays);
    const review = (row ? parseStoredSnapshot(row.snapshotJson)?.review : null) ?? latestReview(this.options.conn);
    const { signal } = this.abort;
    return this.withDeepPlan(windowDays, review, overrides, signal, async ({ plan }) => plan);
  }

  /** A review the owner starts: the Lead chat watches it. Automatic reviews start without a watcher card. */
  async analyze(requestedWindow?: ArchitectureWindowDays, depth: ReviewDepth = 'fast', request: DeepRequest = {}): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    assertDeepOptions({ depth, ...request });
    // A Deep audit judges the commit as it is now, so the map it is published on is scanned first.
    const work = this.startAnalysis(windowDays, depth, depth === 'deep', request);
    const analysis = this.analyses.get(windowDays);
    // A refused Deep audit leaves the running review as it was.
    const refused = depth === 'deep' && analysis !== undefined && (analysis.run.depth === 'fast' || conflicts(analysis.run.request, request));
    const sessionId = liveLeadSession(this.options.conn);
    if (analysis && !refused && sessionId !== undefined) this.watch(analysis.run, sessionId);
    const view = await work;
    // A plan in this reply means the audit was refused; one saved for a skipped automatic audit is left to `get`.
    if (analysis?.run.refusal !== undefined) return view;
    const reviewed: { -readonly [K in keyof ArchitectureView]: ArchitectureView[K] } = { ...view };
    delete reviewed.deepPlan;
    return reviewed;
  }

  /**
   * What a Deep audit would do, asked before any card is shown or model started: \`start\` is false when it is blocked,
   * already current or unconfirmed. Null when a review is already running, which \`startAnalyzeAsync\` joins or refuses.
   */
  async checkDeep(
    requestedWindow?: ArchitectureWindowDays, request: DeepRequest = {},
  ): Promise<{ readonly start: boolean; readonly plan: DeepPlan } | null> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const active = this.analyses.get(windowDays);
    if (active && !active.controller.signal.aborted) return null;
    const plan = await this.planDeep(windowDays, request);
    const refusal = refusalOf(plan, request.planId);
    return { start: refusal === null && plan.state !== 'current', plan: refusal === null ? plan : refusedPlan(plan, refusal) };
  }

  /** Each chat that starts or joins a review gets a live card. The run has one Lead result. */
  startAnalyzeAsync(
    { windowDays: requested, depth = 'fast', sessionId, ...request }: DeepRequest & { readonly windowDays?: ArchitectureWindowDays | undefined; readonly depth?: ReviewDepth | undefined; readonly sessionId?: string | undefined },
  ): AsyncAnalyzeStart {
    const windowDays = normalizeWindowDays(requested);
    assertDeepOptions({ depth, ...request });
    const active = this.analyses.get(windowDays);
    const alreadyRunning = active !== undefined && !active.controller.signal.aborted;
    if (alreadyRunning && depth === 'deep' && active.run.depth === 'fast') throw new Error(FAST_RUNNING);
    if (alreadyRunning && depth === 'deep' && conflicts(active.run.request, request)) throw new Error(OTHER_MODELS_RUNNING);
    void this.startAnalysis(windowDays, depth, true, request).catch((error: unknown) => {
      if (!this.closed) console.warn('relay-engine: background architecture review failed', error);
    });
    const { run } = this.analyses.get(windowDays)!;
    if (sessionId !== undefined) this.watch(run, sessionId);
    const { runId, runner, model, effort } = run;
    return { started: true, alreadyRunning, runId, depth: run.depth, runner, model, effort };
  }

  /** Recover published and interrupted reviews before any new review starts. */
  recover(): void {
    settleInterruptedReviews(this.options.conn, this.now(), this.options.blobs);
  }

  start(): void {
    if (this.started || !this.isOpen()) return;
    this.started = true;
    const { conn } = this.options;
    // Invalidate the cached map only for committed changes to the target branch.
    this.stopScanInvalidation = conn.onChange?.(({ table, entityId }) => {
      if (table === 'domain_events' && conn.prepare(`SELECT 1 FROM domain_events WHERE event_id = ?
        AND kind IN ('slice.completed', 'milestone.landed')`).get(entityId)) this.scheduleScan();
    });
    this.syncScheduleTimer();
    void this.runDueSchedule();
  }

  /** The review under way, as the work rail shows it; read from memory alone. */
  railState(): ArchitectureRailState | null {
    const run = this.current;
    if (!run || !this.checking.active) return null;
    const { runId, depth, startedAt, runner, model, effort } = run;
    return {
      runId, depth, startedAt, label: this.progressLabel(), progressPct: this.checking.progressPct ?? 0, sessionId: this.passSessionId as ArchitectureRailState['sessionId'],
      ...(runner ? { runner } : {}), ...(model ? { model } : {}), effort,
    };
  }

  private progressLabel(): string {
    return this.checking.steps?.find((step) => step.status === 'running')?.label ?? 'Scanning the codebase…';
  }

  /** What a card says of a review whatever its state. */
  private cardOf(run: ReviewRun) {
    const { runId, depth, startedAt, runner, model, effort } = run;
    const shown = run === this.current;
    return {
      runId, depth, startedAt, runner, model, effort,
      label: shown ? this.progressLabel() : 'Waiting for another review to finish…', progressPct: shown ? this.checking.progressPct ?? 0 : 0,
    };
  }

  private runningCard(run: ReviewRun) {
    return { ...this.cardOf(run), state: 'running' as const, endedAt: null };
  }

  private watch(run: ReviewRun, sessionId: string): void {
    watchReview(this.options.conn, sessionId, this.runningCard(run), this.now());
  }

  /** Once the review ends, however it was started, tells whoever watches it by then and forgets it. */
  private reportWhenDone({ work, controller, run }: Analysis): void {
    const { conn, blobs } = this.options;
    const tell = (end: ReviewEnd): void => {
      // A review the engine's stop cut short stays stored, and `recover` settles it on the next start.
      if (!conn.db.isOpen || (controller.signal.reason as Error | undefined)?.message === ENGINE_STOPPING) return;
      const at = this.now();
      const card = endedCard(this.cardOf(run), end, at);
      settleReview(conn, run.refusal ? { ...card, skipped: true } : card, at, blobs);
    };
    const ended = (view: ArchitectureView): ReviewEnd => (run.refusal ? { state: 'failed', error: run.refusal } : { state: 'completed', view, skipped: run.skipped === true });
    void work
      .then((view) => tell(controller.signal.aborted ? { state: 'cancelled' } : ended(view)),
        (error: unknown) => tell(controller.signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: messageFrom(error) }))
      .catch((error: unknown) => console.warn('relay-engine: reporting an architecture review failed', error));
  }

  /** Tells the work rail the review moved, saves how far it got and rewrites the cards of the chats watching it. */
  private publish(): void {
    const { conn } = this.options;
    if (!conn.db.isOpen) return;
    const run = this.checking.active ? this.current : null;
    conn.transaction(() => {
      conn.changed('architecture_checking', '1');
      if (run) saveReviewProgress(conn, this.runningCard(run), run.windowDays, this.now);
    });
  }

  /** A review on the model routed for `depth`, with the `checking` it begins on. */
  private newRun(windowDays: ArchitectureWindowDays, depth: ReviewDepth, request: DeepRequest): ReviewRun {
    const picked = depth === 'deep' ? request.architectModel : undefined;
    const route = picked ?? (this.options.snapshots ? architectureRoute(this.options.snapshots(), depth) : null);
    const startedAt = this.now();
    const checking: CheckingProgress = {
      ...idleChecking(), active: true, startedAt, depth,
      ...(route ? { runner: route.runner, model: route.model, effort: route.effort ?? null } : {}),
    };
    return {
      runId: randomUUID(), depth, windowDays, startedAt, checking, request,
      runner: route?.runner ?? null, model: route?.model ?? null, effort: route?.effort ?? null,
    };
  }

  private startAnalysis(
    requestedWindow: ArchitectureWindowDays | undefined, depth: ReviewDepth, rescan = false, request: DeepRequest = {},
  ): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const active = this.analyses.get(windowDays);
    if (active && !active.controller.signal.aborted) {
      if (depth === 'deep' && active.run.depth === 'fast') return Promise.reject(new Error(FAST_RUNNING));
      if (depth === 'deep' && conflicts(active.run.request, request)) return Promise.reject(new Error(OTHER_MODELS_RUNNING));
      return active.work;
    }
    const run = this.newRun(windowDays, depth, request);
    this.options.conn.transaction(() => this.store(run));
    return this.launch(run, rescan);
  }

  private launch(run: ReviewRun, rescan: boolean): Promise<ArchitectureView> {
    const { windowDays } = run;
    const controller = new AbortController();
    if (this.analyses.size === 0) this.current = run;
    // A review of another window still under way owns `checking` until it settles.
    if ([...this.analyses.values()].every((pass) => pass.controller.signal.aborted)) this.checking = run.checking;
    const work = Promise.allSettled(this.pendingAnalyses()).then(() => {
      this.abort.signal.throwIfAborted();
      this.current = run;
      // The review it waited for left `checking` ended, and may have been cancelled or for another window.
      if (!controller.signal.aborted) {
        this.checking = run.checking;
        this.publish();
      }
      return this.performAnalyze(windowDays, controller.signal, run, rescan);
    }).finally(() => {
      if (this.analyses.get(windowDays)?.work === work) this.analyses.delete(windowDays);
      this.publish();
    });
    const analysis: Analysis = { work, controller, run };
    this.analyses.set(windowDays, analysis);
    this.publish();
    this.reportWhenDone(analysis);
    return work;
  }

  /** Keeps a review, watched or quiet and queued or running, across a restart until it is settled. */
  private store(run: ReviewRun): void {
    const { conn } = this.options;
    const { runId, ...card } = this.cardOf(run);
    addActiveReview(conn, runId, { windowDays: run.windowDays, ...card });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopScanInvalidation?.();
    clearInterval(this.scheduleTimer);
    this.scheduleTimer = undefined;
    for (const timer of this.scanTimers.values()) clearTimeout(timer);
    this.scanTimers.clear();
    this.abortActiveAnalysis(ENGINE_STOPPING);
    this.abort.abort();
    await Promise.allSettled([...this.scans.values(), ...this.pendingAnalyses()]);
  }

  private pendingAnalyses(): Promise<ArchitectureView>[] {
    return [...this.analyses.values()].map((pass) => pass.work);
  }

  private abortActiveAnalysis(reason = CANCEL_REASON): void {
    if (!this.analyses.size) return;
    for (const pass of this.analyses.values()) pass.controller.abort(new Error(reason));
    this.checking = { ...this.checking, active: false, error: null, files: this.checking.files.map((f) => ({ ...f, status: 'pending' })) };
    this.publish();
  }

  private canAutoAnalyze(depth: ReviewDepth): boolean {
    if (this.options.analyzeRunner) return true;
    if (!this.options.blobs || !this.options.snapshots) return false;
    return architectureRoute(this.options.snapshots(), depth) !== null;
  }

  private maybeAutoAnalyze(windowDays: ArchitectureWindowDays): void {
    if (this.closed || !this.canAutoAnalyze('fast')) return;
    const row = latestSnapshotRow(this.options.conn, windowDays);
    const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
    if (!stored || stored.review?.reviewCommitId || (stored.review?.roles?.length ?? 0) > 0) return;
    void this.startAnalysis(windowDays, 'fast').catch((error: unknown) => {
      if (!this.closed) console.warn('relay-engine: initial architecture blueprint failed', error);
    });
  }

  private isOpen(): boolean {
    return !this.closed && this.options.conn.db.isOpen;
  }

  /** An automatic refresh may start: the engine is open, and no review is running or being planned. */
  private isIdle(): boolean {
    return this.isOpen() && this.analyses.size === 0 && !this.planningRefresh;
  }

  /** The latest snapshot an automatic audit would update, or null while the map or refreshes are off or nothing is scanned. */
  private autoTarget(windowDays: ArchitectureWindowDays) {
    const { conn } = this.options;
    if (!this.isOpen() || !isArchitectureEnabled(conn) || !readAutoRefresh(conn).autoRefresh) return null;
    const row = latestSnapshotRow(conn, windowDays);
    const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
    return row && stored ? { rowId: row.id, stored } : null;
  }

  /** The reviewed snapshot a merge's refresh would update: a merge never starts a first review. */
  private refreshTarget(windowDays: ArchitectureWindowDays) {
    const target = this.autoTarget(windowDays);
    const review = target?.stored.review;
    return target && review?.reviewCommitId ? { ...target, review } : null;
  }

  /** A skipped audit cools down for a day like a run one, without being reported as a run. */
  private refreshSettings(): ReturnType<typeof readAutoRefresh> {
    const settings = readAutoRefresh(this.options.conn);
    if (this.auditSkippedAt === null) return settings;
    return { ...settings, lastAutoRefreshAt: Math.max(this.auditSkippedAt, settings.lastAutoRefreshAt ?? 0) };
  }

  /** Holds Deep off for a day after a saved skip, as after a run, and drops any pending retry. */
  private coolDownSkipped(skippedAt: number): void {
    this.refreshRetryAt = null;
    this.auditSkippedAt = skippedAt;
  }

  private async mergeReview(windowDays: ArchitectureWindowDays, signal: AbortSignal) {
    const { conn, repoDir } = this.options;
    const target = this.refreshTarget(windowDays);
    if (!target) return;
    const { stored, review } = target;
    const suppressions = readSuppressions(conn);
    const changedPaths = await computeChangedSinceReview(repoDir, stored, review.reviewCommitId, suppressions, signal);
    signal.throwIfAborted();
    const nowMs = this.now();
    const common = {
      enabled: isArchitectureEnabled(conn), ...this.refreshSettings(), nowMs, review, changedPaths, mapChanged: isMapDue(stored, review),
    };
    const suppressedKeys = new Set([...suppressions].filter(([, entry]) => entry.keptAsIs).map(([key]) => key));
    // A skipped Deep audit counts as the day's audit, so flagged items edited since may still be re-checked Fast.
    const fastAfterSkip = (lastAutoRefreshAt: number | null) => shouldAutoRecheckFast({
      ...common, lastAutoRefreshAt, suppressedKeys, lastFastRecheckAt: this.lastFastRecheckAt,
    });
    const { schedule } = readAuditScheduleConfig(conn);
    if (schedule.mode === 'event' && schedule.event === 'after_merge' && this.canAutoAnalyze('deep') && shouldAutoRefreshDaily({
      ...common, retryAt: this.refreshRetryAt, trackedPaths: reviewedPaths(review, stored.files, stored.candidates ?? []),
    })) return { target, depth: 'deep' as const, fastAfterSkip };
    if (fastAfterSkip(common.lastAutoRefreshAt)) return { target, depth: 'fast' as const, fastAfterSkip };
  }

  private async refreshDeep(windowDays: ArchitectureWindowDays, nowMs: number): Promise<void> {
    const { conn } = this.options;
    const plan = await this.planRefresh(windowDays);
    // The owner may have turned refreshes or the map off, and a scan may have saved a newer row, while it was planned.
    const latest = this.autoTarget(windowDays);
    if (!latest || !this.isIdle() || plan.state === 'current') return;
    if (plan.state === 'blocked') {
      conn.transaction(() => saveSkippedAudit(conn, latest.rowId, { ...plan, reason: skipReason(plan) }));
      this.coolDownSkipped(nowMs);
      return;
    }
    this.auditSkippedAt = null;
    recordAutoRefresh(conn, nowMs);
    const run = this.newRun(windowDays, 'deep', {});
    conn.transaction(() => this.store(run));
    await this.runDailyRefresh(run);
  }

  /** Claims the refresh synchronously, so a merge landing while it plans cannot start a second one. */
  private async planRefresh(windowDays: ArchitectureWindowDays): Promise<DeepPlan> {
    this.planningRefresh = true;
    try {
      return await this.planDeep(windowDays);
    } finally {
      this.planningRefresh = false;
    }
  }

  private async runDailyRefresh(run: ReviewRun): Promise<void> {
    const isRetry = this.refreshRetryAt !== null;
    this.refreshRetryAt = null;
    try {
      await this.launch(run, false);
      // Nobody asked for this audit, so only the page can say why it was refused.
      if (run.refusal !== undefined && run === this.current) {
        this.checking = { ...this.checking, error: run.refusal };
        this.publish();
      }
    } catch (error) {
      // One retry per failure, so a lasting fault costs two runs a day at most. A cancelled run does not throw.
      if (!isRetry) this.refreshRetryAt = this.now() + AUTO_REFRESH_RETRY_MS;
      throw error;
    }
  }

  private snapshotChecking(): CheckingProgress {
    return {
      ...this.checking,
      files: this.checking.files.map((file) => ({ ...file })),
      ...(this.checking.steps ? { steps: this.checking.steps.map((step) => ({ ...step })) } : {}),
    };
  }

  private updateCheckingSteps(fileCount: number, windowDays: number, stage: 'reading' | 'writing' | 'done' | 'failed', readingLabel?: string, readingPct?: number): void {
    const { steps, progressPct } = buildCheckingSteps({
      fileCount, windowDays, stage,
      ...(readingLabel ? { readingLabel } : {}),
      ...(readingPct === undefined ? {} : { readingPct }),
    });
    this.checking = { ...this.checking, steps, progressPct };
    this.publish();
  }

  private runScan(windowDays: ArchitectureWindowDays, signal = this.abort.signal): Promise<void> {
    const active = this.scans.get(windowDays);
    if (active) return active;
    const work = this.executeScan(windowDays, signal).finally(() => {
      this.scans.delete(windowDays);
      if (this.rescanPending.delete(windowDays)) this.scheduleScan(windowDays);
    });
    this.scans.set(windowDays, work);
    return work;
  }

  /** Rescans a snapshot saved by an older scanner, joining a scan already running. */
  private async healLegacySnapshot(windowDays: ArchitectureWindowDays): Promise<void> {
    if (!this.isOpen()) return;
    const version = latestScannerVersion(this.options.conn, windowDays);
    if (version !== null && version < SCANNER_VERSION) await this.runScan(windowDays);
  }

  /** Heals behind a view read, once per window so a failing scan is not repeated on every read. */
  private healInBackground(windowDays: ArchitectureWindowDays): void {
    if (this.versionChecked.has(windowDays)) return;
    this.versionChecked.add(windowDays);
    void this.healLegacySnapshot(windowDays).catch((error: unknown) => {
      if (!this.closed) console.warn('relay-engine: architecture rescan failed', error);
    });
  }

  private async executeScan(windowDays: ArchitectureWindowDays, signal: AbortSignal): Promise<void> {
    const scan = await scanProjectArchitecture({
      repoDir: this.options.repoDir, ...(this.options.recordsDir ? { recordsDir: this.options.recordsDir } : {}),
      conn: this.options.conn, windowDays, nowMs: this.now(), signal,
      ...(this.options.maxFiles === undefined ? {} : { maxFiles: this.options.maxFiles }),
      ...(this.options.maxCommits === undefined ? {} : { maxCommits: this.options.maxCommits }),
    });
    if (this.closed || !this.options.conn.db.isOpen) return;
    const refresh = await reverifyStoredReviewQuotes(this.options.repoDir, latestReview(this.options.conn));
    const { conn, blobs } = this.options;
    if (this.closed || !conn.db.isOpen) return;
    signal.throwIfAborted();
    const freed = saveSnapshotRow(conn, scan, refresh);
    if (blobs) sweepOrphanBlobs(conn, blobs, freed);
  }

  private async ensureSnapshotRow(windowDays: ArchitectureWindowDays, rescan: boolean): Promise<{ rowId: string; stored: StoredSnapshot } | null> {
    await (rescan ? this.runScan(windowDays) : this.healLegacySnapshot(windowDays));
    let targetRow = latestSnapshotRow(this.options.conn, windowDays);
    if (!targetRow) { await this.runScan(windowDays); targetRow = latestSnapshotRow(this.options.conn, windowDays); }
    const stored = targetRow ? parseStoredSnapshot(targetRow.snapshotJson) : null;
    return targetRow && stored ? { rowId: targetRow.id, stored } : null;
  }

  private async runMapPass(params: AnalyzePassParams, reporter: PassReporter, readingRoute?: StepSlotConfig) {
    const { stored, priorReview, targets, inventory, signal } = params;
    const prompt = buildBlueprintPrompt({
      inventory, repoParts: stored.parts, targetFiles: stored.files, links: stored.links, changedPaths: targets.changedPaths,
      isIncremental: Boolean(priorReview?.reviewCommitId), priorReview,
      targetParts: targets.targetParts, targetFindings: targets.targetFindings,
    });
    const parse = (text: string) => parseBlueprintResponse(
      text, new Set(stored.parts.map((part) => part.id)), new Set(stored.findings.map((finding) => finding.key)), inventory,
    );
    const response = await this.runPass(params, {
      pass: 'map', prompt, reporter, route: readingRoute,
      validate: (text) => {
        const reply = parse(text);
        return Boolean(reply?.systemSummary.trim()) && reply!.roles.length > 0;
      },
    });
    const parsed = parse(response.text);
    signal.throwIfAborted();
    if (!parsed) throw new Error('Architecture review returned invalid JSON.');
    if (!parsed.systemSummary.trim() || parsed.roles.length === 0) {
      throw new Error('Architecture review returned an incomplete blueprint (missing summary or roles).');
    }
    return parsed;
  }

  /** The one quality pass of a Fast review, cut to its verified share. */
  private async askQuality(params: AnalyzePassParams, scope: ReturnType<typeof scopeReview> | null, reporter: PassReporter) {
    const { stored, priorReview, inventory, cwd } = params;
    const scanned = new Set(stored.files.map((file) => file.path));
    const scoped = scope !== null;
    const prompt = buildQualityReviewPrompt({
      inventory, changedPaths: params.changedPaths.filter((path) => scanned.has(path)), scoped,
      candidates: scope?.candidates ?? stored.candidates ?? [], priorReview: scope?.promptReview ?? priorReview,
      suppressions: params.suppressions,
    });
    const parse = (text: string) => parseQualityReviewResponse(text, inventory, qualityLimits(scoped).approaches);
    const response = await this.runPass(params, { pass: 'quality', prompt, reporter, validate: (text) => parse(text) !== null });
    const reply = parse(response.text);
    if (!reply) throw new Error('Quality review returned invalid JSON.');
    return { reply: await trimToVerified(cwd, reply, passBudget(scoped, false)), model: response.model };
  }

  /** Keeps what the owner accepted listed, so it can be undone, for as long as its code is there. */
  private async withAccepted<Q extends Pick<ArchitectureReviewData, 'semanticFindings'>>(
    { priorReview, suppressions, cwd }: AnalyzePassParams, quality: Q,
  ): Promise<Q> {
    const prior = priorReview?.semanticFindings ?? [];
    // Read again: the owner may have accepted or restored a finding while the AI worked.
    const accepted = new Set([suppressions, readSuppressions(this.options.conn)]
      .flatMap((choices) => splitAccepted(prior, choices).accepted));
    const reported = new Set((quality.semanticFindings ?? []).map((finding) => finding.key));
    const carried = await stillQuoted(cwd, [...accepted].filter((finding) => !reported.has(finding.key)));
    return { ...quality, semanticFindings: [...(quality.semanticFindings ?? []), ...carried] };
  }

  /** The owner's choices as they stand now: they may have kept a finding as-is while the AI worked, which pins its ID. */
  private choicesNow({ suppressions }: AnalyzePassParams): ReadonlyMap<string, SuppressionEntry> {
    return new Map([...suppressions, ...readSuppressions(this.options.conn)]);
  }

  /**
   * A Deep pass takes its own host slot, and a checkout when it may use tools: reviewers never share files, and none
   * waits for a slot the run itself holds. A Fast review works in the run's.
   */
  private onReviewer<T>(
    { depth, stored, signal, cwd, isolated }: AnalyzePassParams, granted: () => void, tools: boolean,
    work: (reviewer: Reviewer, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (depth !== 'deep') return work({ cwd, isolated }, signal);
    return this.inDeepSlot(signal, (budget, held) => {
      granted();
      const inDir = (dir: Pick<AnalyzePassParams, 'cwd' | 'isolated'>) => work({ ...dir, budget }, held);
      return tools ? this.withAnalysisDir(stored.commitSha, held, inDir) : inEmptyDir(inDir);
    });
  }

  /** A slot waited for no longer than {@link DEEP_SLOT_WAIT_MS}; `work`'s signal also aborts once the slot is lost. */
  private async inDeepSlot<T>(
    signal: AbortSignal, work: (budget: ResourceBudget | undefined, held: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const lease = this.options.strictLease ?? this.options.lease;
    if (!lease) return work(undefined, signal);
    // Only ends the wait: a granted lease keeps renewing until the caller's own signal ends it.
    const wait = new AbortController();
    let expired: Error | null = null;
    const stop = (): void => wait.abort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => {
      expired = new Error('No reviewer slot became free in time.');
      wait.abort(expired);
    }, DEEP_SLOT_WAIT_MS);
    timer.unref();
    try {
      return await lease((grant) => {
        clearTimeout(timer);
        expired = null;
        return work(grant.budget, grant.lost ? AbortSignal.any([signal, grant.lost]) : signal);
      }, wait.signal);
    } catch (error) {
      // Not the lease's own refusal, which would stop the whole audit: a slot may still come free for the next pass.
      throw expired ?? error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }

  private async runPass(
    params: AnalyzePassParams,
    { pass, prompt, reporter, validate, route, tools = true }: Pick<AnalyzePromptRequest, 'pass' | 'prompt' | 'route' | 'tools'> & {
      readonly reporter: PassReporter; readonly validate: NonNullable<AnalyzePromptRequest['validate']>;
    },
  ): Promise<AnalyzePromptResult> {
    const { stored, files, signal, depth, reads } = params;
    signal.throwIfAborted();
    const { read } = reporter;
    const response = await this.onReviewer(params, reporter.granted, tools, async (reviewer, held) => {
      const answer = await this.invokeAnalyze({
        ...reviewer, pass, depth, prompt, ...(route ? { route } : {}), tools, files: files.map((file) => file.path),
        signal: held, validate, onSession: reporter.session,
        ...(read ? { onProgress: ({ file }: AnalyzeProgressUpdate) => read(file) } : {}),
      });
      // Before the checkout goes, as the paths are relative to it. An unusable answer covers nothing.
      if (depth === 'fast' && await validate(answer.text)) addReadPaths(reads, answer.reads ?? [], reviewer.cwd, new Set(stored.files.map((file) => file.path)));
      return answer;
    });
    signal.throwIfAborted();
    return response;
  }

  private fastReporter({ stored, windowDays, signal }: AnalyzePassParams, label: string, slot: PassSlot): PassReporter {
    let calls = 0;
    let shown = label;
    this.updateCheckingSteps(stored.fileCount, windowDays, 'reading', shown, slot.start);
    return {
      granted: () => undefined,
      settle: () => undefined,
      session: (sessionId) => { this.passSessionId = sessionId; this.publish(); },
      read: (file) => {
        if (!this.checking.active || signal.aborted) return;
        if (file) shown = `Reading ${file}…`;
        this.updateCheckingSteps(stored.fileCount, windowDays, 'reading', shown, passPct(slot, ++calls));
      },
    };
  }

  private deepReporter(params: AnalyzePassParams, audit: AuditProgress, routes: AuditHeader['routes'], index: number): PassReporter {
    const show = (): void => this.showAudit(params, audit, routes);
    audit.waiting(index);
    show();
    return {
      granted: () => { audit.granted(index); show(); },
      session: (sessionId) => { audit.session(index, sessionId); show(); },
      settle: (succeeded) => { audit.finish(index, succeeded); show(); },
    };
  }

  /** Publishes only a visible change, and nothing once the run is cancelled. */
  private showAudit({ stored, windowDays, signal }: AnalyzePassParams, audit: AuditProgress, routes: AuditHeader['routes']): void {
    if (!this.checking.active || signal.aborted) return;
    const { label, percent, sessionId } = audit;
    const counts = JSON.stringify(audit.audit);
    if (sessionId === this.passSessionId && label === this.progressLabel() && percent === this.checking.progressPct
      && counts === JSON.stringify(this.checking.audit)) return;
    this.passSessionId = sessionId;
    // The model named beside the progress is the one of the side now working.
    const { runner, model, effort } = routes[audit.audit.role];
    this.checking = { ...this.checking, audit: audit.audit, runner, model, effort: effort ?? null };
    this.updateCheckingSteps(stored.fileCount, windowDays, 'reading', label, percent);
  }

  private mergePasses(
    { stored, priorReview, targets }: AnalyzePassParams, map: Parameters<typeof mergeBlueprintData>[0]['map'],
    quality: Parameters<typeof mergeBlueprintData>[0]['quality'], model: string | null,
  ): ArchitectureReviewData {
    const targetPartIds = new Set(targets.targetParts.map((part) => part.id));
    const targetFindingKeys = new Set(targets.targetFindings.map((finding) => finding.key));
    return {
      ...mergeBlueprintData({
        prior: priorReview, map, quality, nextCommitSha: stored.commitSha, reviewedAt: this.now(), model,
        unchangedPartIds: new Set(stored.parts.map((part) => part.id).filter((id) => !targetPartIds.has(id))),
        unchangedFindingKeys: new Set(stored.findings.map((finding) => finding.key).filter((key) => !targetFindingKeys.has(key))),
        parts: stored.parts, links: stored.links, files: stored.files,
      }),
      // A redrawn map starts from nothing, so the last audit's record is carried by hand.
      completedPasses: undefined, deepAudit: priorReview?.deepAudit,
    };
  }

  /** `review` with its carried findings checked against today's files, as merges may have landed while the AI worked. */
  private async reverified(params: AnalyzePassParams, review: ArchitectureReviewData): Promise<ArchitectureReviewData> {
    const refresh = await reverifyStoredReviewQuotes(this.options.repoDir, review);
    params.signal.throwIfAborted();
    return refresh(review);
  }

  /**
   * Stores the review, then drops the saved answers nothing names any more. New `quality` results end the pending audits
   * built on the old ones, except the partial audit publishing them; a map checkpoint changes none.
   */
  private writeReview({ rowId, stored, windowDays, depth, run }: AnalyzePassParams, review: ArchitectureReviewData, writes: 'map' | 'quality'): void {
    const { conn, blobs } = this.options;
    if (this.closed || !conn.db.isOpen) return;
    const legacy = latestReview(conn)?.completedPasses?.replyHash;
    const displaced = legacy ? [legacy] : [];
    updateSnapshotReview(conn, rowId, windowDays, review, listedFindingCount(stored.findings, review), () => {
      if (writes === 'quality') {
        displaced.push(...dropSupersededAudits(conn, depth === 'deep' ? windowDays : null));
        markPublished(conn, run.runId, this.now(), depth === 'deep');
      }
    });
    if (blobs && displaced.length > 0) sweepOrphanBlobs(conn, blobs, displaced);
  }

  /** A new map as it is saved before any quality result: the earlier quality results and their baseline stay as they were. */
  private mapCheckpoint(params: AnalyzePassParams, map: Parameters<typeof mergeBlueprintData>[0]['map']): ArchitectureReviewData {
    const { patterns, semanticFindings, reviewCommitId, reviewedAt, model, blueprintVersion, includesAudit } = { ...NO_QUALITY_YET, ...params.priorReview };
    return {
      ...this.mergePasses(params, map, { patterns, semanticFindings }, null),
      reviewCommitId, reviewedAt, model, blueprintVersion, includesAudit, qualityPending: true, ...coverageOf(params.priorReview),
      auditedFiles: params.priorReview?.auditedFiles ?? {},
    };
  }

  private finishChecking({ stored, windowDays }: AnalyzePassParams, incomplete: string | null, reached: number | undefined): Promise<ArchitectureView> {
    // A partly finished audit claims no file as done, and its bar stays where the saved passes left it.
    this.setAllFileStatuses(incomplete === null ? 'done' : 'pending');
    const end = incomplete === null ? { stage: 'done' as const, pct: 100 } : { stage: 'failed' as const, pct: reached };
    this.updateCheckingSteps(stored.fileCount, windowDays, end.stage, undefined, end.pct);
    this.checking = { ...this.checking, active: false, done: incomplete === null ? this.checking.total : 0, error: incomplete };
    return this.get(windowDays);
  }

  /** The map, saved as soon as it is drawn, then one quality pass. */
  private async runFastPasses(params: AnalyzePassParams, drawMap: boolean): Promise<ArchitectureView> {
    const { stored, windowDays, priorReview, signal, scoped, suppressions, cwd } = params;
    this.setAllFileStatuses('checking');
    const total = drawMap ? 2 : 1;
    let map: Parameters<typeof mergeBlueprintData>[0]['map'] = null;
    if (drawMap) {
      const { targets } = params;
      const label = targets.targetParts[0] ? `Reading ${targets.targetParts[0].path}…` : 'Reading codebase…';
      map = await this.runMapPass(params, this.fastReporter(params, label, passSlot(0, total)));
      const checkpoint = await this.reverified(params, this.mapCheckpoint(params, map));
      this.writeReview(params, checkpoint, 'map');
    }
    const scope = scoped && priorReview ? scopeReview(priorReview, stored.candidates ?? [], params.changedPaths, suppressions) : null;
    const reporter = this.fastReporter(params, 'Checking code quality…', passSlot(total - 1, total));
    const { reply, model } = await this.askQuality(params, scope, reporter);
    const finished = await finishQualityReview(cwd, reply, priorReview?.semanticFindings, passBudget(scope !== null, false), this.choicesNow(params));
    signal.throwIfAborted();
    const quality = await this.withAccepted(params, scope ? mergeScopedQuality(scope, finished) : finished);
    const at = this.now();
    const read = [...params.reads].sort();
    this.updateCheckingSteps(stored.fileCount, windowDays, 'writing');
    this.writeReview(params, await this.reverified(params, {
      ...this.mergePasses(params, map, quality, model), depth: 'fast', includesAudit: scoped, filesRead: read.length,
      auditedFiles: { ...priorReview?.auditedFiles, ...Object.fromEntries(read.map((path) => [path, at])) },
    }), 'quality');
    return this.finishChecking(params, null, 100);
  }

  /**
   * Asks every pass of the frozen plan that has no saved answer, then publishes. A partly failed run shows what was
   * verified and keeps its journal; a failed publish keeps it too, so the next run asks no model.
   */
  private async runDeepAudit(params: AnalyzePassParams, frozen: FrozenAudit): Promise<ArchitectureView> {
    const { conn, blobs } = this.options;
    if (!blobs) throw new Error('Architecture AI review is not configured on this engine.');
    this.setAllFileStatuses('checking');
    const store = { conn, blobs };
    const journal = AuditJournal.restore(store, frozen.header) ?? AuditJournal.start(store, frozen.header);
    const { header } = journal;
    const priorReview = params.priorReview && baselineReview(params.priorReview, header.baseline, params.suppressions);
    const run = { ...params, priorReview };
    const saved = new Set(header.passes.flatMap((_, index) => (journal.answer(index) ? [index] : [])));
    const audit = new AuditProgress(header.passes.map((pass, index): AuditPass => (pass.kind === 'reader'
      ? { kind: 'reader', folder: frozen.labels[index] ?? 'the code', files: pass.files.length } : { kind: pass.kind })), saved);
    const context: AuditContext = {
      header, labels: frozen.labels, checkoutDir: run.cwd, stored: run.stored, inventory: run.inventory, priorReview,
      suppressions: run.suppressions, answer: (index) => journal.answer(index),
      batches: {
        answer: (index, prompt) => journal.batchAnswer(index, prompt),
        save: (index, prompt, reply) => journal.saveBatch(index, prompt, { route: header.routes.architect, reply }, run.signal),
      },
    };
    const reporters = new Map<number, PassReporter>();
    const ask = async (index: number): Promise<SlotAnswer> => {
      const reporter = this.deepReporter(run, audit, header.routes, index);
      reporters.set(index, reporter);
      const { kind } = header.passes[index]!;
      const route = kind === 'reader' ? header.routes.reader : header.routes.architect;
      const launch = ({ kind: asked, prompt, tools, validate }: PassLaunch) => this.runPass(run, {
        pass: asked === 'reader' || asked === 'synthesis' ? asked : 'quality', prompt, tools, validate, reporter, route,
      });
      try {
        return { route, reply: kind === 'map' ? await this.runMapPass(run, reporter, route) : await askAuditPass(context, index, launch) };
      } catch (error) {
        reporter.settle(false);
        throw error;
      }
    };
    const slots = {
      answer: context.answer,
      save: (index: number, answer: SlotAnswer, signal: AbortSignal): void => {
        try {
          journal.save(index, answer, signal);
          if (header.passes[index]!.kind === 'map') this.writeReview(run, this.mapCheckpoint(run, answer.reply as Parameters<typeof mergeBlueprintData>[0]['map']), 'map');
        } catch (error) {
          reporters.get(index)!.settle(false);
          throw error;
        }
        // Only a saved answer earns progress.
        reporters.get(index)!.settle(true);
      },
    };
    this.showAudit(run, audit, header.routes);
    const failures = await scheduleAudit<SlotAnswer>({
      kinds: header.passes.map((pass) => pass.kind), slots, limit: this.options.parallelism?.() ?? 1, signal: run.signal, ask,
    });
    // A drawn map alone is already saved: a run that got no Reader or check answered has failed.
    const answeredNow = header.passes.filter(({ kind }, index) => kind !== 'map' && !saved.has(index) && journal.answer(index)).length;
    const [cause] = failures.values();
    if (failures.size > 0 && answeredNow === 0) throw cause;
    const incomplete = failures.size === 0 ? null
      : `${failures.size} of ${failures.size + answeredNow} audit passes failed. What was verified is shown, and the next Deep audit asks only for the rest: ${messageFrom(cause)}`;
    return this.publishAudit(run, context, journal, audit, incomplete);
  }

  private async publishAudit(
    run: AnalyzePassParams, context: AuditContext, journal: AuditJournal, audit: AuditProgress, incomplete: string | null,
  ): Promise<ArchitectureView> {
    const { stored, windowDays, priorReview, rowId, signal, run: { runId } } = run;
    const { conn } = this.options;
    const reached = this.checking.progressPct;
    const outcome = await auditOutcome(context, this.choicesNow(run));
    signal.throwIfAborted();
    const quality = await this.withAccepted(run, outcome.quality);
    if (incomplete === null) {
      audit.publishing();
      this.showAudit(run, audit, context.header.routes);
    }
    const review = await this.reverified(run, this.auditReview(run, context, outcome, quality, incomplete === null));
    if (incomplete !== null) {
      this.writeReview(run, review, 'quality');
      return this.finishChecking(run, incomplete, reached);
    }
    this.updateCheckingSteps(stored.fileCount, windowDays, 'writing');
    const displaced = priorReview?.completedPasses?.replyHash;
    if (!this.closed && conn.db.isOpen) {
      journal.publish(() => {
        writeSnapshotReview(conn, rowId, windowDays, review, listedFindingCount(stored.findings, review), true);
        markPublished(conn, runId, this.now(), false);
      });
      if (displaced && this.options.blobs) sweepOrphanBlobs(conn, this.options.blobs, [displaced]);
    }
    audit.committed();
    return this.finishChecking(run, null, 100);
  }

  private auditReview(
    run: AnalyzePassParams, { header }: AuditContext, outcome: AuditOutcome,
    quality: AuditOutcome['quality'], complete: boolean,
  ): ArchitectureReviewData {
    const { stored, priorReview, windowDays } = run;
    const { manifests, architect, reader } = outcome;
    const covered = manifests.reduce((sum, files) => sum + files.length, 0);
    const scanned = new Set(stored.files.map((file) => file.path));
    return {
      ...this.mergePasses(run, outcome.map, quality, null),
      // Only what answered this audit: the merge would otherwise keep an earlier review's model.
      model: architect ? `${architect.runner}/${architect.model}` : null,
      depth: 'deep', includesAudit: true, filesRead: covered,
      auditedFiles: unionReceipts(priorReview?.auditedFiles, manifests, this.now(), scanned, []),
      deepAudit: {
        version: 2, commitSha: header.commitSha, windowDays, state: complete ? 'complete' : 'partial',
        files: eligiblePaths(stored.files).size, covered, chunks: outcome.chunks, completedChunks: manifests.length,
        omittedFindings: outcome.omittedFindings, architect, reader,
      },
      // Parts still owed an answer keep the review due, measured from the last commit that was judged in full.
      ...(complete ? {} : { qualityPending: true, reviewCommitId: priorReview?.reviewCommitId ?? null }),
    };
  }

  /** What the map must describe again: everything changed since it was drawn, which quality-only reviews may have moved past. */
  private async pickMapTargets(
    stored: StoredSnapshot, review: ArchitectureReviewData | null, changedPaths: readonly string[],
    suppressions: ReadonlyMap<string, SuppressionEntry>, signal: AbortSignal,
  ) {
    const drawnAt = mapBaseline(review);
    const sinceDrawn = drawnAt === (review?.reviewCommitId ?? null)
      ? changedPaths : await computeChangedSinceReview(this.options.repoDir, stored, drawnAt, suppressions, signal);
    return pickReviewTargets(stored, review, sinceDrawn, suppressions);
  }

  /**
   * Scans a clean checkout of the current commit and plans a Deep audit of it, then runs `work` while that checkout
   * still stands. Without a commit or a checkout of its own there is nothing to plan.
   */
  private async withDeepPlan<T>(
    windowDays: ArchitectureWindowDays, review: ArchitectureReviewData | null, overrides: DeepOverrides, signal: AbortSignal,
    work: (preflight: Preflight, at: (Pick<AnalyzePassParams, 'cwd' | 'isolated' | 'stored' | 'changedPaths'>) | null) => Promise<T>,
  ): Promise<T> {
    const { worktrees, repoDir, blobs, conn } = this.options;
    const commitSha = (await runGit(repoDir, ['rev-parse', 'HEAD'], signal).catch(() => '')).trim();
    const missing = !COMMIT_SHA.test(commitSha) ? 'A Deep audit needs a committed version of the code.'
      : !worktrees || !blobs ? 'A Deep audit needs an isolated checkout of the code, which this engine cannot make.' : null;
    if (missing !== null) return work({ plan: unplanned('blocked', missing), audit: null }, null);
    return this.withAnalysisDir(commitSha, signal, async (dir) => {
      const scan = await scanProjectArchitecture({
        repoDir: dir.cwd, ...(this.options.recordsDir ? { recordsDir: this.options.recordsDir } : {}),
        conn, windowDays, nowMs: this.now(), signal,
        ...(this.options.maxFiles === undefined ? {} : { maxFiles: this.options.maxFiles }),
        ...(this.options.maxCommits === undefined ? {} : { maxCommits: this.options.maxCommits }),
      });
      const stored: StoredSnapshot = { ...scan, scannerVersion: SCANNER_VERSION, review };
      const changedPaths = await computeChangedSinceReview(repoDir, stored, review?.reviewCommitId ?? null, readSuppressions(conn), signal);
      signal.throwIfAborted();
      const preflight = preflightDeep({
        conn, blobs: blobs!, windowDays, scan, review, changedPaths, overrides,
        sources: this.options.snapshots?.() ?? null, parallelism: this.options.parallelism?.() ?? 1, now: this.now(),
      });
      return work(preflight, { ...dir, stored, changedPaths });
    });
  }

  /** Marks the review as reading, with the files it is shown to be checking. */
  private beginChecking(
    fileCount: number, windowDays: number, targets: ReturnType<typeof pickReviewTargets>, changedPaths: readonly string[],
  ): CheckingFile[] {
    const files = collectCheckingFiles(targets.targetParts, targets.targetFindings, changedPaths);
    this.checking = { ...this.checking, active: true, total: files.length, done: 0, files, startedAt: this.now(), error: null, ...buildCheckingSteps({ fileCount, windowDays, stage: 'reading', readingPct: 5 }) };
    return files;
  }

  /** What a run starts from, with the audited stamps of changed files dropped so none is passed over as recently read. */
  private async currentReview(
    stored: StoredSnapshot, changedPaths: readonly string[], suppressions: ReadonlyMap<string, SuppressionEntry>, signal: AbortSignal,
  ): Promise<ArchitectureReviewData | null> {
    const { review } = stored;
    if (!review) return null;
    const sinceAudited = await computeChangedSinceAudited(this.options.repoDir, stored, changedPaths, suppressions, signal);
    return { ...review, auditedFiles: stillAudited(review.auditedFiles, new Set(stored.files.map((file) => file.path)), sinceAudited) };
  }

  private async performFast(
    run: ReviewRun, windowDays: ArchitectureWindowDays, signal: AbortSignal, rowId: string, stored: StoredSnapshot,
  ): Promise<ArchitectureView> {
    const suppressions = readSuppressions(this.options.conn);
    const priorReview = stored.review ?? null;
    const changedPaths = await computeChangedSinceReview(this.options.repoDir, stored, priorReview?.reviewCommitId ?? null, suppressions, signal);
    signal.throwIfAborted();
    const due = duePasses(stored, priorReview, changedPaths);
    if (!due.quality) {
      run.skipped = true;
      this.checking = { ...this.checking, active: false };
      return this.get(windowDays);
    }
    const targets = due.map
      ? await this.pickMapTargets(stored, priorReview, changedPaths, suppressions, signal)
      : { targetParts: [], targetFindings: [], changedPaths };
    signal.throwIfAborted();
    const currentReview = await this.currentReview(stored, changedPaths, suppressions, signal);
    const inventory = buildRepoInventory(this.options.repoDir, stored.files, stored.parts, this.options.recordsDir);
    const files = this.beginChecking(stored.fileCount, windowDays, targets, changedPaths);
    const execute = () => this.withAnalysisDir(stored.commitSha, signal, (dir) => this.runFastPasses({
      rowId, stored, priorReview: currentReview, targets, changedPaths, inventory, files, windowDays, signal, depth: 'fast', run,
      scoped: isIncremental(priorReview), suppressions, reads: new Set(), ...dir,
    }, due.map));
    return this.options.lease ? this.options.lease(execute, signal) : execute();
  }

  private performDeep(
    run: ReviewRun, windowDays: ArchitectureWindowDays, signal: AbortSignal, rowId: string, row: StoredSnapshot,
  ): Promise<ArchitectureView> {
    const priorReview = row.review ?? null;
    return this.withDeepPlan(windowDays, priorReview, run.request, signal, async ({ plan, audit }, at) => {
      const refusal = refusalOf(plan, run.request.planId);
      if (refusal !== null || !audit || !at) {
        // Nothing was spent, so no review failed: whoever asked is told why, with the plan to confirm.
        if (refusal !== null) run.refusal = refusal;
        else run.skipped = true;
        this.checking = { ...this.checking, active: false, error: null };
        const view = await this.get(windowDays);
        return refusal === null ? view : { ...view, deepPlan: refusedPlan(plan, refusal) };
      }
      const { stored, changedPaths } = at;
      const suppressions = readSuppressions(this.options.conn);
      const targets = audit.header.passes.some(({ kind }) => kind === 'map')
        ? await this.pickMapTargets(stored, priorReview, changedPaths, suppressions, signal)
        : { targetParts: [], targetFindings: [], changedPaths };
      const currentReview = await this.currentReview(stored, changedPaths, suppressions, signal);
      // From the audited checkout: the live folder may hold uncommitted or newer manifests.
      const inventory = buildRepoInventory(at.cwd, stored.files, stored.parts, this.options.recordsDir);
      const files = this.beginChecking(stored.fileCount, windowDays, targets, changedPaths);
      return withinRunCap(signal, (capped) => this.runDeepAudit({
        rowId, stored, priorReview: currentReview, targets, changedPaths, inventory, files, windowDays, depth: 'deep', run,
        signal: capped, scoped: false, suppressions, reads: new Set(), cwd: at.cwd, isolated: at.isolated,
      }, audit));
    });
  }

  private async performAnalyze(windowDays: ArchitectureWindowDays, signal: AbortSignal, run: ReviewRun, rescan: boolean): Promise<ArchitectureView> {
    let fileCount = 0;
    try {
      signal.throwIfAborted();
      const target = await this.ensureSnapshotRow(windowDays, rescan);
      signal.throwIfAborted();
      if (!target) {
        run.skipped = true;
        this.checking = { ...this.checking, active: false };
        const settings = { enabled: isArchitectureEnabled(this.options.conn), ...readViewSettings(this.options.conn) };
        return emptyView(windowDays, this.snapshotChecking(), settings);
      }
      const { rowId, stored } = target;
      fileCount = stored.fileCount;
      const perform = run.depth === 'deep' ? this.performDeep : this.performFast;
      return await perform.call(this, run, windowDays, signal, rowId, stored).finally(() => { this.passSessionId = null; });
    } catch (error) {
      if (signal.aborted) return this.get(windowDays);
      this.setAllFileStatuses('failed');
      this.updateCheckingSteps(fileCount, windowDays, 'failed', undefined, this.checking.progressPct);
      this.checking = { ...this.checking, active: false, error: messageFrom(error) };
      throw error;
    }
  }

  /**
   * A runner may need to run shell commands just to read (Codex without a sandbox), so the review gets a throwaway detached
   * checkout of the scanned commit where nothing it does reaches the repository, and merges cannot move the code under it.
   */
  private async withAnalysisDir<T>(
    commitSha: string | null, signal: AbortSignal, work: (dir: Pick<AnalyzePassParams, 'cwd' | 'isolated'>) => Promise<T>,
  ): Promise<T> {
    const { worktrees, repoDir } = this.options;
    signal.throwIfAborted();
    if (!worktrees || !commitSha) return work({ cwd: repoDir, isolated: false });
    const tree = await worktrees.createReplay(null, commitSha, { install: false });
    try {
      signal.throwIfAborted();
      return await work({ cwd: tree.path, isolated: true });
    } finally {
      // A leftover is swept by worktree recovery, so failing to remove it must not replace the review's outcome.
      await worktrees.remove(tree).catch((error: unknown) => console.warn('relay-engine: removing the architecture review worktree failed', error));
    }
  }

  private setAllFileStatuses(status: CheckingFile['status']): void {
    const files = this.checking.files.map((file) => ({ ...file, status }));
    this.checking = { ...this.checking, files, done: status === 'done' ? files.length : 0 };
  }

  private invokeAnalyze(request: AnalyzePromptRequest): Promise<AnalyzePromptResult> {
    return this.options.analyzeRunner ? this.options.analyzeRunner(request) : this.runWithAcp(request);
  }

  private resolveAnalyzeLaunch(depth: ReviewDepth, pinned?: StepSlotConfig) {
    const { conn, blobs, snapshots } = this.options;
    if (!blobs || !snapshots) throw new Error('Architecture AI review is not configured on this engine.');
    const snap = snapshots();
    const route = pinned ?? architectureRoute(snap, depth);
    if (!route) throw new Error('No signed-in AI model is available to review architecture changes.');
    if (snap.workflows && snap.quota) {
      const problem = overrideProblem(route, { catalog: snap.workflows.catalog, subscriptions: snap.quota.subscriptions, now: this.now() });
      if (problem) throw new Error(problem);
    }
    const launch = runnerLaunch(route.runner, snap.quota?.subscriptions ?? null, secretEnvFor(snap.secrets, route.runner));
    if (typeof launch === 'string') throw new Error(launch);
    return { route, launch, conn, blobs };
  }

  private async runWithAcp(request: AnalyzePromptRequest): Promise<AnalyzePromptResult> {
    const { route, launch, conn, blobs } = this.resolveAnalyzeLaunch(request.depth, request.route);
    const sessionId = randomUUID();
    const at = this.now();
    conn.transaction(() => {
      conn.prepare(ENSURE_BACKGROUND_OWNER).run(BACKGROUND_OWNER, at, at, at);
      conn.prepare(ADD_REVIEW_SESSION).run(sessionId, route.runner, route.model, route.effort ?? null, BACKGROUND_OWNER, at, at);
      conn.changed('sessions', sessionId);
    });
    request.onSession?.(sessionId);
    const abort = new AbortController();
    const onCallerAbort = (): void => abort.abort(request.signal.reason);
    request.signal.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => abort.abort(new Error(`Architecture ${request.pass} pass timed out`)), PASS_TIMEOUT_MS);
    timer.unref();
    let idleTimer: NodeJS.Timeout | undefined;
    const onActivity = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abort.abort(new Error(`Architecture ${request.pass} pass stalled with no activity`)), IDLE_TIMEOUT_MS);
      idleTimer.unref();
    };
    onActivity();
    const offItems = watchToolCalls(conn, blobs, sessionId, request);
    try {
      const acp = await AcpSession.start({
        conn, blobs, spawn: this.options.spawn ?? spawnRunner, cwd: request.cwd, route, now: this.now, resume: null, deferThreadSave: true,
        env: launch.launch.env, budget: request.budget, dialect: dialectFor(launch.providerKey), agentName: 'Architecture', ...permissionsOf(request), onActivity,
        command: [launch.launch.command, ...launch.launch.args], caller: { role: 'chat', sessionId, dispatchId: null },
        ...(this.options.onAuthFailed ? { onAuthFailed: this.options.onAuthFailed } : {}),
        ...(this.options.onTurnUsage ? { onTurnUsage: this.options.onTurnUsage } : {}),
      }, abort.signal);
      abort.signal.addEventListener('abort', acp.kill, { once: true });
      try {
        const payloads = new ItemPayloads(conn, blobs);
        const ask = async (prompt: string): Promise<string> => {
          abort.signal.throwIfAborted();
          const end = await acp.prompt(prompt, 'system');
          abort.signal.throwIfAborted();
          if (end.stopReason === 'cancelled') throw new Error('Architecture review was cancelled');
          if (end.state === 'failed') throw new (end.accountRefused ? AccountError : Error)(end.stopReason ?? 'Architecture review failed');
          const row = conn.prepare(LAST_ASSISTANT_ITEM).get(sessionId) as { id: number } | undefined;
          return messageOf(row ? payloads.read(row.id) : null).text;
        };
        let text = await ask(request.prompt);
        // The session still holds everything it read, so resending costs far less than another pass.
        if (request.validate && !await request.validate(text)) text = await ask(JSON_REPAIR_PROMPT);
        const calls = conn.prepare(TOOL_CALL_ITEMS).all(sessionId) as { id: number }[];
        return {
          text, model: `${route.runner}/${route.model}`,
          reads: calls.flatMap((call) => toolCallReads(payloadOf(payloads.read(call.id)))),
        };
      } finally { abort.signal.removeEventListener('abort', acp.kill); acp.kill(); await acp.exited; }
    } finally {
      offItems();
      clearTimeout(timer);
      clearTimeout(idleTimer);
      request.signal.removeEventListener('abort', onCallerAbort);
      conn.transaction(() => { conn.prepare(CLOSE_REVIEW_SESSION).run(this.now(), sessionId); conn.changed('sessions', sessionId); });
      request.onSession?.(null);
    }
  }
}

type ArchitectureHandlers = Pick<RpcHandlerMap, 'architecture.get' | 'architecture.act'>;

/** Registers `architecture.get` and `architecture.act` on `EngineSession`. */
export function architectureHandlers(service: Pick<ArchitectureService, 'get' | 'scan' | 'analyze' | 'planDeep' | 'cancel' | 'keepAsIs' | 'setEnabled' | 'setAutoRefresh' | 'setSchedule'>): ArchitectureHandlers {
  return {
    'architecture.get': ({ windowDays, area }) => service.get(windowDays, area),
    'architecture.act': (input) => {
      if (input.op === 'setEnabled') return service.setEnabled(input.enabled, input.windowDays);
      if (input.op === 'setAutoRefresh') return service.setAutoRefresh(input.enabled, input.windowDays);
      if (input.op === 'setSchedule') return service.setSchedule(input.schedule, input.windowDays);
      if (input.op === 'scan') return service.scan(input.windowDays);
      if (input.op === 'analyze') {
        const { architectModel, readerModel, planId } = input;
        return service.analyze(input.windowDays, input.depth, { architectModel, readerModel, planId });
      }
      if (input.op === 'planDeep') {
        const { windowDays, architectModel, readerModel } = input;
        return service.planDeep(windowDays, { architectModel, readerModel })
          .then(async (deepPlan) => ({ ...await service.get(windowDays), deepPlan }));
      }
      if (input.op === 'cancel') return service.cancel(input.windowDays);
      return service.keepAsIs(input);
    },
  };
}
