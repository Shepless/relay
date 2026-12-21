// ArchitectureService: manages cached zero-token architecture snapshots, sparkline history, "Keep as-is"
// suppressions, debounced post-merge auto-scans, incremental AI plain-English review under an `agent` lease,
// live per-file checking progress, and compact cache-stable prompt excerpts for workers and Lead.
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
  ARCH_PROMPT_MAX_CHARS,
  buildPartFlowSteps,
  buildReviewPrompt,
  formatArchitecturePromptExcerpt,
  parseReviewResponse,
  type ArchitecturePartReview,
  type ArchitectureReviewData,
} from './review';
import { scanProjectArchitecture, SCANNER_VERSION, type ArchitectureScanSnapshot } from './scanner';

type ArchitectureView = RpcOutput<'architecture.get'>;
type CheckingProgress = ArchitectureView['checking'];
type CheckingFile = CheckingProgress['files'][number];

const DEFAULT_WINDOW_DAYS: ArchitectureWindowDays = 30;
const DEFAULT_DEBOUNCE_MS = 250;
const HISTORY_LIMIT = 12;
const MAX_CHECKING_FILES = 24;
const ANALYZE_TIMEOUT_MS = 180_000;
const COMMIT_SHA = /^[0-9a-f]{7,64}$/i;

const LATEST_ANY = 'FROM architecture_snapshots ORDER BY scanned_at DESC, id DESC LIMIT 1';
const LATEST_BY_WINDOW = 'FROM architecture_snapshots WHERE window_days = ? ORDER BY scanned_at DESC, id DESC LIMIT 1';
const SNAPSHOT_COLUMNS = 'id, window_days AS windowDays, snapshot_json AS snapshotJson';
const LATEST_SNAPSHOT_BY_WINDOW = `SELECT ${SNAPSHOT_COLUMNS} ${LATEST_BY_WINDOW}`;
const LATEST_SNAPSHOT_ANY = `SELECT ${SNAPSHOT_COLUMNS} ${LATEST_ANY}`;

const HISTORY_QUERY = `SELECT scanned_at AS scannedAt, commit_sha AS commitSha, health_pct AS healthPct,
  watch_pct AS watchPct, trouble_pct AS troublePct, trouble_count AS troubleCount,
  watch_count AS watchCount, file_count AS fileCount
  FROM architecture_snapshots WHERE window_days = ? ORDER BY scanned_at DESC, id DESC LIMIT ${HISTORY_LIMIT}`;

const INSERT_SNAPSHOT = `INSERT INTO architecture_snapshots
  (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// A merge may have published a newer scan during the lease. Preserve its metrics and stamp
// the reviewed commit on the original row, the current window and the shared prompt source.
const UPDATE_REVIEW = `UPDATE architecture_snapshots SET snapshot_json = json_set(snapshot_json, '$.review', json(?))
  WHERE id IN (?, (SELECT id ${LATEST_BY_WINDOW}), (SELECT id ${LATEST_ANY}))
  RETURNING id`;

const LATEST_VERSION_BY_WINDOW = `SELECT coalesce(json_extract(snapshot_json, '$.scannerVersion'), 0) AS version ${LATEST_BY_WINDOW}`;
// Runs at most once per window (only while its latest row predates SCANNER_VERSION), so the full window scan is a one-off migration cost.
const DELETE_LEGACY_SNAPSHOTS = `DELETE FROM architecture_snapshots
  WHERE window_days = ? AND coalesce(json_extract(snapshot_json, '$.scannerVersion'), 0) < ?
  RETURNING id`;

const SUPPRESSIONS_QUERY = 'SELECT finding_key AS key, kept_as_is AS keptAsIs, note FROM architecture_suppressions';
const ARCH_ENABLED_QUERY = 'SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1';
const SET_ARCH_ENABLED = 'UPDATE project_settings SET architecture_enabled = ? WHERE id = 1';
const UPSERT_SUPPRESSION = `INSERT INTO architecture_suppressions (finding_key, kept_as_is, note, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(finding_key) DO UPDATE SET kept_as_is = excluded.kept_as_is, note = excluded.note, updated_at = excluded.updated_at`;

const ENSURE_BACKGROUND_OWNER = `INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at)
  VALUES (?, 'Background', 'internal', 'closed', ?, ?, ?) ON CONFLICT (id) DO NOTHING`;
const ADD_REVIEW_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, parent_session_id, title, state, created_at, updated_at)
  VALUES (?, 'Architecture', ?, ?, ?, ?, 'Architecture review', 'open', ?, ?)`;
const CLOSE_REVIEW_SESSION = "UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1) WHERE id = ?2";
const LAST_ASSISTANT_ITEM = `SELECT id FROM items
  WHERE session_id = ? AND kind IN ('assistant_message', 'agent_message_chunk') ORDER BY ordinal DESC LIMIT 1`;

interface SnapshotRow {
  readonly id: string;
  readonly windowDays: number;
  readonly snapshotJson: string;
}

interface StoredSnapshot extends Omit<ArchitectureScanSnapshot, 'scannerVersion'> {
  readonly scannerVersion?: number;
  readonly review?: ArchitectureReviewData | null;
}

interface SuppressionEntry {
  readonly keptAsIs: boolean;
  readonly note: string | null;
}

interface AnalyzeSnapshots {
  readonly config: { readonly settings: { readonly leadDefault?: StepSlotConfig | null | undefined } } | null;
  readonly workflows: {
    readonly workflows: readonly Workflow[];
    readonly catalog: Parameters<typeof defaultLeadRoute>[0]['workflows'] extends infer W
      ? W extends { readonly catalog: infer C } ? C : never
      : never;
  } | null;
  readonly quota: { readonly subscriptions: readonly Subscription[] } | null;
  readonly secrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface AnalyzePromptRequest {
  readonly prompt: string;
  readonly files: readonly string[];
  readonly signal: AbortSignal;
}

interface AnalyzePromptResult {
  readonly text: string;
  readonly model: string | null;
}

type ArchitectureAnalyzeRunner = (request: AnalyzePromptRequest) => Promise<AnalyzePromptResult>;

interface ArchitectureServiceOptions {
  readonly conn: SqlConnection;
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
  active: false,
  total: 0,
  done: 0,
  files: [],
  startedAt: null,
  error: null,
});

function parseStoredSnapshot(raw: string): StoredSnapshot | null {
  try {
    return JSON.parse(raw) as StoredSnapshot;
  } catch {
    return null;
  }
}

function normalizeWindowDays(value: number | undefined): ArchitectureWindowDays {
  if (value === 7 || value === 30 || value === 90) return value;
  return DEFAULT_WINDOW_DAYS;
}

function readSuppressions(conn: Pick<SqlConnection, 'prepare'>): Map<string, SuppressionEntry> {
  const rows = conn.prepare(SUPPRESSIONS_QUERY).all() as { key: string; keptAsIs: number; note: string | null }[];
  return new Map(rows.map((row) => [row.key, { keptAsIs: row.keptAsIs === 1, note: row.note }]));
}

function latestSnapshotRow(conn: Pick<SqlConnection, 'prepare'>, windowDays: ArchitectureWindowDays): SnapshotRow | undefined {
  return conn.prepare(LATEST_SNAPSHOT_BY_WINDOW).get(windowDays) as SnapshotRow | undefined;
}

function readLatestReview(conn: Pick<SqlConnection, 'prepare'>): ArchitectureReviewData | null {
  const row = conn.prepare(LATEST_SNAPSHOT_ANY).get() as SnapshotRow | undefined;
  return row ? (parseStoredSnapshot(row.snapshotJson)?.review ?? null) : null;
}

function readHistory(conn: Pick<SqlConnection, 'prepare'>, windowDays: number): ArchitectureView['history'] {
  const rows = conn.prepare(HISTORY_QUERY).all(windowDays) as unknown as ArchitectureView['history'];
  return [...rows].reverse();
}

function isArchitectureEnabled(conn: Pick<SqlConnection, 'prepare'>): boolean {
  const row = conn.prepare(ARCH_ENABLED_QUERY).get() as { enabled: number } | undefined;
  return row?.enabled === 1;
}

function emptyView(windowDays: ArchitectureWindowDays, checking: CheckingProgress, enabled: boolean): ArchitectureView {
  return {
    enabled,
    hasSnapshot: false,
    commitSha: null,
    reviewCommitId: null,
    historyUnavailable: false,
    truncated: false,
    windowDays,
    scannedAt: null,
    fileCount: 0,
    healthPct: 100,
    watchPct: 0,
    troublePct: 0,
    troubleCount: 0,
    watchCount: 0,
    cycleCount: 0,
    cycles: [],
    outdatedDocCount: 0,
    outdatedDocs: [],
    changedFiles: 0,
    changedFilesSinceReview: 0,
    changedPathsSinceReview: [],
    systemSummary: null,
    review: null,
    parts: [],
    links: [],
    files: [],
    coChangeGroups: [],
    tiles: [],
    findings: [],
    history: [],
    checking,
  };
}

function candidatePathsForInitialReview(
  stored: StoredSnapshot,
  suppressions: ReadonlyMap<string, SuppressionEntry>,
): string[] {
  const paths = new Set<string>();
  for (const finding of stored.findings) {
    if (suppressions.get(finding.key)?.keptAsIs) continue;
    paths.add(finding.path);
    for (const linked of finding.linkedFiles) paths.add(linked);
  }
  return [...paths].sort();
}

async function computeChangedSinceReview(
  repoDir: string,
  stored: StoredSnapshot,
  reviewCommitId: string | null,
  suppressions: ReadonlyMap<string, SuppressionEntry>,
  signal?: AbortSignal,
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
    // Parts without a finding still need review when the baseline is unreachable.
    return [...new Set([...candidatePathsForInitialReview(stored, suppressions), ...stored.files.map((file) => file.path)])].sort();
  }
}

function intersectPaths(partPath: string, changedPaths: readonly string[]): boolean {
  if (partPath === '.') return changedPaths.length > 0;
  const prefix = partPath.endsWith('/') ? partPath : `${partPath}/`;
  return changedPaths.some((file) => file === partPath || file.startsWith(prefix));
}

function pickReviewTargets(
  stored: StoredSnapshot,
  review: ArchitectureReviewData | null,
  changedPaths: readonly string[],
  suppressions: ReadonlyMap<string, SuppressionEntry>,
): {
  targetParts: StoredSnapshot['parts'][number][];
  targetFindings: StoredSnapshot['findings'][number][];
  needSystemSummary: boolean;
} {
  const changedSet = new Set(changedPaths);
  const needSystemSummary = !review?.systemSummary;
  const targetParts = stored.parts.filter((part) => {
    if (!review?.parts[part.id]) return true;
    return intersectPaths(part.path, changedPaths);
  });
  const targetFindings = stored.findings.filter((finding) => {
    if (suppressions.get(finding.key)?.keptAsIs) return false;
    if (!review?.findings[finding.key]) return true;
    return changedSet.has(finding.path) || finding.linkedFiles.some((file) => changedSet.has(file));
  });
  return { targetParts, targetFindings, needSystemSummary };
}

function collectCheckingFiles(
  targetParts: readonly StoredSnapshot['parts'][number][],
  targetFindings: readonly StoredSnapshot['findings'][number][],
  changedPaths: readonly string[],
): CheckingFile[] {
  const seen = new Set<string>();
  const add = (path: string): void => {
    if (path && !seen.has(path) && seen.size < MAX_CHECKING_FILES) seen.add(path);
  };
  for (const finding of targetFindings) add(finding.path);
  for (const path of changedPaths) add(path);
  for (const part of targetParts) {
    for (const file of part.topFiles.slice(0, 2)) add(file.path);
  }
  return [...seen].map((path) => ({ path, name: basename(path), status: 'pending' }));
}

function mergeRecord<T>(
  prior: Readonly<Record<string, T>> | undefined,
  next: Readonly<Record<string, T>>,
  validKeys: ReadonlySet<string>,
): Record<string, T> {
  const merged: Record<string, T> = {};
  for (const [key, value] of Object.entries(prior ?? {})) if (validKeys.has(key)) merged[key] = value;
  return { ...merged, ...next };
}

function mergeReviewData(
  prior: ArchitectureReviewData | null,
  parsed: { systemSummary: string; parts: Record<string, ArchitecturePartReview>; findings: Record<string, string> },
  nextCommitSha: string | null,
  reviewedAt: number,
  model: string | null,
  validPartIds: ReadonlySet<string>,
  validFindingKeys: ReadonlySet<string>,
): ArchitectureReviewData {
  return {
    reviewCommitId: nextCommitSha ?? prior?.reviewCommitId ?? null,
    reviewedAt,
    model: model ?? prior?.model ?? null,
    systemSummary: parsed.systemSummary || prior?.systemSummary || '',
    parts: mergeRecord(prior?.parts, parsed.parts, validPartIds),
    findings: mergeRecord(prior?.findings, parsed.findings, validFindingKeys),
  };
}

function buildView(
  stored: StoredSnapshot,
  windowDays: ArchitectureWindowDays,
  suppressions: ReadonlyMap<string, SuppressionEntry>,
  changedPathsSinceReview: readonly string[],
  history: ArchitectureView['history'],
  checking: CheckingProgress,
  enabled: boolean,
): ArchitectureView {
  const review = stored.review ?? null;
  const parts = stored.parts.map((part) => {
    const ai = review?.parts[part.id];
    const flowSteps = buildPartFlowSteps(part, stored.files, ai?.flowSteps);
    return {
      ...part,
      summary: ai?.summary || part.summary,
      ...(ai?.overview ? { overview: ai.overview } : {}),
      flowSteps,
    };
  });
  const findings = stored.findings.map((finding) => {
    const sup = suppressions.get(finding.key);
    const aiWhy = review?.findings[finding.key];
    return {
      ...finding,
      why: aiWhy || finding.why,
      keptAsIs: sup?.keptAsIs ?? false,
      note: sup?.note ?? null,
    };
  });
  const systemSummary = review?.systemSummary || null;
  return {
    enabled,
    hasSnapshot: true,
    commitSha: stored.commitSha,
    reviewCommitId: review?.reviewCommitId ?? null,
    historyUnavailable: stored.historyUnavailable,
    truncated: stored.truncated,
    windowDays,
    scannedAt: stored.scannedAt,
    fileCount: stored.fileCount,
    healthPct: stored.healthPct,
    watchPct: stored.watchPct,
    troublePct: stored.troublePct,
    troubleCount: stored.troubleCount,
    watchCount: stored.watchCount,
    cycleCount: stored.cycleCount,
    cycles: stored.cycles,
    outdatedDocCount: stored.outdatedDocCount,
    outdatedDocs: stored.outdatedDocs,
    changedFiles: stored.changedFiles,
    changedFilesSinceReview: changedPathsSinceReview.length,
    changedPathsSinceReview: [...changedPathsSinceReview],
    systemSummary,
    review: review
      ? { reviewCommitId: review.reviewCommitId, reviewedAt: review.reviewedAt, model: review.model, systemSummary: review.systemSummary }
      : null,
    parts,
    links: stored.links,
    files: stored.files,
    coChangeGroups: stored.coChangeGroups,
    tiles: stored.tiles,
    findings,
    history,
    checking,
  };
}

function latestScannerVersion(conn: Pick<SqlConnection, 'prepare'>, windowDays: number): number | null {
  const row = conn.prepare(LATEST_VERSION_BY_WINDOW).get(windowDays) as { version: number } | undefined;
  return row ? row.version : null;
}

/**
 * Inserts the scan and, when the window's previous latest row predates the current scanner, deletes that
 * window's legacy rows in the same transaction. The paid AI review is copied from the latest row before the
 * delete, so it is never held only in memory and survives a failed or aborted rescan untouched.
 */
function saveSnapshotRow(conn: SqlConnection, scan: ArchitectureScanSnapshot): void {
  const id = randomUUID();
  conn.transaction(() => {
    const previousVersion = latestScannerVersion(conn, scan.windowDays);
    const payload = { ...scan, scannerVersion: SCANNER_VERSION, review: readLatestReview(conn) };
    conn.prepare(INSERT_SNAPSHOT).run(
      id,
      payload.commitSha,
      payload.windowDays,
      payload.fileCount,
      payload.healthPct,
      payload.watchPct,
      payload.troublePct,
      payload.troubleCount,
      payload.watchCount,
      payload.cycleCount,
      payload.outdatedDocCount,
      JSON.stringify(payload),
      payload.scannedAt,
    );
    conn.changed('architecture_snapshots', id);
    if (previousVersion === null || previousVersion >= SCANNER_VERSION) return;
    const deleted = conn.prepare(DELETE_LEGACY_SNAPSHOTS).all(scan.windowDays, SCANNER_VERSION) as { id: string }[];
    for (const row of deleted) conn.changed('architecture_snapshots', row.id);
  });
}

function updateSnapshotReview(conn: SqlConnection, id: string, windowDays: ArchitectureWindowDays, review: ArchitectureReviewData): void {
  conn.transaction(() => {
    const rows = conn.prepare(UPDATE_REVIEW).all(JSON.stringify(review), id, windowDays) as { id: string }[];
    for (const row of rows) conn.changed('architecture_snapshots', row.id);
  });
}

function extractPartSummaries(review: ArchitectureReviewData | null): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [id, part] of Object.entries(review?.parts ?? {})) if (part.summary) result[id] = part.summary;
  return result;
}

/**
 * Reads the latest `architecture_snapshots` row and formats a compact, cache-stable plain-English excerpt
 * for worker and Lead prompts. Returns `''` when disabled or when no snapshot has been recorded yet.
 */
export function architecturePromptExcerpt(conn: Pick<SqlConnection, 'prepare'>, maxChars = ARCH_PROMPT_MAX_CHARS): string {
  if (!isArchitectureEnabled(conn)) return '';
  const row = conn.prepare(LATEST_SNAPSHOT_ANY).get() as SnapshotRow | undefined;
  const stored = row ? parseStoredSnapshot(row.snapshotJson) : null;
  if (!stored) return '';
  const suppressedKeys = new Set([...readSuppressions(conn)].filter(([, entry]) => entry.keptAsIs).map(([key]) => key));
  const review = stored.review ?? null;
  return formatArchitecturePromptExcerpt(
    stored,
    review?.systemSummary || null,
    suppressedKeys,
    extractPartSummaries(review),
    review?.findings ?? {},
    maxChars,
  );
}

/** Manages codebase architecture snapshots, post-merge auto-scans, suppressions, and incremental AI plain-English review. */
export class ArchitectureService {
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly abort = new AbortController();
  private readonly scanTimers = new Map<ArchitectureWindowDays, NodeJS.Timeout>();
  private readonly scans = new Map<ArchitectureWindowDays, Promise<void>>();
  private readonly rescanPending = new Set<ArchitectureWindowDays>();
  private readonly analyses = new Map<ArchitectureWindowDays, Promise<ArchitectureView>>();
  // Windows already version-checked this instance: only older engines write legacy rows, and a failed
  // heal scan is not retried on every get() (the legacy row, review included, keeps serving instead).
  private readonly versionChecked = new Set<ArchitectureWindowDays>();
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
    if (!row) return emptyView(windowDays, this.snapshotChecking(), enabled);
    const stored = parseStoredSnapshot(row.snapshotJson);
    if (!stored) return emptyView(windowDays, this.snapshotChecking(), enabled);
    const suppressions = readSuppressions(this.options.conn);
    const changedPaths = await computeChangedSinceReview(
      this.options.repoDir,
      stored,
      stored.review?.reviewCommitId ?? null,
      suppressions,
      this.abort.signal,
    );
    const history = readHistory(this.options.conn, row.windowDays);
    return buildView(stored, windowDays, suppressions, changedPaths, history, this.snapshotChecking(), enabled);
  }

  async setEnabled(enabled: boolean, requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const wasEnabled = isArchitectureEnabled(this.options.conn);
    this.options.conn.transaction(() => {
      this.options.conn.prepare(SET_ARCH_ENABLED).run(enabled ? 1 : 0);
      this.options.conn.changed('project_settings', 1);
    });
    if (!enabled) {
      for (const timer of this.scanTimers.values()) clearTimeout(timer);
      this.scanTimers.clear();
      this.rescanPending.clear();
      return this.get(windowDays);
    }
    if (!wasEnabled) await this.runScan(windowDays);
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
      // A scan already running may have read HEAD before this merge.
      if (this.scans.has(windowDays)) {
        this.rescanPending.add(windowDays);
        return;
      }
      void this.runScan(windowDays).catch((error: unknown) => {
        if (!this.closed) console.error('relay-engine: architecture auto-scan failed', error);
      });
    }, this.debounceMs);
    this.scanTimers.set(windowDays, timer.unref());
  }

  async keepAsIs(input: {
    readonly findingKey: string;
    readonly keptAsIs: boolean;
    readonly note?: string | null | undefined;
    readonly windowDays?: ArchitectureWindowDays | undefined;
  }): Promise<ArchitectureView> {
    const at = this.now();
    this.options.conn.transaction(() => {
      this.options.conn.prepare(UPSERT_SUPPRESSION).run(
        input.findingKey,
        input.keptAsIs ? 1 : 0,
        input.note ?? null,
        at,
        at,
      );
      this.options.conn.changed('architecture_suppressions', input.findingKey);
    });
    return this.get(input.windowDays);
  }

  async analyze(requestedWindow?: ArchitectureWindowDays): Promise<ArchitectureView> {
    const windowDays = normalizeWindowDays(requestedWindow);
    const active = this.analyses.get(windowDays);
    if (active) return active;
    // The review and checking progress are shared. Serialize different windows and
    // re-evaluate their targets after the preceding pass, even if it failed.
    const work = Promise.allSettled(this.analyses.values()).then(() => {
      this.abort.signal.throwIfAborted();
      return this.performAnalyze(windowDays);
    }).finally(() => this.analyses.delete(windowDays));
    this.analyses.set(windowDays, work);
    return work;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.scanTimers.values()) clearTimeout(timer);
    this.scanTimers.clear();
    this.abort.abort();
    await Promise.allSettled([...this.scans.values(), ...this.analyses.values()]);
  }

  private snapshotChecking(): CheckingProgress {
    return { ...this.checking, files: this.checking.files.map((file) => ({ ...file })) };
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

  /** Rescans once per window when its latest row predates the current scanner; the save then purges the legacy rows. */
  private async healLegacySnapshot(windowDays: ArchitectureWindowDays): Promise<void> {
    if (this.versionChecked.has(windowDays) || this.closed || !this.options.conn.db.isOpen) return;
    this.versionChecked.add(windowDays);
    const version = latestScannerVersion(this.options.conn, windowDays);
    if (version !== null && version < SCANNER_VERSION) await this.runScan(windowDays);
  }

  private async executeScan(windowDays: ArchitectureWindowDays): Promise<void> {
    const scan = await scanProjectArchitecture({
      repoDir: this.options.repoDir,
      ...(this.options.recordsDir ? { recordsDir: this.options.recordsDir } : {}),
      conn: this.options.conn,
      windowDays,
      nowMs: this.now(),
      signal: this.abort.signal,
      ...(this.options.maxFiles === undefined ? {} : { maxFiles: this.options.maxFiles }),
      ...(this.options.maxCommits === undefined ? {} : { maxCommits: this.options.maxCommits }),
    });
    if (!this.closed && this.options.conn.db.isOpen) saveSnapshotRow(this.options.conn, scan);
  }

  private async ensureSnapshotRow(windowDays: ArchitectureWindowDays): Promise<{ rowId: string; stored: StoredSnapshot } | null> {
    await this.healLegacySnapshot(windowDays);
    let targetRow = latestSnapshotRow(this.options.conn, windowDays);
    if (!targetRow) {
      await this.runScan(windowDays);
      targetRow = latestSnapshotRow(this.options.conn, windowDays);
    }
    const stored = targetRow ? parseStoredSnapshot(targetRow.snapshotJson) : null;
    return targetRow && stored ? { rowId: targetRow.id, stored } : null;
  }

  private async runAnalyzePass(
    rowId: string,
    stored: StoredSnapshot,
    priorReview: ArchitectureReviewData | null,
    targets: ReturnType<typeof pickReviewTargets>,
    files: readonly CheckingFile[],
    windowDays: ArchitectureWindowDays,
  ): Promise<ArchitectureView> {
    this.setAllFileStatuses('checking');
    const prompt = buildReviewPrompt({ repoParts: stored.parts, targetFiles: stored.files, links: stored.links, ...targets });
    const response = await this.invokeAnalyze({ prompt, files: files.map((file) => file.path), signal: this.abort.signal });
    const partIds = new Set(targets.targetParts.map((part) => part.id));
    const findingKeys = new Set(targets.targetFindings.map((finding) => finding.key));
    const parsed = parseReviewResponse(response.text, partIds, findingKeys);
    if (!parsed) throw new Error('Architecture review returned invalid JSON.');
    // Carry only untouched entries. Omitted targets (including those past the prompt cap)
    // must remain missing so the next pass requests them even at the same commit.
    const unchangedParts = new Set(stored.parts.map((part) => part.id).filter((id) => !partIds.has(id)));
    const unchangedFindings = new Set(stored.findings.map((finding) => finding.key).filter((key) => !findingKeys.has(key)));
    const merged = mergeReviewData(priorReview, parsed, stored.commitSha, this.now(), response.model, unchangedParts, unchangedFindings);
    if (!this.closed && this.options.conn.db.isOpen) updateSnapshotReview(this.options.conn, rowId, windowDays, merged);
    this.setAllFileStatuses('done');
    this.checking = { ...this.checking, active: false, done: this.checking.total, error: null };
    return this.get(windowDays);
  }

  private async performAnalyze(windowDays: ArchitectureWindowDays): Promise<ArchitectureView> {
    const target = await this.ensureSnapshotRow(windowDays);
    if (!target) return emptyView(windowDays, this.snapshotChecking(), isArchitectureEnabled(this.options.conn));
    const suppressions = readSuppressions(this.options.conn);
    const priorReview = target.stored.review ?? null;
    const changedPaths = await computeChangedSinceReview(this.options.repoDir, target.stored, priorReview?.reviewCommitId ?? null, suppressions, this.abort.signal);
    const targets = pickReviewTargets(target.stored, priorReview, changedPaths, suppressions);
    if (!targets.needSystemSummary && targets.targetParts.length === 0 && targets.targetFindings.length === 0) return this.get(windowDays);

    const files = collectCheckingFiles(targets.targetParts, targets.targetFindings, changedPaths);
    this.checking = { active: true, total: files.length, done: 0, files, startedAt: this.now(), error: null };
    try {
      const execute = () => this.runAnalyzePass(target.rowId, target.stored, priorReview, targets, files, windowDays);
      return this.options.lease ? await this.options.lease(execute, this.abort.signal) : await execute();
    } catch (error) {
      this.setAllFileStatuses('failed');
      this.checking = { ...this.checking, active: false, error: error instanceof Error ? error.message : String(error) };
      throw error;
    }
  }

  private setAllFileStatuses(status: CheckingFile['status']): void {
    const files = this.checking.files.map((file) => ({ ...file, status }));
    const done = status === 'done' ? files.length : 0;
    this.checking = { ...this.checking, files, done };
  }

  private async invokeAnalyze(request: AnalyzePromptRequest): Promise<AnalyzePromptResult> {
    if (this.options.analyzeRunner) return this.options.analyzeRunner(request);
    return this.runWithAcp(request);
  }

  private resolveAnalyzeLaunch(): { route: StepSlotConfig; launch: Exclude<ReturnType<typeof runnerLaunch>, string>; conn: SqlConnection; blobs: BlobStore } {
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
        const payload = row ? new ItemPayloads(conn, blobs).read(row.id) : null;
        return { text: messageOf(payload).text, model: `${route.runner}/${route.model}` };
      } finally {
        acp.kill();
        await acp.exited;
      }
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onCallerAbort);
      conn.transaction(() => {
        conn.prepare(CLOSE_REVIEW_SESSION).run(this.now(), sessionId);
        conn.changed('sessions', sessionId);
      });
    }
  }
}

type ArchitectureHandlers = Pick<RpcHandlerMap, 'architecture.get' | 'architecture.act'>;

/** Registers `architecture.get` and `architecture.act` on `EngineSession`. */
export function architectureHandlers(service: Pick<ArchitectureService, 'get' | 'scan' | 'analyze' | 'keepAsIs' | 'setEnabled'>): ArchitectureHandlers {
  return {
    'architecture.get': ({ windowDays }) => service.get(windowDays),
    'architecture.act': (input) => {
      if (input.op === 'setEnabled') return service.setEnabled(input.enabled, input.windowDays);
      if (input.op === 'scan') return service.scan(input.windowDays);
      if (input.op === 'analyze') return service.analyze(input.windowDays);
      return service.keepAsIs(input);
    },
  };
}
