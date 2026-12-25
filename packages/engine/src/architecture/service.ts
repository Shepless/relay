// ArchitectureService: cached zero-token snapshots, sparkline history, "Keep as-is" suppressions,
// debounced post-merge scans, code-reading AI passes (map, saved as soon as it is drawn, then quality review) under `agent` leases (one
// for a whole Fast review, one per pass of a Deep audit),
// live multi-stage checking progress, cancel support, and compact RPC views.
import { findingAreaOf, type ArchitectureFindingArea, type ArchitectureWindowDays, type RpcHandlerMap, type RpcOutput, type ViewPatch } from '@relay-v3/contract';
import { ItemPayloads, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { AcpSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch, secretEnvFor, spawnRunner } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { runGit } from '../git/git';
import type { Worktrees } from '../git/worktrees';
import type { Leased, ResourceBudget } from '../pipeline/containment';
import { architectureRoute } from '../routing/router';
import { messageOf, payloadOf } from '../views/chat-items';
import { BACKGROUND_OWNER } from '../views/chat-reads';
import {
  buildBlueprintPrompt, buildCheckingSteps, buildRepoInventory, extractToolCallTarget,
  countOpenAreas, foldAiFindings, fuseFindings, mapSignature, mergeBlueprintData, parseBlueprintResponse, resolveBlueprintView, type RepoInventory,
} from './blueprint';
import {
  joinSavedResults, mergeDeepReplies, owedKeys, planDeepPasses, resumablePasses, unjudgedResults, withPartResults, type QualityPass,
} from './deep-review';
import {
  AUTO_REFRESH_RETRY_MS, isReviewVersionStale, mergeScopedQuality, reverifyStoredReviewQuotes, reviewedPaths, scopeReview, shouldAutoRecheckFast, shouldAutoRefreshDaily,
  stillQuoted,
} from './freshness';
import {
  buildQualityReviewPrompt, finishQualityReview, parseQualityReviewResponse, passBudget, QUALITY_BUDGETS, qualityLimits, splitAccepted, trimToVerified,
  type QualityReviewReply,
} from './quality-review';
import { addReadPaths, stillAudited, toolCallReads } from './read-coverage';
import { chatsWithUnreadReport, endedCard, reportReview, saveReviewCard, settleInterruptedReviews, type ReviewCardRoute, type ReviewEnd } from './review-report';
import { boundViewSize, compactPartsView, mapBaseline, type ArchitectureReviewData, type ReviewDepth } from './review';
import { scanProjectArchitecture, SCANNER_VERSION } from './scanner';
import {
  ADD_REVIEW_SESSION, CLOSE_REVIEW_SESSION, ENSURE_BACKGROUND_OWNER, LAST_ASSISTANT_ITEM, LAST_TOOL_CALL_ITEM, TOOL_CALL_ITEMS,
  listedFindingCount, isArchitectureEnabled, latestScannerVersion, latestSnapshotRow, parseStoredSnapshot,
  latestReview, readAutoRefresh, readHistory, readSuppressions, recordAutoRefresh, saveSnapshotRow, setArchitectureEnabled,
  setAutoRefresh, updateSnapshotReview, upsertSuppression,
  type StoredSnapshot, type SuppressionEntry,
} from './store';

type ArchitectureView = RpcOutput<'architecture.get'>;
type CheckingProgress = ArchitectureView['checking'];
type CheckingFile = CheckingProgress['files'][number];

const DEFAULT_WINDOW_DAYS: ArchitectureWindowDays = 30;
const DEFAULT_DEBOUNCE_MS = 250;
const MAX_CHECKING_FILES = 24;
const PASS_TIMEOUT_MS = { map: 300_000, quality: 600_000 } as const;
/** A pass that says nothing for this long is stalled; anything it streams starts the wait again. */
const IDLE_TIMEOUT_MS = 180_000;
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
  readonly pass: keyof typeof PASS_TIMEOUT_MS;
  readonly depth: ReviewDepth;
  readonly prompt: string;
  readonly files: readonly string[];
  /** Where the model reads the code: a disposable worktree when `isolated`, else the repository itself. */
  readonly cwd: string;
  readonly isolated: boolean;
  /** The pass's own host slot's budget, which contains its runner; a Deep audit only. */
  readonly budget?: ResourceBudget | undefined;
  readonly signal: AbortSignal;
  readonly onProgress?: (update: AnalyzeProgressUpdate) => void;
  /** Whether a reply can be used; a live session is asked once to resend one that cannot. */
  readonly validate?: (text: string) => boolean;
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
  readonly spawn?: AcpSessionOptions['spawn'];
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  readonly analyzeRunner?: ArchitectureAnalyzeRunner;
  /** Wakes a chat that was mailed a review's report. */
  readonly onMail?: (sessionId: string) => void;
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
  readonly startedAt: number;
  /** What `checking` reads as this review begins. */
  readonly checking: CheckingProgress;
  /** The chats that asked for it: each has its card and is told how it ends. */
  readonly watchers: Set<string>;
}

interface Analysis {
  readonly work: Promise<ArchitectureView>;
  readonly controller: AbortController;
  readonly run: ReviewRun;
}

const idleChecking = (): CheckingProgress => ({
  active: false, total: 0, done: 0, files: [], startedAt: null, error: null, steps: [], progressPct: 0,
});
const normalizeWindowDays = (value: number | undefined): ArchitectureWindowDays =>
  value === 7 || value === 30 || value === 90 ? value : DEFAULT_WINDOW_DAYS;

type Settings = Pick<ArchitectureView, 'enabled' | 'autoRefresh' | 'lastAutoRefreshAt'>;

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
  const auditedAt = review.completedPasses?.commitSha ?? review.reviewCommitId;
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
function duePasses(stored: StoredSnapshot, review: ArchitectureReviewData | null, changedPaths: readonly string[], depth: ReviewDepth) {
  const map = isMapDue(stored, review);
  // Reviews from before quote verification are redone once.
  const quality = map || Boolean(review?.qualityPending) || isReviewVersionStale(review) || changedPaths.length > 0
    || (depth === 'deep' && review?.depth !== 'deep');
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
const isIncremental = (depth: ReviewDepth, prior: ArchitectureReviewData | null): boolean =>
  depth === 'fast' && prior?.includesAudit === true && !isReviewVersionStale(prior);

/** One pass for Fast, over what `scope` asks about; one per major part for Deep. */
function planPasses(
  { stored, priorReview, changedPaths, depth, suppressions }: AnalyzePassParams, scope: ReturnType<typeof scopeReview> | null,
): QualityPass[] {
  const scanned = new Set(stored.files.map((file) => file.path));
  const pass = {
    focus: undefined, candidates: scope?.candidates ?? stored.candidates ?? [], priorReview: scope?.promptReview ?? priorReview,
    changedPaths: changedPaths.filter((path) => scanned.has(path)),
  };
  return depth === 'deep' ? planDeepPasses(stored, pass.candidates, pass.priorReview, pass.changedPaths, suppressions) : [pass];
}

const checkpointOf = (
  commitSha: string | null, answered: readonly QualityPass[], startedAt: number, owed: readonly string[],
): ArchitectureReviewData['completedPasses'] =>
  (commitSha ? { commitSha, labels: answered.flatMap(({ focus }) => (focus ? [focus.label] : [])), startedAt, owed } : undefined);

/** What a run read, on top of the earlier run it resumes: a file both opened counts once. */
function readCoverage({ stored, priorReview, reads }: AnalyzePassParams, resumed: boolean, at: number) {
  const read = [...reads].sort();
  const earlier = priorReview?.auditedFiles ?? {};
  const auditedFiles = { ...earlier, ...Object.fromEntries(read.map((path) => [path, at])) };
  if (!resumed) return { startedAt: at, filesRead: read.length, auditedFiles };
  const startedAt = priorReview?.completedPasses?.startedAt ?? 0;
  const added = read.filter((path) => (earlier[path] ?? -1) < startedAt);
  return { startedAt, filesRead: Math.min(stored.fileCount, (priorReview?.filesRead ?? 0) + added.length), auditedFiles };
}

/** The passes this run makes; a Deep audit leaves out those already answered for the commit. */
function planRun(params: AnalyzePassParams, scope: ReturnType<typeof scopeReview> | null) {
  const planned = planPasses(params, scope);
  return params.depth === 'deep' ? resumablePasses(planned, params.priorReview, params.stored.commitSha) : { pending: planned, done: [] };
}

/** A resumed audit's finished passes answered in an earlier run, and only their saved results remain. */
const savedResults = (review: ArchitectureReviewData | null, resumed: boolean) =>
  (resumed ? [{ findings: review?.semanticFindings ?? [], approaches: review?.patterns ?? [] }] : []);

/** Where one AI pass sits in the progress bar. */
interface PassSlot {
  readonly start: number;
  readonly end: number;
  /** `Pass X/Y · <part>` on a multi-pass Deep audit, kept while files are read. */
  readonly prefix: string | null;
}

/** Tool calls after which a pass shows half of its share: a pass's length is unknown, so it only ever nears the end. */
const HALFWAY_CALLS = 8;

/** The passes split 5-95% evenly. */
function passSlot(index: number, total: number, depth: ReviewDepth, part: string): PassSlot {
  const at = (pass: number): number => 5 + Math.round((90 * pass) / total);
  return { start: at(index), end: at(index + 1), prefix: depth === 'deep' && total > 1 ? `Pass ${index + 1}/${total} · ${part}` : null };
}

const passPct = ({ start, end }: PassSlot, calls: number): number =>
  start + Math.floor(((end - 1 - start) * calls) / (calls + HALFWAY_CALLS));

/** The seams and Structure passes, which run only once every pass before them has answered. */
const needsEveryEarlierPass = ({ seams, focus }: QualityPass): boolean => seams === true || focus?.mode === 'structure_only';

const incompleteNote = (failed: number, ran: number, cause: unknown): string | null => (failed === 0 ? null
  : `${failed} of ${ran} audit passes failed, so their earlier results were kept: ${cause instanceof Error ? cause.message : String(cause)}`);

/** What a saved review records about how its quality review ran; nothing for older reviews. */
const coverageOf = (review: ArchitectureReviewData | null) => ({
  ...(review?.depth === undefined ? {} : { depth: review.depth }),
  ...(review?.filesRead === undefined ? {} : { filesRead: review.filesRead }),
});

/** A review from an older reviewer never judged quality, so it is not reported as a quality check. */
function qualityCheckOf(
  review: ArchitectureReviewData | null, files: StoredSnapshot['files'], changedSinceAudited: readonly string[],
): ArchitectureView['review'] {
  if (!review || isReviewVersionStale(review)) return null;
  return {
    reviewCommitId: review.reviewCommitId, reviewedAt: review.reviewedAt, model: review.model, systemSummary: review.systemSummary,
    ...coverageOf(review),
    ...(review.auditedFiles === undefined ? {} : {
      filesAudited: Object.keys(stillAudited(review.auditedFiles, new Set(files.map((file) => file.path)), changedSinceAudited)).length,
    }),
  };
}

function buildView(
  stored: StoredSnapshot, windowDays: ArchitectureWindowDays, suppressions: ReadonlyMap<string, SuppressionEntry>,
  changed: { readonly sinceReview: readonly string[]; readonly sinceAudited: readonly string[] },
  history: ArchitectureView['history'], checking: CheckingProgress, settings: Settings, area?: ArchitectureFindingArea,
): ArchitectureView {
  const review = stored.review ?? null;
  const findings = fuseFindings(stored.findings, review?.semanticFindings ?? [], stored.files, suppressions, review?.findings ?? {});
  const blueprint = resolveBlueprintView(stored, review, findings);
  const { parts, ...health } = foldAiFindings(stored, compactPartsView(stored.parts, stored.files, review, stored.folders), findings);
  return boundViewSize({
    ...settings, hasSnapshot: true, commitSha: stored.commitSha, reviewCommitId: review?.reviewCommitId ?? null,
    historyUnavailable: stored.historyUnavailable, hasBuildHistory: stored.hasBuildHistory ?? stored.files.some((f) => f.failedBuilds > 0), truncated: stored.truncated, windowDays, scannedAt: stored.scannedAt,
    fileCount: stored.fileCount, ...health, cycleCount: stored.cycleCount, cycles: stored.cycles,
    outdatedDocCount: stored.outdatedDocCount, outdatedDocs: stored.outdatedDocs, changedFiles: stored.changedFiles,
    changedFilesSinceReview: changed.sinceReview.length, changedPathsSinceReview: [...changed.sinceReview],
    systemSummary: review?.systemSummary || null,
    review: qualityCheckOf(review, stored.files, changed.sinceAudited),
    parts, links: stored.links, ...blueprint, coChangeGroups: stored.coChangeGroups,
    // Filtered after health and the map are worked out, and before the size limit, so the chosen group keeps its room.
    findings: area ? findings.filter((f) => findingAreaOf(f) === area) : findings, ...countOpenAreas(findings), history, checking,
  });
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
  /** Windows whose next saved scan follows a merge, and so may start the daily refresh. */
  private readonly mergedWindows = new Set<ArchitectureWindowDays>();
  /** When a merge may retry a failed daily refresh. Kept in memory: after a restart the 24-hour wait simply applies. */
  private refreshRetryAt: number | null = null;
  /** Kept in memory: after a restart the next merge may simply re-check. */
  private lastFastRecheckAt: number | null = null;
  private readonly versionChecked = new Set<ArchitectureWindowDays>();
  private checking: CheckingProgress = idleChecking();
  private started = false;
  private closed = false;

  constructor(private readonly options: ArchitectureServiceOptions) {
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  async get(requestedWindow?: ArchitectureWindowDays, area?: ArchitectureFindingArea): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const enabled = isArchitectureEnabled(this.options.conn);
    const settings = (): Settings => ({ enabled, ...readAutoRefresh(this.options.conn) });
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
      this.mergedWindows.clear();
      this.abortActiveAnalysis();
      return this.get(windowDays);
    }
    if (!wasEnabled) { await this.runScan(windowDays); this.maybeAutoAnalyze(windowDays); }
    return this.get(windowDays);
  }

  async setAutoRefresh(enabled: boolean, requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    setAutoRefresh(this.options.conn, enabled);
    return this.get(requestedWindow);
  }

  async scan(requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    await this.runScan(windowDays);
    return this.get(windowDays);
  }

  /** Re-scans after a merge, then starts the daily AI audit, or a Fast re-check of flagged items, if one is due. */
  onPostMerge(windowDays: ArchitectureWindowDays = DEFAULT_WINDOW_DAYS): void {
    this.mergedWindows.add(windowDays);
    this.scheduleScan(windowDays);
  }

  scheduleScan(windowDays: ArchitectureWindowDays = DEFAULT_WINDOW_DAYS): void {
    if (this.closed || !this.options.conn.db.isOpen || !isArchitectureEnabled(this.options.conn)) return;
    clearTimeout(this.scanTimers.get(windowDays));
    const timer = setTimeout(() => {
      this.scanTimers.delete(windowDays);
      if (this.closed || !this.options.conn.db.isOpen || !isArchitectureEnabled(this.options.conn)) return;
      if (this.scans.has(windowDays)) { this.rescanPending.add(windowDays); return; }
      void this.runScan(windowDays)
        .then(() => (this.mergedWindows.delete(windowDays) ? this.refreshDaily(windowDays) : undefined))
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

  async analyze(requestedWindow?: ArchitectureWindowDays, depth: ReviewDepth = 'fast'): Promise<ArchitectureView> {
    return this.startAnalysis(requestedWindow, depth);
  }

  /**
   * Scans and reviews in the background. A chat that asks gets a live card, and a report mailed to wake it when the
   * review ends, also when it joins one already running.
   */
  startAnalyzeAsync(
    { windowDays: requested, depth = 'fast', sessionId }: { readonly windowDays?: ArchitectureWindowDays | undefined; readonly depth?: ReviewDepth | undefined; readonly sessionId?: string | undefined },
  ): AsyncAnalyzeStart {
    const windowDays = normalizeWindowDays(requested);
    const active = this.analyses.get(windowDays);
    const alreadyRunning = active !== undefined && !active.controller.signal.aborted;
    if (alreadyRunning && depth === 'deep' && active.run.depth === 'fast') throw new Error(FAST_RUNNING);
    void this.startAnalysis(windowDays, depth, true).catch((error: unknown) => {
      if (!this.closed) console.warn('relay-engine: background architecture review failed', error);
    });
    const analysis = this.analyses.get(windowDays)!;
    const { run } = analysis;
    if (sessionId !== undefined && !run.watchers.has(sessionId)) this.watch(analysis, sessionId);
    const { runId, runner, model, effort } = run;
    return { started: true, alreadyRunning, runId, depth: run.depth, runner, model, effort };
  }

  /** Settles the cards and mails the reports of reviews the last engine left running. Call once, before any review starts. */
  recover(): void {
    settleInterruptedReviews(this.options.conn, this.now(), this.options.blobs);
  }

  /** Wakes, once, the chats whose review report no engine has delivered yet. Call when their runners can start. */
  start(): void {
    if (this.started || !this.isOpen()) return;
    this.started = true;
    for (const sessionId of chatsWithUnreadReport(this.options.conn)) this.options.onMail?.(sessionId);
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

  private watch({ work, controller, run }: Analysis, sessionId: string): void {
    run.watchers.add(sessionId);
    const { conn, blobs, onMail } = this.options;
    conn.transaction(() => saveReviewCard(conn, sessionId, this.runningCard(run), this.now()));
    const tell = (end: ReviewEnd): void => {
      // A review the engine's stop cut short keeps its running card, which `recover` settles on the next start.
      if (!conn.db.isOpen || (controller.signal.reason as Error | undefined)?.message === ENGINE_STOPPING) return;
      const at = this.now();
      // Closing leaves nothing to wake: `start` wakes the chat on the next start.
      if (reportReview(conn, sessionId, endedCard(this.cardOf(run), end, at), at, blobs) && !this.closed) onMail?.(sessionId);
    };
    void work
      .then((view) => tell(controller.signal.aborted ? { state: 'cancelled' } : { state: 'completed', view }),
        (error: unknown) => tell(controller.signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: error instanceof Error ? error.message : String(error) }))
      .catch((error: unknown) => console.warn('relay-engine: reporting an architecture review failed', error));
  }

  /** Tells the work rail the review moved, and rewrites the cards of the chats watching it. */
  private publish(): void {
    const { conn } = this.options;
    if (!conn.db.isOpen) return;
    const run = this.checking.active ? this.current : null;
    conn.transaction(() => {
      conn.changed('architecture_checking', '1');
      for (const sessionId of run?.watchers ?? []) saveReviewCard(conn, sessionId, this.runningCard(run!), this.now());
    });
  }

  /** A review on the model routed for `depth`, with the `checking` it begins on. */
  private newRun(depth: ReviewDepth): ReviewRun {
    const route = this.options.snapshots ? architectureRoute(this.options.snapshots(), depth) : null;
    const startedAt = this.now();
    const checking: CheckingProgress = {
      ...idleChecking(), active: true, startedAt, depth,
      ...(route ? { runner: route.runner, model: route.model, effort: route.effort ?? null } : {}),
    };
    return {
      runId: randomUUID(), depth, startedAt, checking, watchers: new Set(),
      runner: route?.runner ?? null, model: route?.model ?? null, effort: route?.effort ?? null,
    };
  }

  private startAnalysis(requestedWindow: ArchitectureWindowDays | undefined, depth: ReviewDepth, rescan = false): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const active = this.analyses.get(windowDays);
    if (active && !active.controller.signal.aborted) {
      if (depth === 'deep' && active.run.depth === 'fast') return Promise.reject(new Error(FAST_RUNNING));
      return active.work;
    }
    const controller = new AbortController();
    const run = this.newRun(depth);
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
      return this.performAnalyze(windowDays, controller.signal, depth, rescan);
    }).finally(() => {
      if (this.analyses.get(windowDays)?.work === work) this.analyses.delete(windowDays);
      this.publish();
    });
    this.analyses.set(windowDays, { work, controller, run });
    this.publish();
    return work;
  }

  async close(): Promise<void> {
    this.closed = true;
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
    void this.analyze(windowDays).catch((error: unknown) => {
      if (!this.closed) console.warn('relay-engine: initial architecture blueprint failed', error);
    });
  }

  private isOpen(): boolean {
    return !this.closed && this.options.conn.db.isOpen;
  }

  private async refreshDaily(windowDays: ArchitectureWindowDays): Promise<void> {
    const { conn, repoDir } = this.options;
    // Read before the diff below, so turning the toggle on meanwhile cannot spend the day's refresh on a merge from while it was off.
    if (!this.isOpen() || !readAutoRefresh(conn).autoRefresh) return;
    const row = latestSnapshotRow(conn, windowDays);
    const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
    if (!stored?.review?.reviewCommitId) return;
    const { review } = stored;
    const suppressions = readSuppressions(conn);
    const changedPaths = await computeChangedSinceReview(repoDir, stored, review.reviewCommitId, suppressions, this.abort.signal);
    // No await from here to the claim, so two merges can never both start a run.
    if (!this.isOpen() || this.analyses.size > 0) return;
    const nowMs = this.now();
    const common = {
      enabled: isArchitectureEnabled(conn), ...readAutoRefresh(conn), nowMs, review, changedPaths, mapChanged: isMapDue(stored, review),
    };
    const deepDue = this.canAutoAnalyze('deep') && shouldAutoRefreshDaily({
      ...common, retryAt: this.refreshRetryAt, trackedPaths: reviewedPaths(review, stored.files, stored.candidates ?? []),
    });
    if (!deepDue) return this.recheckFlagged(windowDays, common, suppressions);
    recordAutoRefresh(conn, nowMs);
    await this.runDailyRefresh(windowDays);
  }

  /** Leaves `lastAutoRefreshAt` alone, so the daily audit still falls due on time. */
  private async recheckFlagged(
    windowDays: ArchitectureWindowDays,
    state: Omit<Parameters<typeof shouldAutoRecheckFast>[0], 'lastFastRecheckAt' | 'suppressedKeys'>,
    suppressions: ReadonlyMap<string, SuppressionEntry>,
  ): Promise<void> {
    const suppressedKeys = new Set([...suppressions].filter(([, entry]) => entry.keptAsIs).map(([key]) => key));
    if (!this.canAutoAnalyze('fast') || !shouldAutoRecheckFast({ ...state, suppressedKeys, lastFastRecheckAt: this.lastFastRecheckAt })) return;
    this.lastFastRecheckAt = state.nowMs;
    await this.startAnalysis(windowDays, 'fast');
  }

  private async runDailyRefresh(windowDays: ArchitectureWindowDays): Promise<void> {
    const isRetry = this.refreshRetryAt !== null;
    this.refreshRetryAt = null;
    try {
      await this.startAnalysis(windowDays, 'deep');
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

  private runScan(windowDays: ArchitectureWindowDays): Promise<void> {
    const active = this.scans.get(windowDays);
    if (active) return active;
    const work = this.executeScan(windowDays).finally(() => {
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

  private async executeScan(windowDays: ArchitectureWindowDays): Promise<void> {
    const scan = await scanProjectArchitecture({
      repoDir: this.options.repoDir, ...(this.options.recordsDir ? { recordsDir: this.options.recordsDir } : {}),
      conn: this.options.conn, windowDays, nowMs: this.now(), signal: this.abort.signal,
      ...(this.options.maxFiles === undefined ? {} : { maxFiles: this.options.maxFiles }),
      ...(this.options.maxCommits === undefined ? {} : { maxCommits: this.options.maxCommits }),
    });
    if (this.closed || !this.options.conn.db.isOpen) return;
    const refresh = await reverifyStoredReviewQuotes(this.options.repoDir, latestReview(this.options.conn));
    if (!this.closed && this.options.conn.db.isOpen) saveSnapshotRow(this.options.conn, scan, refresh);
  }

  private async ensureSnapshotRow(windowDays: ArchitectureWindowDays, rescan: boolean): Promise<{ rowId: string; stored: StoredSnapshot } | null> {
    await (rescan ? this.runScan(windowDays) : this.healLegacySnapshot(windowDays));
    let targetRow = latestSnapshotRow(this.options.conn, windowDays);
    if (!targetRow) { await this.runScan(windowDays); targetRow = latestSnapshotRow(this.options.conn, windowDays); }
    const stored = targetRow ? parseStoredSnapshot(targetRow.snapshotJson) : null;
    return targetRow && stored ? { rowId: targetRow.id, stored } : null;
  }

  private async runMapPass(params: AnalyzePassParams, total: number) {
    const { stored, priorReview, targets, inventory, signal } = params;
    const readingLabel = targets.targetParts[0] ? `Reading ${targets.targetParts[0].path}…` : 'Reading codebase…';
    const prompt = buildBlueprintPrompt({
      inventory, repoParts: stored.parts, targetFiles: stored.files, links: stored.links, changedPaths: targets.changedPaths,
      isIncremental: Boolean(priorReview?.reviewCommitId), priorReview,
      targetParts: targets.targetParts, targetFindings: targets.targetFindings,
    });
    const parse = (text: string) => parseBlueprintResponse(
      text, new Set(stored.parts.map((part) => part.id)), new Set(stored.findings.map((finding) => finding.key)), inventory,
    );
    const response = await this.runPass(params, 'map', prompt, readingLabel, passSlot(0, total, params.depth, 'System map'), (text) => {
      const reply = parse(text);
      return Boolean(reply?.systemSummary.trim()) && reply!.roles.length > 0;
    });
    const parsed = parse(response.text);
    signal.throwIfAborted();
    if (!parsed) throw new Error('Architecture review returned invalid JSON.');
    if (!parsed.systemSummary.trim() || parsed.roles.length === 0) {
      throw new Error('Architecture review returned an incomplete blueprint (missing summary or roles).');
    }
    return parsed;
  }

  /** One pass's failure costs only its own part; the run fails when no pass succeeds or it is cancelled. The seams and
   *  Structure passes are left for a retry when an earlier pass failed: seams would judge an incomplete picture, and a
   *  resumed audit keeps what a finished part pass saved only if nothing after it answered first. */
  private async runQualityPasses(
    params: AnalyzePassParams, passes: readonly QualityPass[], scoped: boolean, resumed: boolean, mapPasses: number,
  ) {
    const replies: QualityReviewReply[] = [];
    const ran: QualityPass[] = [];
    const failed: QualityPass[] = [];
    const saved = savedResults(params.priorReview, resumed);
    let model: string | null = null;
    let cause: unknown = null;
    for (const [index, planned] of passes.entries()) {
      if (failed.length > 0 && needsEveryEarlierPass(planned)) continue;
      const pass = planned.seams ? withPartResults(planned, [...saved, ...replies]) : planned;
      ran.push(planned);
      const { focus } = pass;
      const slot = passSlot(mapPasses + index, mapPasses + passes.length, params.depth, focus?.label ?? 'Code quality');
      try {
        const answer = await this.askQuality(params, pass, scoped, slot);
        // Before the seams pass is told about it, and before it is merged with the others.
        replies.push(await trimToVerified(params.cwd, answer.reply, passBudget(scoped, planned.seams === true, planned.focus?.mode)));
        model = answer.model;
      } catch (error) {
        params.signal.throwIfAborted();
        if (passes.length > 1) console.warn(`relay-engine: architecture audit pass ${index + 1} of ${passes.length} failed`, error);
        failed.push(planned);
        cause ??= error;
      }
    }
    if (replies.length === 0) throw cause;
    return { replies, model, ran, failed, incomplete: incompleteNote(failed.length, ran.length, cause) };
  }

  private async askQuality(params: AnalyzePassParams, pass: QualityPass, scoped: boolean, slot: PassSlot) {
    const { inventory } = params;
    const prompt = buildQualityReviewPrompt({
      inventory, changedPaths: pass.changedPaths, scoped, candidates: pass.candidates, priorReview: pass.priorReview,
      ...(pass.focus ? { focus: pass.focus } : {}), suppressions: params.suppressions,
    });
    const parse = (text: string) => parseQualityReviewResponse(text, inventory, qualityLimits(scoped).approaches, pass.focus?.mode);
    const response = await this.runPass(params, 'quality', prompt, 'Checking code quality…', slot, (text) => parse(text) !== null);
    const reply = parse(response.text);
    if (!reply) throw new Error('Quality review returned invalid JSON.');
    return { reply, model: response.model };
  }

  private planQuality(params: AnalyzePassParams) {
    const { stored, priorReview } = params;
    const scope = params.scoped && priorReview ? scopeReview(priorReview, stored.candidates ?? [], params.changedPaths, params.suppressions) : null;
    return { scope, ...planRun(params, scope) };
  }

  private async runQualityPass(params: AnalyzePassParams, { scope, pending, done }: ReturnType<ArchitectureService['planQuality']>, mapPasses: number) {
    const { stored, priorReview, signal, depth, cwd } = params;
    const { replies, model, ran, failed, incomplete } = await this.runQualityPasses(params, pending, scope !== null, done.length > 0, mapPasses);
    // Read again: the owner may have kept a finding as-is while the AI worked, which pins its ID.
    const choices = new Map([...params.suppressions, ...readSuppressions(this.options.conn)]);
    const finish = (reply: QualityReviewReply, budget: Parameters<typeof finishQualityReview>[3]) =>
      finishQualityReview(cwd, reply, priorReview?.semanticFindings, budget, choices);
    const quality = depth === 'deep'
      ? await finish(mergeDeepReplies(replies), QUALITY_BUDGETS.deep)
      : await finish(replies[0]!, passBudget(scope !== null, false));
    signal.throwIfAborted();
    // Accepted findings are carried over below, so here they neither fill the ceiling nor get dropped for not being repeated.
    const open = priorReview && {
      ...priorReview, semanticFindings: splitAccepted(priorReview.semanticFindings ?? [], params.suppressions).active,
    };
    const unjudged = unjudgedResults(stored, open, ran, failed);
    const merged = depth === 'deep' ? joinSavedResults(open, done, unjudged, quality) : { kept: scope, quality };
    const { startedAt, ...coverage } = readCoverage(params, done.length > 0, this.now());
    const answered = [...done, ...ran.filter((pass) => !failed.includes(pass))];
    const judged = merged.kept ? mergeScopedQuality(merged.kept, merged.quality) : merged.quality;
    return {
      quality: await this.withAccepted(params, judged), model, incomplete,
      completedPasses: incomplete === null ? undefined : checkpointOf(
        stored.commitSha, answered, startedAt, owedKeys(open, done, unjudged, quality.semanticFindings),
      ),
      coverage,
    };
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

  /** A Deep audit leases per pass instead (`onReviewer`): holding a slot for the run too would deadlock a one-slot host. */
  private withRunSlot<T>(depth: ReviewDepth, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return depth === 'fast' && this.options.lease ? this.options.lease(work, signal) : work();
  }

  /**
   * A Deep pass takes its own host slot and checkout: reviewers never share files, and none waits for a slot the run
   * itself holds. A Fast review works in the run's.
   */
  private onReviewer<T>(
    { depth, stored, signal, cwd, isolated }: AnalyzePassParams, work: (reviewer: Reviewer) => Promise<T>,
  ): Promise<T> {
    if (depth !== 'deep') return work({ cwd, isolated });
    const inOwnDir = (budget: ResourceBudget | undefined) =>
      this.withAnalysisDir(stored.commitSha, signal, (dir) => work({ ...dir, budget }));
    return this.options.lease ? this.options.lease((grant) => inOwnDir(grant.budget), signal) : inOwnDir(undefined);
  }

  private async runPass(
    params: AnalyzePassParams, pass: AnalyzePromptRequest['pass'], prompt: string,
    label: string, slot: PassSlot, validate: (text: string) => boolean,
  ): Promise<AnalyzePromptResult> {
    const { stored, files, windowDays, signal, depth, reads } = params;
    signal.throwIfAborted();
    let calls = 0;
    let shown = slot.prefix ?? label;
    this.updateCheckingSteps(stored.fileCount, windowDays, 'reading', shown, slot.start);
    const response = await this.onReviewer(params, async (reviewer) => {
      const answer = await this.invokeAnalyze({
        ...reviewer, pass, depth, prompt, files: files.map((file) => file.path), signal, validate,
        onProgress: ({ file }) => {
          if (!this.checking.active || signal.aborted) return;
          if (file) shown = slot.prefix ? `${slot.prefix} — ${file}` : `Reading ${file}…`;
          this.updateCheckingSteps(stored.fileCount, windowDays, 'reading', shown, passPct(slot, ++calls));
        },
      });
      // Before the checkout goes, as the paths are relative to it. An unusable answer covers nothing.
      if (validate(answer.text)) addReadPaths(reads, answer.reads ?? [], reviewer.cwd, new Set(stored.files.map((file) => file.path)));
      return answer;
    });
    signal.throwIfAborted();
    return response;
  }

  private mergePasses(
    { stored, priorReview, targets }: AnalyzePassParams, map: Parameters<typeof mergeBlueprintData>[0]['map'],
    quality: Parameters<typeof mergeBlueprintData>[0]['quality'], model: string | null,
  ): ArchitectureReviewData {
    const targetPartIds = new Set(targets.targetParts.map((part) => part.id));
    const targetFindingKeys = new Set(targets.targetFindings.map((finding) => finding.key));
    return mergeBlueprintData({
      prior: priorReview, map, quality, nextCommitSha: stored.commitSha, reviewedAt: this.now(), model,
      unchangedPartIds: new Set(stored.parts.map((part) => part.id).filter((id) => !targetPartIds.has(id))),
      unchangedFindingKeys: new Set(stored.findings.map((finding) => finding.key).filter((key) => !targetFindingKeys.has(key))),
      parts: stored.parts, links: stored.links,
    });
  }

  private async saveReview({ rowId, stored, windowDays, signal }: AnalyzePassParams, merged: ArchitectureReviewData): Promise<void> {
    // Merges may have landed while the AI worked, so findings carried over from before are checked against today's files.
    const refresh = await reverifyStoredReviewQuotes(this.options.repoDir, merged);
    signal.throwIfAborted();
    const review = refresh(merged);
    if (!this.closed && this.options.conn.db.isOpen) {
      updateSnapshotReview(this.options.conn, rowId, windowDays, review, listedFindingCount(stored.findings, review));
    }
  }

  /** Saves a new map at once, so a quality review that fails or is cancelled cannot discard it. The earlier quality
   *  results and their baseline stay as they were. */
  private async checkpointMap(params: AnalyzePassParams, map: Awaited<ReturnType<ArchitectureService['runMapPass']>>): Promise<void> {
    const { patterns, semanticFindings, reviewCommitId, reviewedAt, model, blueprintVersion, includesAudit } = { ...NO_QUALITY_YET, ...params.priorReview };
    await this.saveReview(params, {
      ...this.mergePasses(params, map, { patterns, semanticFindings }, null),
      reviewCommitId, reviewedAt, model, blueprintVersion, includesAudit, qualityPending: true, ...coverageOf(params.priorReview),
      completedPasses: params.priorReview?.completedPasses, auditedFiles: params.priorReview?.auditedFiles ?? {},
    });
  }

  private async runAnalyzePasses(params: AnalyzePassParams, drawMap: boolean): Promise<ArchitectureView> {
    const { stored, windowDays, depth, scoped, priorReview } = params;
    this.setAllFileStatuses('checking');
    const plan = this.planQuality(params);
    const mapPasses = drawMap ? 1 : 0;
    const map = drawMap ? await this.runMapPass(params, mapPasses + plan.pending.length) : null;
    if (map) await this.checkpointMap(params, map);
    const { quality, model, incomplete, completedPasses, coverage } = await this.runQualityPass(params, plan, mapPasses);
    this.updateCheckingSteps(stored.fileCount, windowDays, 'writing');
    await this.saveReview(params, {
      ...this.mergePasses(params, map, quality, model), depth, ...coverage, includesAudit: depth === 'deep' || scoped, completedPasses,
      // Parts still owed a verdict keep the review due, measured from the last commit that was judged in full.
      ...(incomplete === null ? {} : { qualityPending: true, reviewCommitId: priorReview?.reviewCommitId ?? null }),
    });
    this.setAllFileStatuses('done');
    this.updateCheckingSteps(stored.fileCount, windowDays, 'done', undefined, 100);
    this.checking = { ...this.checking, active: false, done: this.checking.total, error: incomplete };
    return this.get(windowDays);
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

  private async performAnalyze(windowDays: ArchitectureWindowDays, signal: AbortSignal, depth: ReviewDepth, rescan: boolean): Promise<ArchitectureView> {
    let fileCount = 0;
    try {
      signal.throwIfAborted();
      const target = await this.ensureSnapshotRow(windowDays, rescan);
      signal.throwIfAborted();
      if (!target) {
        this.checking = { ...this.checking, active: false };
        const settings = { enabled: isArchitectureEnabled(this.options.conn), ...readAutoRefresh(this.options.conn) };
        return emptyView(windowDays, this.snapshotChecking(), settings);
      }
      const { rowId, stored } = target;
      fileCount = stored.fileCount;
      const suppressions = readSuppressions(this.options.conn);
      const priorReview = stored.review ?? null;
      const changedPaths = await computeChangedSinceReview(this.options.repoDir, stored, priorReview?.reviewCommitId ?? null, suppressions, signal);
      signal.throwIfAborted();
      const due = duePasses(stored, priorReview, changedPaths, depth);
      if (!due.quality) {
        this.checking = { ...this.checking, active: false };
        return this.get(windowDays);
      }
      const targets = due.map
        ? await this.pickMapTargets(stored, priorReview, changedPaths, suppressions, signal)
        : { targetParts: [], targetFindings: [], changedPaths };
      signal.throwIfAborted();
      const scoped = isIncremental(depth, priorReview);
      const sinceAudited = await computeChangedSinceAudited(this.options.repoDir, stored, changedPaths, suppressions, signal);
      // Dropped before planning, so a changed file is not passed over as recently read.
      const currentReview = priorReview && {
        ...priorReview, auditedFiles: stillAudited(priorReview.auditedFiles, new Set(stored.files.map((file) => file.path)), sinceAudited),
      };
      const inventory = buildRepoInventory(this.options.repoDir, stored.files, stored.parts, this.options.recordsDir);
      const files = collectCheckingFiles(targets.targetParts, targets.targetFindings, changedPaths);
      this.checking = { ...this.checking, active: true, total: files.length, done: 0, files, startedAt: this.now(), error: null, ...buildCheckingSteps({ fileCount, windowDays, stage: 'reading', readingPct: 5 }) };
      const execute = () => this.withAnalysisDir(stored.commitSha, signal, (dir) => this.runAnalyzePasses(
        { rowId, stored, priorReview: currentReview, targets, changedPaths, inventory, files, windowDays, signal, depth, scoped, suppressions, reads: new Set(), ...dir }, due.map,
      ));
      return await this.withRunSlot(depth, signal, execute);
    } catch (error) {
      if (signal.aborted) return this.get(windowDays);
      this.setAllFileStatuses('failed');
      this.updateCheckingSteps(fileCount, windowDays, 'failed');
      this.checking = { ...this.checking, active: false, error: error instanceof Error ? error.message : String(error) };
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

  private resolveAnalyzeLaunch(depth: ReviewDepth) {
    const { conn, blobs, snapshots } = this.options;
    if (!blobs || !snapshots) throw new Error('Architecture AI review is not configured on this engine.');
    const snap = snapshots();
    const route = architectureRoute(snap, depth);
    if (!route) throw new Error('No signed-in AI model is available to review architecture changes.');
    const launch = runnerLaunch(route.runner, snap.quota?.subscriptions ?? null, secretEnvFor(snap.secrets, route.runner));
    if (typeof launch === 'string') throw new Error(launch);
    return { route, launch, conn, blobs };
  }

  private async runWithAcp(request: AnalyzePromptRequest): Promise<AnalyzePromptResult> {
    const { route, launch, conn, blobs } = this.resolveAnalyzeLaunch(request.depth);
    const sessionId = randomUUID();
    const at = this.now();
    conn.transaction(() => {
      conn.prepare(ENSURE_BACKGROUND_OWNER).run(BACKGROUND_OWNER, at, at, at);
      conn.prepare(ADD_REVIEW_SESSION).run(sessionId, route.runner, route.model, route.effort ?? null, BACKGROUND_OWNER, at, at);
      conn.changed('sessions', sessionId);
    });
    this.passSessionId = sessionId;
    this.publish();
    const abort = new AbortController();
    const onCallerAbort = (): void => abort.abort(request.signal.reason);
    request.signal.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => abort.abort(new Error('Architecture review timed out')), PASS_TIMEOUT_MS[request.pass]);
    timer.unref();
    let idleTimer: NodeJS.Timeout | undefined;
    const onActivity = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abort.abort(new Error('Architecture review stalled with no activity')), IDLE_TIMEOUT_MS);
      idleTimer.unref();
    };
    onActivity();
    let lastCallId: number | null = null;
    const offItems = conn.onChange?.(({ table }) => {
      if (table !== 'items' || !request.onProgress) return;
      const callRow = conn.prepare(LAST_TOOL_CALL_ITEM).get(sessionId) as { id: number } | undefined;
      if (!callRow || callRow.id === lastCallId) return;
      lastCallId = callRow.id;
      const file = extractToolCallTarget(payloadOf(new ItemPayloads(conn, blobs).read(callRow.id)), request.cwd);
      request.onProgress(file ? { file } : {});
    }) ?? (() => undefined);
    try {
      const acp = await AcpSession.start({
        conn, blobs, spawn: this.options.spawn ?? spawnRunner, cwd: request.cwd, route, now: this.now, resume: null, deferThreadSave: true,
        env: launch.launch.env, budget: request.budget, dialect: dialectFor(launch.providerKey), agentName: 'Architecture', ...(request.isolated ? {} : { permissions: 'read-only' as const }), onActivity,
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
          if (end.state === 'failed') throw new Error(end.stopReason ?? 'Architecture review failed');
          const row = conn.prepare(LAST_ASSISTANT_ITEM).get(sessionId) as { id: number } | undefined;
          return messageOf(row ? payloads.read(row.id) : null).text;
        };
        let text = await ask(request.prompt);
        // The session still holds everything it read, so resending costs far less than another pass.
        if (request.validate && !request.validate(text)) text = await ask(JSON_REPAIR_PROMPT);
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
      this.passSessionId = null;
      this.publish();
    }
  }
}

type ArchitectureHandlers = Pick<RpcHandlerMap, 'architecture.get' | 'architecture.act'>;

/** Registers `architecture.get` and `architecture.act` on `EngineSession`. */
export function architectureHandlers(service: Pick<ArchitectureService, 'get' | 'scan' | 'analyze' | 'cancel' | 'keepAsIs' | 'setEnabled' | 'setAutoRefresh'>): ArchitectureHandlers {
  return {
    'architecture.get': ({ windowDays, area }) => service.get(windowDays, area),
    'architecture.act': (input) => {
      if (input.op === 'setEnabled') return service.setEnabled(input.enabled, input.windowDays);
      if (input.op === 'setAutoRefresh') return service.setAutoRefresh(input.enabled, input.windowDays);
      if (input.op === 'scan') return service.scan(input.windowDays);
      if (input.op === 'analyze') return service.analyze(input.windowDays, input.depth);
      if (input.op === 'cancel') return service.cancel(input.windowDays);
      return service.keepAsIs(input);
    },
  };
}
