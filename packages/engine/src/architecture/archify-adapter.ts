// Narrow backend adapter for pinned static scanning, off-thread layout compilation, AI review, and Q&A explainers.
import {
  AUDIT_REPLY_BYTES,
  type ArchifyDiagramView,
  type ArchifyExplainer,
  type ArchifyFindingCategory,
  type ArchifyFindingDecisionResult,
  type ArchifyFindingsPage,
  type ArchifyScanResult,
  type ArchifyStage2Progress,
  type ArchifyTargetRef,
  type SubsystemOwner,
} from '@relay-v3/contract';
import { OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { branchTip } from '../git/git';
import { ArchifyStage2Runner } from './archify-ai-pass';
import { fallbackArchitectureLayout, type ArchifyIrDocument, type CompiledArchitectureLayout } from './archify-compile';
import type { DuplicateBlockFinding } from './archify-duplicates';
import { buildArchifyExplainer, type ExplainRequest } from './archify-explainer';
import type { GuardrailBoundaryHit, RawArchifyFindings, RawArchifyGraph, RawArchifyScan } from './archify-findings';
import type { ExplainModelCall } from './archify-model';
import { buildArchifyWorkspace, buildLayoutIr, countModuleLayers, emptyDiagramView, type BuiltArchifyWorkspace } from './archify-pure';
import type { SnapshotFingerprint } from './archify-rules';
import { clipText } from './archify-normalize';
import { PinnedSourceReader } from './archify-source';
import { ArchifyStore } from './archify-store';
import type { RawCallIndex } from './archify-callgraph';
import type { WorkerErrorResponse, WorkerLayoutResponse, WorkerScanResponse } from './archify-worker';

const WORKER_MEMORY_LIMIT_MB = 1024;
// A repository in several languages runs each one's own analysis, and the slowest may take two minutes.
const SCAN_TIMEOUT_MS = 600_000;
const LAYOUT_TIMEOUT_MS = 30_000;

interface ScanRunnerResult {
  readonly scan: RawArchifyScan;
  readonly precompiledLayouts?: Readonly<Record<string, CompiledArchitectureLayout>>;
}

export interface ArchifyAdapterOptions {
  readonly conn: SqlConnection;
  readonly store?: ArchifyStore;
  readonly projectDir: string;
  readonly repoDir: string;
  readonly now: () => number;
  readonly workerUrl?: URL;
  readonly callModel?: ExplainModelCall;
  readonly readSecrets?: () => readonly string[];
  readonly onProgress?: (progress: ArchifyStage2Progress) => void;
  /** Injectable test seam so unit tests don't need to build/spawn the worker bundle unless testing it directly. */
  readonly scanRunner?: (input: { readonly repoDir: string; readonly commitSha: string | null; readonly owners: readonly SubsystemOwner[] }) => Promise<ScanRunnerResult>;
  readonly layoutRunner?: (ir: ArchifyIrDocument) => Promise<CompiledArchitectureLayout>;
}

interface StoredMeta {
  readonly commitSha: string | null;
  readonly scannedAt: number;
  readonly scanMs: number;
  readonly language: string | null;
  readonly filesCount: number;
  readonly omittedFiles?: number;
  readonly unreadLanguages?: NonNullable<RawArchifyScan['unreadLanguages']>;
  readonly duplicatesTotal?: number;
}

function readOwners(conn: SqlConnection): { readonly configured: boolean; readonly rows: readonly SubsystemOwner[] } {
  const { configured, rows } = new OwnersStore(conn).read();
  return { configured, rows };
}

function writeAtomicJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data), 'utf8');
  renameSync(tmp, filePath);
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function resolveBundledWorker(explicit?: URL): URL | null {
  if (explicit) return explicit;
  const here = fileURLToPath(import.meta.url);
  const sibling = join(dirname(here), 'relay-audit-scan.mjs');
  return existsSync(sibling) ? new URL(`file://${sibling}`) : null;
}

function runWorkerTask<TResp>(
  workerUrl: URL,
  workerData: unknown,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<TResp> {
  return new Promise((resolvePromise, reject) => {
    if (outerSignal?.aborted) {
      reject(new Error('Architecture worker cancelled.'));
      return;
    }
    const worker = new Worker(workerUrl, {
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_LIMIT_MB },
    });
    let settled = false;
    const timer = setTimeout(() => finish(() => reject(new Error('Architecture worker timed out.'))), timeoutMs);
    timer.unref();

    const onAbort = () => finish(() => reject(new Error('Architecture worker cancelled.')));
    outerSignal?.addEventListener('abort', onAbort, { once: true });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn();
    };

    worker.on('message', (msg: TResp | WorkerErrorResponse) => {
      const maybeErr = msg as WorkerErrorResponse;
      if (maybeErr && maybeErr.ok === false) finish(() => reject(new Error(maybeErr.error)));
      else finish(() => resolvePromise(msg as TResp));
    });
    worker.on('error', (err) => finish(() => reject(err)));
    worker.on('exit', (code) => {
      if (!settled && code !== 0) finish(() => reject(new Error(`Architecture worker exited with code ${code}`)));
    });
  });
}

/** The head that travels with a page of findings needs some of the reply's room. */
const FINDINGS_PAGE_BYTES = AUDIT_REPLY_BYTES.findings - 12 * 1024;

/** As many findings as one reply can carry, and always at least one. The cursor continues from there. */
function fitFindings<T>(items: readonly T[]): T[] {
  let room = FINDINGS_PAGE_BYTES;
  const end = items.findIndex((item, index) => {
    room -= Buffer.byteLength(JSON.stringify(item)) + 1;
    return index > 0 && room < 0;
  });
  return end < 0 ? [...items] : items.slice(0, end);
}

function collectKnownFiles(scan: RawArchifyScan | null): Set<string> {
  const known = new Set<string>(Object.keys(scan?.moduleGraph.fileModules ?? {}));
  for (const mod of scan?.moduleGraph.modules ?? []) {
    for (const f of mod.entry ?? []) known.add(f);
  }
  return known;
}

/** The area to draw when a question is about a part or dependency the overview leaves out. */
function focusForTarget(overview: ArchifyDiagramView, target: ArchifyTargetRef | null): string | null {
  const known = new Set([...overview.boxes, ...(overview.otherAreas ?? [])].map((area) => area.id));
  if (target?.kind === 'box') return known.has(target.id) && !overview.boxes.some((b) => b.id === target.id) ? target.id : null;
  if (target?.kind !== 'edge' || overview.routes.some((r) => r.id === target.id)) return null;
  const from = target.id.split('->')[0]!;
  return known.has(from) ? from : null;
}

export class ArchifyAdapter {
  private readonly dir: string;
  readonly store: ArchifyStore;
  private readonly stage2: ArchifyStage2Runner;
  private inflight: Promise<RawArchifyScan> | null = null;
  private scanController: AbortController | null = null;
  private scanSignal: AbortSignal | null = null;
  private lastError: string | null = null;
  private cachedScan: RawArchifyScan | null = null;
  private readonly compiledCache = new Map<string, CompiledArchitectureLayout>();
  private readonly explainCache = new Map<string, ArchifyExplainer>();

  constructor(private readonly options: ArchifyAdapterOptions) {
    this.dir = join(options.projectDir, 'architecture', 'archify');
    this.store = options.store ?? new ArchifyStore(options.conn);
    this.stage2 = new ArchifyStage2Runner({
      store: this.store,
      repoDir: options.repoDir,
      now: options.now,
      ...(options.callModel ? { callModel: options.callModel } : {}),
      ...(options.readSecrets ? { readSecrets: options.readSecrets } : {}),
      ...(options.onProgress ? { onUpdate: options.onProgress } : {}),
    });
  }

  loadScan(): RawArchifyScan | null {
    if (this.cachedScan) return this.cachedScan;
    const meta = readJsonIfExists<StoredMeta>(join(this.dir, 'meta.json'));
    const moduleGraph = readJsonIfExists<RawArchifyGraph>(join(this.dir, 'module-graph.json'));
    const findings = readJsonIfExists<RawArchifyFindings>(join(this.dir, 'findings.json'));
    if (!meta || !moduleGraph || !findings) return null;
    const duplicates = readJsonIfExists<DuplicateBlockFinding[]>(join(this.dir, 'duplicates.json')) ?? [];
    const boundaryViolations = readJsonIfExists<GuardrailBoundaryHit[]>(join(this.dir, 'boundary-violations.json')) ?? [];
    const callIndex = readJsonIfExists<RawCallIndex>(join(this.dir, 'call-index.json')) ?? undefined;
    this.cachedScan = {
      ...meta,
      moduleGraph,
      findings,
      duplicates,
      boundaryViolations,
      ...(callIndex ? { callIndex } : {}),
    };
    return this.cachedScan;
  }

  progress(): ArchifyStage2Progress {
    return this.stage2.progress();
  }

  isScanning(): boolean {
    // A stopped scan can take a moment to wind down, but it is no longer work under way.
    return this.inflight !== null && !this.scanSignal?.aborted;
  }

  /** Settles a review the last engine left running. */
  recover(now: number): void {
    this.stage2.recover(now);
  }

  beginRun(runId: string, startedAt: number): ArchifyStage2Progress {
    return this.stage2.beginRun(runId, startedAt);
  }

  failRun(runId: string, message: string): ArchifyStage2Progress {
    return this.stage2.failRun(runId, message);
  }

  async waitForIdle(): Promise<void> {
    if (this.inflight) await this.inflight.catch(() => {});
    await this.stage2.waitForIdle();
  }

  async close(): Promise<void> {
    this.scanController?.abort();
    await this.stage2.close();
    if (this.inflight) await this.inflight.catch(() => {});
  }

  private loadPreviousSnapshot(): SnapshotFingerprint | null {
    return readJsonIfExists<SnapshotFingerprint>(join(this.dir, 'previous-snapshot.json'));
  }

  private savePreviousSnapshotIfChanged(nextCommitSha: string | null): void {
    const prev = this.loadScan();
    if (!prev) return;
    if (prev.commitSha && nextCommitSha && prev.commitSha === nextCommitSha) return;
    const owners = readOwners(this.options.conn);
    const built = buildArchifyWorkspace({
      scan: prev, owners: owners.rows, ownersConfigured: owners.configured,
      decisions: new Map(), scopeId: null, focusId: null, now: this.options.now(), skipCompile: true,
    });
    const fp: SnapshotFingerprint = {
      commitSha: prev.commitSha,
      edgeIds: prev.moduleGraph.edges.map((e) => `${e.from}->${e.to}`),
      findingIds: built.findings.map((f) => f.id),
    };
    writeAtomicJson(join(this.dir, 'previous-snapshot.json'), fp);
  }

  private saveScan(scan: RawArchifyScan, precompiled?: Readonly<Record<string, CompiledArchitectureLayout>>): void {
    this.savePreviousSnapshotIfChanged(scan.commitSha);
    const meta: StoredMeta = {
      commitSha: scan.commitSha,
      scannedAt: scan.scannedAt,
      scanMs: scan.scanMs,
      language: scan.language,
      filesCount: scan.filesCount,
      omittedFiles: scan.omittedFiles ?? 0,
      unreadLanguages: scan.unreadLanguages ?? [],
      duplicatesTotal: scan.duplicatesTotal ?? scan.duplicates?.length ?? 0,
    };
    writeAtomicJson(join(this.dir, 'module-graph.json'), scan.moduleGraph);
    writeAtomicJson(join(this.dir, 'findings.json'), scan.findings);
    writeAtomicJson(join(this.dir, 'duplicates.json'), scan.duplicates ?? []);
    writeAtomicJson(join(this.dir, 'boundary-violations.json'), scan.boundaryViolations ?? []);
    if (scan.callIndex) writeAtomicJson(join(this.dir, 'call-index.json'), scan.callIndex);
    writeAtomicJson(join(this.dir, 'meta.json'), meta);

    this.cachedScan = scan;
    this.compiledCache.clear();
    this.explainCache.clear();

    if (precompiled && Object.keys(precompiled).length > 0) {
      const keyed: Record<string, CompiledArchitectureLayout> = {};
      for (const [scopeKey, layout] of Object.entries(precompiled)) {
        const cacheKey = `${scan.scannedAt}:${scopeKey}:`;
        keyed[cacheKey] = layout;
        this.compiledCache.set(cacheKey, layout);
      }
      writeAtomicJson(join(this.dir, 'compiled-layouts.json'), { scannedAt: scan.scannedAt, layouts: keyed });
    }
  }

  /** Runs Stage-1 static analysis ONLY ($0 AI tokens). A failure is kept so the map can show it. */
  async scanStatic(targetBranch: string): Promise<ArchifyScanResult> {
    if (this.inflight) {
      const existing = this.loadScan();
      return {
        status: 'scanning',
        scannedAt: existing?.scannedAt ?? null,
        scanMs: existing?.scanMs ?? null,
        modules: existing?.moduleGraph.modules.length ?? 0,
        findings: existing?.findings.diagnostics.length ?? 0,
      };
    }
    try {
      const scan = await this.startScan(targetBranch);
      return {
        status: 'ready',
        scannedAt: scan.scannedAt,
        scanMs: scan.scanMs,
        modules: scan.moduleGraph.modules.length,
        findings: scan.findings.diagnostics.length,
      };
    } catch {
      return { status: 'error', scannedAt: null, scanMs: null, modules: 0, findings: 0 };
    }
  }

  /** The scan a review starts from: joins one already under way, and throws the real reason when it fails or is stopped. */
  async scanForReview(targetBranch: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await (this.inflight ?? this.startScan(targetBranch, signal));
    signal.throwIfAborted();
  }

  private startScan(targetBranch: string, outerSignal?: AbortSignal): Promise<RawArchifyScan> {
    this.lastError = null;
    const controller = new AbortController();
    this.scanController = controller;
    const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
    this.scanSignal = signal;
    const task = this.scanBranch(targetBranch, signal)
      .catch((error: unknown) => {
        if (!signal.aborted) this.lastError = clipText(error instanceof Error ? error.message : String(error), 512) || 'The scan stopped for an unknown reason.';
        throw error;
      })
      .finally(() => {
        this.inflight = null;
        this.scanController = null;
        this.scanSignal = null;
      });
    this.inflight = task;
    return task;
  }

  /** Scans the pinned tip of `targetBranch` off the engine thread and saves the map. A stopped scan saves nothing. */
  private async scanBranch(targetBranch: string, signal: AbortSignal): Promise<RawArchifyScan> {
    const commitSha = await branchTip(this.options.repoDir, targetBranch).catch(() => null);
    signal.throwIfAborted();
    const { scan, precompiledLayouts } = await this.runScan(commitSha, readOwners(this.options.conn).rows, signal);
    signal.throwIfAborted();
    this.saveScan(scan, precompiledLayouts);
    return scan;
  }

  private async runScan(commitSha: string | null, owners: readonly SubsystemOwner[], signal: AbortSignal): Promise<ScanRunnerResult> {
    const { repoDir, scanRunner } = this.options;
    if (scanRunner) return scanRunner({ repoDir, commitSha, owners });
    const workerUrl = resolveBundledWorker(this.options.workerUrl);
    if (!workerUrl) {
      throw new Error('The architecture scanner bundle (relay-audit-scan.mjs) is missing. Run npm run build first.');
    }
    return runWorkerTask<WorkerScanResponse>(workerUrl, { mode: 'scan', repoDir, commitSha, owners }, SCAN_TIMEOUT_MS, signal);
  }

  /** Runs the Stage-2 AI review `runId` over the latest static scan. `fresh` forgets what earlier reviews of this commit finished. */
  startEnrich(runId: string, fresh: boolean): ArchifyStage2Progress {
    const scan = this.loadScan();
    if (!scan) throw new Error('There is no saved map to review. Scan the codebase first.');
    if (fresh) this.store.clearCommit(scan.commitSha);
    const owners = readOwners(this.options.conn);
    const built = this.workspaceSync(null, null, this.options.now(), true, false);
    return this.stage2.start(runId, scan, owners.rows, built?.findings ?? []);
  }

  pauseEnrich(): ArchifyStage2Progress {
    return this.stage2.pause();
  }

  /** Stops every scan and review at once, saving a running review as paused. */
  stopAll(): ArchifyStage2Progress {
    this.scanController?.abort();
    return this.stage2.pause();
  }

  private loadDiskLayouts(scan: RawArchifyScan): Record<string, CompiledArchitectureLayout> {
    const disk = readJsonIfExists<{ scannedAt: number; layouts: Record<string, CompiledArchitectureLayout> }>(
      join(this.dir, 'compiled-layouts.json'),
    );
    return disk && disk.scannedAt === scan.scannedAt && disk.layouts ? disk.layouts : {};
  }

  private readCompiled(scan: RawArchifyScan, scopeId: string | null, focusId: string | null): CompiledArchitectureLayout | null {
    const key = `${scan.scannedAt}:${scopeId ?? ''}:${focusId ?? ''}`;
    const mem = this.compiledCache.get(key);
    if (mem) return mem;
    const hit = this.loadDiskLayouts(scan)[key];
    if (hit) {
      this.compiledCache.set(key, hit);
      return hit;
    }
    return null;
  }

  private saveCompiled(scan: RawArchifyScan, scopeId: string | null, focusId: string | null, layout: CompiledArchitectureLayout): void {
    const key = `${scan.scannedAt}:${scopeId ?? ''}:${focusId ?? ''}`;
    if (this.compiledCache.size >= 16) {
      const oldest = this.compiledCache.keys().next().value;
      if (oldest !== undefined) this.compiledCache.delete(oldest);
    }
    this.compiledCache.set(key, layout);
    if (focusId === null) {
      const entries = Object.entries({ ...this.loadDiskLayouts(scan), [key]: layout }).slice(-16);
      writeAtomicJson(join(this.dir, 'compiled-layouts.json'), {
        scannedAt: scan.scannedAt,
        layouts: Object.fromEntries(entries),
      });
    }
  }

  private async compileLayoutOffThread(ir: ArchifyIrDocument, signal?: AbortSignal): Promise<CompiledArchitectureLayout> {
    if (this.options.layoutRunner) return this.options.layoutRunner(ir);
    const workerUrl = resolveBundledWorker(this.options.workerUrl);
    if (!workerUrl) return fallbackArchitectureLayout(ir);
    try {
      const resp = await runWorkerTask<WorkerLayoutResponse>(workerUrl, { mode: 'layout', ir }, LAYOUT_TIMEOUT_MS, signal);
      return resp.layout;
    } catch {
      return fallbackArchitectureLayout(ir);
    }
  }

  /** Fast synchronous workspace projection for metadata/findings reads (no layout compilation). */
  workspaceSync(
    scopeId: string | null,
    focusId: string | null,
    asOf: number,
    skipCompile = true,
    driftMode = false,
    compiledLayout: CompiledArchitectureLayout | null = null,
  ): BuiltArchifyWorkspace | null {
    const scan = this.loadScan();
    if (!scan) return null;
    const owners = readOwners(this.options.conn);
    const decisions = this.store.readDecisions();
    const enrichment = this.store.loadEnrichment(scan.commitSha, this.stage2.progress());
    const previousSnapshot = this.loadPreviousSnapshot();
    return buildArchifyWorkspace({
      scan,
      owners: owners.rows,
      ownersConfigured: owners.configured,
      decisions,
      scopeId,
      focusId,
      now: asOf,
      compiledLayout,
      skipCompile,
      enrichment,
      previousSnapshot,
      driftMode,
    });
  }

  /** Honest sizes of the saved map, with every module counted in its layer. */
  mapSummary(asOf = this.options.now()) {
    const stats = this.workspaceSync(null, null, asOf, true, false)?.diagram.stats;
    return {
      layers: countModuleLayers(this.loadScan()?.moduleGraph ?? { modules: [], edges: [] }),
      moduleCount: stats?.modules ?? 0,
      edgeCount: stats?.edges ?? 0,
      concernCount: stats?.concerns ?? 0,
    };
  }

  /** Returns the compiled architecture diagram, computing any uncached scope layout off-thread in the worker. */
  async diagram(
    scopeId: string | null = null,
    focusId: string | null = null,
    asOf = this.options.now(),
    driftMode = false,
  ): Promise<ArchifyDiagramView> {
    const scan = this.loadScan();
    if (!scan) {
      if (this.inflight) return emptyDiagramView('scanning');
      if (this.lastError) return emptyDiagramView('error', this.lastError);
      return emptyDiagramView('empty');
    }
    let compiled = this.readCompiled(scan, scopeId, focusId);
    if (!compiled) {
      const owners = readOwners(this.options.conn);
      const ir = buildLayoutIr(scan, owners.rows, scopeId, focusId);
      compiled = await this.compileLayoutOffThread(ir);
      this.saveCompiled(scan, scopeId, focusId, compiled);
    }
    const built = this.workspaceSync(scopeId, focusId, asOf, false, driftMode, compiled);
    // A failed scan keeps the last good map on screen, with the reason beside it.
    return built ? { ...built.diagram, error: this.lastError } : emptyDiagramView('empty');
  }

  findings(query: {
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
    readonly scopeId?: string | null | undefined;
    readonly status?: 'open' | 'ignored' | 'all' | undefined;
    readonly category?: 'all' | ArchifyFindingCategory | undefined;
    readonly targetKind?: 'box' | 'edge' | undefined;
    readonly targetId?: string | undefined;
  }, asOf = this.options.now()): ArchifyFindingsPage {
    const built = this.workspaceSync(query.scopeId ?? null, null, asOf, true, false);
    if (!built) return { items: [], total: 0, nextCursor: null };
    const status = query.status ?? 'open';
    const category = query.category ?? 'all';
    const filtered = built.findings.filter((f) => {
      if (status !== 'all' && f.status !== status) return false;
      if (category !== 'all' && f.category !== category) return false;
      if (query.targetKind === 'box' && query.targetId && !f.boxIds.includes(query.targetId)) return false;
      if (query.targetKind === 'edge' && query.targetId && !f.edgeIds.includes(query.targetId)) return false;
      return true;
    });
    const offset = query.cursor && /^\d+$/.test(query.cursor) ? Number(query.cursor) : 0;
    const limit = Math.max(1, Math.min(50, query.limit ?? 20));
    const items = fitFindings(filtered.slice(offset, offset + limit));
    const nextCursor = offset + items.length < filtered.length ? String(offset + items.length) : null;
    return { items, total: filtered.length, nextCursor };
  }

  /** Summarizes honest open counts for the canonical Architecture head, Lead review card, and rail. */
  summaryCounts(asOf = this.options.now()): {
    readonly commitSha: string | null;
    readonly scannedAt: number | null;
    readonly issues: number;
    readonly boundaryBreaks: number;
    readonly uncoveredFolders: number;
  } {
    const scan = this.loadScan();
    if (!scan) return { commitSha: null, scannedAt: null, issues: 0, boundaryBreaks: 0, uncoveredFolders: 0 };
    const built = this.workspaceSync(null, null, asOf, true, false);
    const stats = built?.diagram.stats;
    return {
      commitSha: scan.commitSha,
      scannedAt: scan.scannedAt,
      issues: stats?.findings ?? 0,
      boundaryBreaks: stats?.boundaryViolations ?? 0,
      uncoveredFolders: stats?.uncoveredFolders ?? 0,
    };
  }

  private explainCacheKey(scan: RawArchifyScan | null, request: ExplainRequest): string {
    const histKey = (request.history ?? []).map((h) => h.question.trim().toLowerCase()).join('|');
    const targetKey = request.target ? `${request.target.kind}:${request.target.id}` : '';
    return `${scan ? scan.scannedAt : 0}:${targetKey}:${histKey}:${request.question.trim().toLowerCase()}`;
  }

  private cacheExplain(key: string, value: ArchifyExplainer): void {
    if (this.explainCache.size >= 16) {
      const oldest = this.explainCache.keys().next().value;
      if (oldest !== undefined) this.explainCache.delete(oldest);
    }
    this.explainCache.set(key, value);
  }

  private pinnedReader(scan: ReturnType<ArchifyAdapter['loadScan']>, signal: AbortSignal | undefined): PinnedSourceReader {
    return new PinnedSourceReader({
      repoDir: this.options.repoDir,
      commitSha: scan?.commitSha ?? null,
      knownFiles: collectKnownFiles(scan),
      secrets: this.options.readSecrets?.() ?? [],
      ...(signal ? { signal } : {}),
    });
  }

  async explain(request: ExplainRequest, asOf = this.options.now(), signal?: AbortSignal): Promise<ArchifyExplainer> {
    const scan = this.loadScan();
    const cacheKey = this.explainCacheKey(scan, request);
    const cached = this.explainCache.get(cacheKey);
    if (cached) return cached;

    const overview = await this.diagram(null, null, asOf, false);
    const focusId = focusForTarget(overview, request.target ?? null);
    const diagram = focusId ? await this.diagram(null, focusId, asOf, false) : overview;
    const built = this.workspaceSync(null, null, asOf, true, false);
    const { explainer, isFallback } = await buildArchifyExplainer({
      built: { diagram, findings: built?.findings ?? [] },
      rawScan: scan,
      reader: this.pinnedReader(scan, signal),
      request,
      callModel: this.options.callModel ?? null,
      compileLayout: (ir) => this.compileLayoutOffThread(ir, signal),
      ...(signal ? { signal } : {}),
    });
    if (!isFallback) this.cacheExplain(cacheKey, explainer);
    return explainer;
  }

  ignoreFinding(findingId: string, reason: string, expiresOn?: string | null, asOf = this.options.now()): ArchifyFindingDecisionResult {
    let expiresAt: number | null = null;
    if (expiresOn) {
      expiresAt = Date.parse(`${expiresOn}T00:00:00Z`);
      if (!Number.isFinite(expiresAt) || expiresAt <= asOf) {
        throw new Error('Choose a future expiry date.');
      }
    }
    this.store.saveDecision(findingId, 'ignored', reason.trim(), expiresAt, asOf);
    return { findingId, status: 'ignored', ignoreReason: reason.trim(), expiresAt };
  }

  reopenFinding(findingId: string, asOf = this.options.now()): ArchifyFindingDecisionResult {
    this.store.saveDecision(findingId, 'open', null, null, asOf);
    return { findingId, status: 'open', ignoreReason: null, expiresAt: null };
  }
}
