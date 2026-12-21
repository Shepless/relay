// ArchitectureService: cached zero-token snapshots, sparkline history, "Keep as-is" suppressions,
// debounced post-merge scans, incremental code-reading AI Architect passes under an `agent` lease,
// live multi-stage checking progress, cancel support, and cache-stable prompt excerpts.
import type { ArchitectureWindowDays, RpcHandlerMap, RpcOutput, StepSlotConfig, Subscription, Workflow } from '@relay-v3/contract';
import { ItemPayloads, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { AcpSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch, secretEnvFor, spawnRunner } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { runGit } from '../git/git';
import type { Leased } from '../pipeline/containment';
import { defaultLeadRoute } from '../routing/router';
import { messageOf } from '../views/chat-items';
import { BACKGROUND_OWNER } from '../views/chat-reads';
import {
  buildBlueprintPrompt, buildCheckingSteps, buildRepoInventory, extractToolCallLabel,
  fuseFindings, mergeBlueprintData, parseBlueprintResponse, resolveBlueprintView, type RepoInventory,
} from './blueprint';
import { ARCH_PROMPT_MAX_CHARS, buildPartFlowSteps, formatArchitecturePromptExcerpt, type ArchitectureReviewData } from './review';
import { scanProjectArchitecture, SCANNER_VERSION } from './scanner';
import {
  ADD_REVIEW_SESSION, CLOSE_REVIEW_SESSION, ENSURE_BACKGROUND_OWNER, LAST_ASSISTANT_ITEM, LAST_TOOL_CALL_ITEM,
  isArchitectureEnabled, latestAnySnapshotRow, latestScannerVersion, latestSnapshotRow, parseStoredSnapshot,
  readHistory, readSuppressions, saveSnapshotRow, setArchitectureEnabled, updateSnapshotReview, upsertSuppression,
  type StoredSnapshot, type SuppressionEntry,
} from './store';

type ArchitectureView = RpcOutput<'architecture.get'>;
type CheckingProgress = ArchitectureView['checking'];
type CheckingFile = CheckingProgress['files'][number];

const DEFAULT_WINDOW_DAYS: ArchitectureWindowDays = 30;
const DEFAULT_DEBOUNCE_MS = 250;
const MAX_CHECKING_FILES = 24;
const ANALYZE_TIMEOUT_MS = 180_000;
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;
const CANCEL_REASON = 'Blueprint update cancelled.';

interface AnalyzeSnapshots {
  readonly config: { readonly settings: { readonly leadDefault?: StepSlotConfig | null | undefined } } | null;
  readonly workflows: {
    readonly workflows: readonly Workflow[];
    readonly catalog: Parameters<typeof defaultLeadRoute>[0]['workflows'] extends infer W
      ? W extends { readonly catalog: infer C } ? C : never : never;
  } | null;
  readonly quota: { readonly subscriptions: readonly Subscription[] } | null;
  readonly secrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
interface AnalyzeProgressUpdate { readonly label?: string; readonly progressPct?: number; readonly stage?: 'reading' | 'writing' }
interface AnalyzePromptRequest {
  readonly prompt: string;
  readonly files: readonly string[];
  readonly signal: AbortSignal;
  readonly onProgress?: (update: AnalyzeProgressUpdate) => void;
}
interface AnalyzePromptResult { readonly text: string; readonly model: string | null }
type ArchitectureAnalyzeRunner = (request: AnalyzePromptRequest) => Promise<AnalyzePromptResult>;

type ChangeBusConn = SqlConnection & {
  onChange?(listener: (change: { readonly table: string; readonly entityId: string | number }) => void): () => void;
};

interface ArchitectureServiceOptions {
  readonly conn: ChangeBusConn;
  readonly repoDir: string;
  readonly recordsDir?: string;
  readonly blobs?: BlobStore;
  readonly snapshots?: () => AnalyzeSnapshots;
  readonly lease?: Leased;
  readonly spawn?: AcpSessionOptions['spawn'];
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
  readonly analyzeRunner?: ArchitectureAnalyzeRunner;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly maxFiles?: number;
  readonly maxCommits?: number;
}

const idleChecking = (): CheckingProgress => ({
  active: false, total: 0, done: 0, files: [], startedAt: null, error: null, steps: [], progressPct: 0,
});
const normalizeWindowDays = (value: number | undefined): ArchitectureWindowDays =>
  value === 7 || value === 30 || value === 90 ? value : DEFAULT_WINDOW_DAYS;
const isCancelError = (error: unknown): boolean => error instanceof Error && error.message === CANCEL_REASON;

function emptyView(windowDays: ArchitectureWindowDays, checking: CheckingProgress, enabled: boolean): ArchitectureView {
  return {
    enabled, hasSnapshot: false, commitSha: null, reviewCommitId: null, historyUnavailable: false, truncated: false,
    windowDays, scannedAt: null, fileCount: 0, healthPct: 100, watchPct: 0, troublePct: 0, troubleCount: 0, watchCount: 0,
    cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], changedFiles: 0, changedFilesSinceReview: 0,
    changedPathsSinceReview: [], systemSummary: null, review: null, parts: [], links: [], tiers: [], roles: [], flows: [],
    patterns: [], patternSummary: { consistentCount: 0, totalCount: 0, driftingCount: 0 },
    files: [], coChangeGroups: [], tiles: [], findings: [], history: [], checking,
  };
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
    const output = await runGit(repoDir, ['diff', '--name-only', `${reviewCommitId}..HEAD`], signal);
    return [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))].sort();
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('relay-engine: architecture diff failed, reviewing all candidates', error);
    return [...new Set([...candidatePathsForInitialReview(stored, suppressions), ...stored.files.map((file) => file.path)])].sort();
  }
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
  return { targetParts, targetFindings, needSystemSummary: !review?.systemSummary };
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

function buildView(
  stored: StoredSnapshot, windowDays: ArchitectureWindowDays, suppressions: ReadonlyMap<string, SuppressionEntry>,
  changedPathsSinceReview: readonly string[], history: ArchitectureView['history'], checking: CheckingProgress, enabled: boolean,
): ArchitectureView {
  const review = stored.review ?? null;
  const parts = stored.parts.map((part) => {
    const ai = review?.parts[part.id];
    return {
      ...part, summary: ai?.summary || part.summary, ...(ai?.overview ? { overview: ai.overview } : {}),
      flowSteps: buildPartFlowSteps(part, stored.files, ai?.flowSteps),
    };
  });
  const findings = fuseFindings(stored.findings, review?.semanticFindings ?? [], stored.files, suppressions, review?.findings ?? {});
  const blueprint = resolveBlueprintView(stored, review, findings);
  return {
    enabled, hasSnapshot: true, commitSha: stored.commitSha, reviewCommitId: review?.reviewCommitId ?? null,
    historyUnavailable: stored.historyUnavailable, truncated: stored.truncated, windowDays, scannedAt: stored.scannedAt,
    fileCount: stored.fileCount, healthPct: stored.healthPct, watchPct: stored.watchPct, troublePct: stored.troublePct,
    troubleCount: stored.troubleCount, watchCount: stored.watchCount, cycleCount: stored.cycleCount, cycles: stored.cycles,
    outdatedDocCount: stored.outdatedDocCount, outdatedDocs: stored.outdatedDocs, changedFiles: stored.changedFiles,
    changedFilesSinceReview: changedPathsSinceReview.length, changedPathsSinceReview: [...changedPathsSinceReview],
    systemSummary: review?.systemSummary || null,
    review: review ? { reviewCommitId: review.reviewCommitId, reviewedAt: review.reviewedAt, model: review.model, systemSummary: review.systemSummary } : null,
    parts, links: stored.links, ...blueprint, files: stored.files, coChangeGroups: stored.coChangeGroups,
    tiles: stored.tiles, findings, history, checking,
  };
}

function extractPartSummaries(review: ArchitectureReviewData | null): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [id, part] of Object.entries(review?.parts ?? {})) if (part.summary) result[id] = part.summary;
  return result;
}

const blueprintExcerptOf = (review: ArchitectureReviewData | null) =>
  review ? { roles: review.roles ?? [], patterns: review.patterns ?? [] } : undefined;

/** Reads the latest snapshot and formats a compact, cache-stable excerpt for worker and Lead prompts. */
export function architecturePromptExcerpt(conn: Pick<SqlConnection, 'prepare'>, maxChars = ARCH_PROMPT_MAX_CHARS): string {
  if (!isArchitectureEnabled(conn)) return '';
  const row = latestAnySnapshotRow(conn);
  const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
  if (!stored) return '';
  const suppressedKeys = new Set([...readSuppressions(conn)].filter(([, entry]) => entry.keptAsIs).map(([key]) => key));
  const review = stored.review ?? null;
  return formatArchitecturePromptExcerpt(
    stored, review?.systemSummary || null, suppressedKeys, extractPartSummaries(review), review?.findings ?? {}, maxChars, blueprintExcerptOf(review),
  );
}

/** Manages architecture snapshots, post-merge auto-scans, suppressions, and code-reading AI Architect passes. */
export class ArchitectureService {
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly abort = new AbortController();
  private readonly scanTimers = new Map<ArchitectureWindowDays, NodeJS.Timeout>();
  private readonly scans = new Map<ArchitectureWindowDays, Promise<void>>();
  private readonly rescanPending = new Set<ArchitectureWindowDays>();
  private readonly analyses = new Map<ArchitectureWindowDays, Promise<ArchitectureView>>();
  private readonly versionChecked = new Set<ArchitectureWindowDays>();
  private analyzeAbort: AbortController | null = null;
  private checking: CheckingProgress = idleChecking();
  private closed = false;

  constructor(private readonly options: ArchitectureServiceOptions) {
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  async get(requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const enabled = isArchitectureEnabled(this.options.conn);
    if (enabled) await this.healLegacySnapshot(windowDays);
    const inFlight = this.scans.get(windowDays);
    if (enabled && inFlight && !latestSnapshotRow(this.options.conn, windowDays)) await inFlight;
    const row = latestSnapshotRow(this.options.conn, windowDays);
    const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
    if (!row || !stored) return emptyView(windowDays, this.snapshotChecking(), enabled);
    const suppressions = readSuppressions(this.options.conn);
    const changedPaths = await computeChangedSinceReview(this.options.repoDir, stored, stored.review?.reviewCommitId ?? null, suppressions, this.abort.signal);
    return buildView(stored, windowDays, suppressions, changedPaths, readHistory(this.options.conn, row.windowDays), this.snapshotChecking(), enabled);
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
      void this.runScan(windowDays).catch((error: unknown) => { if (!this.closed) console.error('relay-engine: architecture auto-scan failed', error); });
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

  async analyze(requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const active = this.analyses.get(windowDays);
    if (active) return active;
    const work = Promise.allSettled(this.analyses.values()).then(() => {
      this.abort.signal.throwIfAborted();
      return this.performAnalyze(windowDays);
    }).finally(() => {
      if (this.analyses.get(windowDays) === work) this.analyses.delete(windowDays);
    });
    this.analyses.set(windowDays, work);
    return work;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.scanTimers.values()) clearTimeout(timer);
    this.scanTimers.clear();
    this.abortActiveAnalysis();
    this.abort.abort();
    await Promise.allSettled([...this.scans.values(), ...this.analyses.values()]);
  }

  private abortActiveAnalysis(): void {
    if (!this.analyzeAbort) return;
    this.analyzeAbort.abort(new Error(CANCEL_REASON));
    this.analyzeAbort = null;
    this.analyses.clear();
    this.checking = { ...this.checking, active: false, error: null, files: this.checking.files.map((f) => ({ ...f, status: 'pending' })) };
  }

  private canAutoAnalyze(): boolean {
    if (this.options.analyzeRunner) return true;
    if (!this.options.blobs || !this.options.snapshots) return false;
    return defaultLeadRoute(this.options.snapshots()) !== null;
  }

  private maybeAutoAnalyze(windowDays: ArchitectureWindowDays): void {
    if (this.closed || !this.canAutoAnalyze()) return;
    const row = latestSnapshotRow(this.options.conn, windowDays);
    const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
    if (!stored || stored.review?.reviewCommitId || (stored.review?.roles?.length ?? 0) > 0) return;
    void this.analyze(windowDays).catch((error: unknown) => {
      if (!this.closed && !isCancelError(error)) console.warn('relay-engine: initial architecture blueprint failed', error);
    });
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

  private async healLegacySnapshot(windowDays: ArchitectureWindowDays): Promise<void> {
    if (this.versionChecked.has(windowDays) || this.closed || !this.options.conn.db.isOpen) return;
    this.versionChecked.add(windowDays);
    const version = latestScannerVersion(this.options.conn, windowDays);
    if (version !== null && version < SCANNER_VERSION) await this.runScan(windowDays);
  }

  private async executeScan(windowDays: ArchitectureWindowDays): Promise<void> {
    const scan = await scanProjectArchitecture({
      repoDir: this.options.repoDir, ...(this.options.recordsDir ? { recordsDir: this.options.recordsDir } : {}),
      conn: this.options.conn, windowDays, nowMs: this.now(), signal: this.abort.signal,
      ...(this.options.maxFiles === undefined ? {} : { maxFiles: this.options.maxFiles }),
      ...(this.options.maxCommits === undefined ? {} : { maxCommits: this.options.maxCommits }),
    });
    if (!this.closed && this.options.conn.db.isOpen) saveSnapshotRow(this.options.conn, scan);
  }

  private async ensureSnapshotRow(windowDays: ArchitectureWindowDays): Promise<{ rowId: string; stored: StoredSnapshot } | null> {
    await this.healLegacySnapshot(windowDays);
    let targetRow = latestSnapshotRow(this.options.conn, windowDays);
    if (!targetRow) { await this.runScan(windowDays); targetRow = latestSnapshotRow(this.options.conn, windowDays); }
    const stored = targetRow ? parseStoredSnapshot(targetRow.snapshotJson) : null;
    return targetRow && stored ? { rowId: targetRow.id, stored } : null;
  }

  private async runAnalyzePass(params: {
    rowId: string; stored: StoredSnapshot; priorReview: ArchitectureReviewData | null;
    targets: ReturnType<typeof pickReviewTargets>; changedPaths: readonly string[];
    inventory: RepoInventory; files: readonly CheckingFile[]; windowDays: ArchitectureWindowDays; signal: AbortSignal;
  }): Promise<ArchitectureView> {
    const { rowId, stored, priorReview, targets, changedPaths, inventory, files, windowDays, signal } = params;
    const readingLabel = targets.targetParts[0] ? `Reading ${targets.targetParts[0].path}…` : 'Reading codebase…';
    this.setAllFileStatuses('checking');
    this.updateCheckingSteps(stored.fileCount, windowDays, 'reading', readingLabel, 50);
    const prompt = buildBlueprintPrompt({
      inventory, repoParts: stored.parts, targetFiles: stored.files, links: stored.links, changedPaths,
      existingRoleIds: (priorReview?.roles ?? []).map((r) => r.id),
      existingPatternIds: (priorReview?.patterns ?? []).map((p) => p.id),
      isIncremental: Boolean(priorReview?.reviewCommitId),
      targetParts: targets.targetParts, targetFindings: targets.targetFindings,
    });
    const response = await this.invokeAnalyze({
      prompt, files: files.map((file) => file.path), signal,
      onProgress: (update) => {
        if (!this.checking.active || signal.aborted) return;
        this.updateCheckingSteps(stored.fileCount, windowDays, update.stage ?? 'reading', update.label ?? readingLabel, update.progressPct ?? 58);
      },
    });
    signal.throwIfAborted();
    this.updateCheckingSteps(stored.fileCount, windowDays, 'writing', readingLabel, 88);
    const partIds = new Set(targets.targetParts.map((part) => part.id));
    const findingKeys = new Set(targets.targetFindings.map((finding) => finding.key));
    const parsed = parseBlueprintResponse(response.text, partIds, findingKeys, inventory);
    if (!parsed) throw new Error('Architecture review returned invalid JSON.');
    const unchangedParts = new Set(stored.parts.map((part) => part.id).filter((id) => !partIds.has(id)));
    const unchangedFindings = new Set(stored.findings.map((finding) => finding.key).filter((key) => !findingKeys.has(key)));
    const merged = mergeBlueprintData({
      prior: priorReview, parsed, nextCommitSha: stored.commitSha, reviewedAt: this.now(), model: response.model,
      unchangedPartIds: unchangedParts, unchangedFindingKeys: unchangedFindings, changedPaths, inventory,
    });
    if (!this.closed && this.options.conn.db.isOpen) updateSnapshotReview(this.options.conn, rowId, windowDays, merged);
    this.setAllFileStatuses('done');
    this.updateCheckingSteps(stored.fileCount, windowDays, 'done', readingLabel, 100);
    this.checking = { ...this.checking, active: false, done: this.checking.total, error: null };
    return this.get(windowDays);
  }

  private handleAnalyzeError(error: unknown, passAbort: AbortController, fileCount: number, windowDays: ArchitectureWindowDays): boolean {
    if (isCancelError(error) || (passAbort.signal.aborted && isCancelError(passAbort.signal.reason))) return true;
    this.setAllFileStatuses('failed');
    this.updateCheckingSteps(fileCount, windowDays, 'failed');
    this.checking = { ...this.checking, active: false, error: error instanceof Error ? error.message : String(error) };
    return false;
  }

  private async performAnalyze(windowDays: ArchitectureWindowDays): Promise<ArchitectureView> {
    const target = await this.ensureSnapshotRow(windowDays);
    if (!target) return emptyView(windowDays, this.snapshotChecking(), isArchitectureEnabled(this.options.conn));
    const suppressions = readSuppressions(this.options.conn);
    const priorReview = target.stored.review ?? null;
    const changedPaths = await computeChangedSinceReview(this.options.repoDir, target.stored, priorReview?.reviewCommitId ?? null, suppressions, this.abort.signal);
    const targets = pickReviewTargets(target.stored, priorReview, changedPaths, suppressions);
    if (!targets.needSystemSummary && targets.targetParts.length === 0 && targets.targetFindings.length === 0) return this.get(windowDays);
    const inventory = buildRepoInventory(this.options.repoDir, target.stored.files, target.stored.parts, this.options.recordsDir);
    const files = collectCheckingFiles(targets.targetParts, targets.targetFindings, changedPaths);
    const passAbort = new AbortController();
    const onServiceAbort = (): void => passAbort.abort(this.abort.signal.reason);
    this.abort.signal.addEventListener('abort', onServiceAbort, { once: true });
    this.analyzeAbort = passAbort;
    this.checking = { active: true, total: files.length, done: 0, files, startedAt: this.now(), error: null, ...buildCheckingSteps({ fileCount: target.stored.fileCount, windowDays, stage: 'reading', readingPct: 30 }) };
    try {
      const execute = () => this.runAnalyzePass({ rowId: target.rowId, stored: target.stored, priorReview, targets, changedPaths, inventory, files, windowDays, signal: passAbort.signal });
      return this.options.lease ? await this.options.lease(execute, passAbort.signal) : await execute();
    } catch (error) {
      if (this.handleAnalyzeError(error, passAbort, target.stored.fileCount, windowDays)) return this.get(windowDays);
      throw error;
    } finally {
      this.abort.signal.removeEventListener('abort', onServiceAbort);
      if (this.analyzeAbort === passAbort) this.analyzeAbort = null;
    }
  }

  private setAllFileStatuses(status: CheckingFile['status']): void {
    const files = this.checking.files.map((file) => ({ ...file, status }));
    this.checking = { ...this.checking, files, done: status === 'done' ? files.length : 0 };
  }

  private invokeAnalyze(request: AnalyzePromptRequest): Promise<AnalyzePromptResult> {
    return this.options.analyzeRunner ? this.options.analyzeRunner(request) : this.runWithAcp(request);
  }

  private resolveAnalyzeLaunch() {
    const { conn, blobs, snapshots } = this.options;
    if (!blobs || !snapshots) throw new Error('Architecture AI review is not configured on this engine.');
    const snap = snapshots();
    const route = defaultLeadRoute(snap);
    if (!route) throw new Error('No signed-in AI model is available to review architecture changes.');
    const launch = runnerLaunch(route.runner, snap.quota?.subscriptions ?? null, secretEnvFor(snap.secrets, route.runner));
    if (typeof launch === 'string') throw new Error(launch);
    return { route, launch, conn, blobs };
  }

  private async runWithAcp(request: AnalyzePromptRequest): Promise<AnalyzePromptResult> {
    const { route, launch, conn, blobs } = this.resolveAnalyzeLaunch();
    const sessionId = randomUUID();
    const at = this.now();
    conn.transaction(() => {
      conn.prepare(ENSURE_BACKGROUND_OWNER).run(BACKGROUND_OWNER, at, at, at);
      conn.prepare(ADD_REVIEW_SESSION).run(sessionId, route.runner, route.model, route.effort ?? null, BACKGROUND_OWNER, at, at);
      conn.changed('sessions', sessionId);
    });
    const abort = new AbortController();
    const onCallerAbort = (): void => abort.abort(request.signal.reason);
    request.signal.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => abort.abort(new Error('Architecture review timed out')), ANALYZE_TIMEOUT_MS);
    timer.unref();
    let seenCalls = 0;
    let lastCallId: number | null = null;
    const offItems = conn.onChange?.(({ table }) => {
      if (table !== 'items' || !request.onProgress) return;
      const callRow = conn.prepare(LAST_TOOL_CALL_ITEM).get(sessionId) as { id: number } | undefined;
      if (!callRow || callRow.id === lastCallId) return;
      lastCallId = callRow.id;
      seenCalls = Math.min(seenCalls + 1, 8);
      const label = extractToolCallLabel(new ItemPayloads(conn, blobs).read(callRow.id), this.options.repoDir);
      if (label) request.onProgress({ label, progressPct: 35 + seenCalls * 6, stage: 'reading' });
    }) ?? (() => undefined);
    try {
      const acp = await AcpSession.start({
        conn, blobs, spawn: this.options.spawn ?? spawnRunner, cwd: this.options.repoDir, route, now: this.now, resume: null, deferThreadSave: true,
        env: launch.launch.env, dialect: dialectFor(launch.providerKey), agentName: 'Architecture',
        command: [launch.launch.command, ...launch.launch.args], caller: { role: 'chat', sessionId, dispatchId: null },
        ...(this.options.onAuthFailed ? { onAuthFailed: this.options.onAuthFailed } : {}),
        ...(this.options.onTurnUsage ? { onTurnUsage: this.options.onTurnUsage } : {}),
      }, abort.signal);
      try {
        const end = await acp.prompt(request.prompt, 'system');
        if (end.state === 'failed') throw new Error(end.stopReason ?? 'Architecture review failed');
        const row = conn.prepare(LAST_ASSISTANT_ITEM).get(sessionId) as { id: number } | undefined;
        return { text: messageOf(row ? new ItemPayloads(conn, blobs).read(row.id) : null).text, model: `${route.runner}/${route.model}` };
      } finally { acp.kill(); await acp.exited; }
    } finally {
      offItems();
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onCallerAbort);
      conn.transaction(() => { conn.prepare(CLOSE_REVIEW_SESSION).run(this.now(), sessionId); conn.changed('sessions', sessionId); });
    }
  }
}

type ArchitectureHandlers = Pick<RpcHandlerMap, 'architecture.get' | 'architecture.act'>;

/** Registers `architecture.get` and `architecture.act` on `EngineSession`. */
export function architectureHandlers(service: Pick<ArchitectureService, 'get' | 'scan' | 'analyze' | 'cancel' | 'keepAsIs' | 'setEnabled'>): ArchitectureHandlers {
  return {
    'architecture.get': ({ windowDays }) => service.get(windowDays),
    'architecture.act': (input) => {
      if (input.op === 'setEnabled') return service.setEnabled(input.enabled, input.windowDays);
      if (input.op === 'scan') return service.scan(input.windowDays);
      if (input.op === 'analyze') return service.analyze(input.windowDays);
      if (input.op === 'cancel') return service.cancel(input.windowDays);
      return service.keepAsIs(input);
    },
  };
}
