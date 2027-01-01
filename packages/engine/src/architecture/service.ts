// Single canonical owner of System Architecture: settings, pinned static scans, AI reviews, Q&A explainers, and Lead cards.
import {
  architectureAuditReadInput,
  architectureAuditReadOutputFor,
  architectureAuditWriteInput,
  architectureAuditWriteOutput,
  AUDIT_REASONS,
  problem,
  type ArchifyStage2Progress,
  type ArchitectureAuditReadInput,
  type ArchitectureAuditReadOutput,
  type ArchitectureAuditWriteInput,
  type ArchitectureAuditWriteOutput,
  type AuditHead,
  type AuditProgress,
  type RpcHandlerMap,
  type ViewPatch,
} from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { createHash, randomUUID } from 'node:crypto';
import type { AuditEvent } from '../events/listeners';
import type { Subscription } from '../events/subscription';
import { architectureRoute } from '../routing/router';
import { ArchifyAdapter, type ArchifyAdapterOptions } from './archify-adapter';
import { createEngineExplainModel, type EngineExplainModelOptions, type ExplainModelCall } from './archify-model';
import { ArchifyStore } from './archify-store';
import { openReview, settleInterruptedReviews, showReview } from './review-report';

const REVIEW_BUDGET = { seconds: 300, inputBytes: 1024 * 1024, outputBytes: 256 * 1024 } as const;
const NEW_INTERVAL = { deadline: null, inputRemaining: REVIEW_BUDGET.inputBytes, outputRemaining: REVIEW_BUDGET.outputBytes };
const UNKNOWN_COVERAGE = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 } as const;
const EMPTY_COVERAGE = {
  inventory: UNKNOWN_COVERAGE,
  references: UNKNOWN_COVERAGE,
  rules: UNKNOWN_COVERAGE,
  folders: UNKNOWN_COVERAGE,
  docs: UNKNOWN_COVERAGE,
  history: UNKNOWN_COVERAGE,
} as const;

type ArchitectureHandlers = Pick<RpcHandlerMap, 'architecture.get' | 'architecture.act'>;

interface AuditCaller {
  readonly actor: string;
  readonly trusted: boolean;
}

export interface ArchitectureServiceOptions
  extends Pick<EngineExplainModelOptions, 'conn' | 'blobs' | 'projectDir' | 'snapshots' | 'strictLease' | 'spawn' | 'onTurnUsage' | 'onAuthFailed'> {
  readonly repoDir: string;
  readonly recordsDir?: string;
  readonly projectKey?: string;
  readonly now?: () => number;
  readonly workerUrl?: URL;
  readonly callModel?: ExplainModelCall;
  readonly scanRunner?: ArchifyAdapterOptions['scanRunner'];
  readonly layoutRunner?: ArchifyAdapterOptions['layoutRunner'];
}

function readTargetBranch(conn: Pick<SqlConnection, 'prepare'>): string {
  const row = conn.prepare('SELECT target_branch AS branch FROM project_settings WHERE id = 1').get() as { branch: string | null } | undefined;
  return row?.branch?.trim() || 'main';
}

function readOwnersMeta(conn: Pick<SqlConnection, 'prepare'>): { ownersConfigured: boolean; ownersRev: number; ownerBase: string | null } {
  const row = conn.prepare('SELECT owners_configured AS configured, owners_rev AS rev, owners_base AS base FROM project_settings WHERE id = 1').get() as {
    configured?: number; rev?: number; base?: string | null;
  } | undefined;
  return {
    ownersConfigured: row?.configured === 1,
    ownersRev: Number(row?.rev ?? 0),
    ownerBase: row?.base ?? null,
  };
}

function collectSecrets(snapshots: EngineExplainModelOptions['snapshots']): string[] {
  const map = snapshots().secrets;
  if (!map) return [];
  const out: string[] = [];
  for (const group of Object.values(map)) {
    for (const val of Object.values(group)) {
      if (typeof val === 'string' && val.length >= 6) out.push(val);
    }
  }
  return out;
}

function mapStage2State(state: ArchifyStage2Progress['state'], scanning: boolean): AuditProgress['state'] {
  if (state === 'running') return scanning ? 'scanning' : 'reviewing';
  if (state === 'paused') return 'paused';
  return state === 'complete' ? 'complete' : 'failed';
}

function mapStage2Reason(state: AuditProgress['state'], error: string | null): AuditProgress['reason'] {
  if (state === 'paused' && error?.includes('restarted')) return 'interrupted';
  return state === 'failed' ? 'interrupted' : null;
}

function mapStage2ToAuditProgress(
  p: ArchifyStage2Progress,
  scanning: boolean,
  commitSha: string | null,
  route: { readonly runner: string; readonly model: string } | null,
  rev: number,
  now: number,
): AuditProgress | null {
  if (p.state === 'idle' || !p.runId) return null;
  const state = mapStage2State(p.state, scanning);
  const total = p.total > 0 ? p.total : null;
  return {
    runId: p.runId,
    rev,
    source: 'manual',
    state,
    startedAt: p.startedAt ?? now,
    commitSha,
    checkedAreas: p.done,
    totalAreas: total,
    checkedFiles: p.done,
    totalFiles: total,
    completedChunks: p.done,
    remainingChunks: Math.max(0, p.total - p.done),
    starts: 1,
    inputBytes: 0,
    outputBytes: 0,
    interval: NEW_INTERVAL,
    usage: null,
    route: route ? { runner: route.runner, model: route.model } : null,
    reason: mapStage2Reason(state, p.error),
    message: p.error,
    canResume: state === 'paused' || state === 'failed',
    mayHaveSpent: p.done > 0 || state === 'failed',
  };
}

/** The one review under way, from its scan to its last AI call. */
interface ActiveReview {
  readonly runId: string;
  /** Aborted by pause, cancel, turning Architecture off, or closing. Nothing after the scan starts once it is. */
  readonly stop: AbortController;
  phase: 'scanning' | 'reviewing';
}

interface QueuedReview {
  readonly runId: string;
  readonly source: AuditProgress['source'];
  readonly startedAt: number;
}

interface StartedReview {
  readonly runId: string;
  readonly state: AuditProgress['state'];
  readonly joined: boolean;
}

export class ArchitectureService {
  private readonly store: ArchifyStore;
  private readonly archify: ArchifyAdapter;
  private readonly now: () => number;
  private readonly projectKey: string;
  private review: ActiveReview | null = null;
  private progressRev = 1;
  private activeTask: Promise<void> | null = null;
  private started = false;
  /** A milestone review waiting for the engine to start or for the review under way to end. */
  private queuedRun: QueuedReview | null = null;
  private closing = false;

  constructor(private readonly options: ArchitectureServiceOptions) {
    this.now = options.now ?? Date.now;
    this.projectKey = options.projectKey ?? createHash('sha256').update(options.repoDir).digest('hex');
    this.store = new ArchifyStore(options.conn);
    const callModel = options.callModel ?? createEngineExplainModel({
      conn: options.conn,
      blobs: options.blobs,
      projectDir: options.projectDir,
      snapshots: options.snapshots,
      now: this.now,
      ...(options.strictLease ? { strictLease: options.strictLease } : {}),
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(options.onTurnUsage ? { onTurnUsage: options.onTurnUsage } : {}),
      ...(options.onAuthFailed ? { onAuthFailed: options.onAuthFailed } : {}),
    });

    this.archify = new ArchifyAdapter({
      conn: options.conn,
      store: this.store,
      projectDir: options.projectDir,
      repoDir: options.repoDir,
      now: this.now,
      callModel,
      readSecrets: () => collectSecrets(options.snapshots),
      onProgress: (p) => this.syncReviewCard(p),
      ...(options.workerUrl ? { workerUrl: options.workerUrl } : {}),
      ...(options.scanRunner ? { scanRunner: options.scanRunner } : {}),
      ...(options.layoutRunner ? { layoutRunner: options.layoutRunner } : {}),
    });
  }

  private currentRoute(): { readonly runner: string; readonly model: string } | null {
    const route = architectureRoute(this.options.snapshots());
    return route ? { runner: route.runner, model: route.model } : null;
  }

  /** The review under way, unless it has been told to stop. */
  private running(): ActiveReview | null {
    return this.review && !this.review.stop.signal.aborted ? this.review : null;
  }

  private progressOf(p: ArchifyStage2Progress, commitSha: string | null, asOf: number): AuditProgress | null {
    return mapStage2ToAuditProgress(p, this.running()?.phase === 'scanning', commitSha, this.currentRoute(), this.progressRev, asOf);
  }

  private syncReviewCard(p: ArchifyStage2Progress): void {
    const asOf = this.now();
    const { conn, blobs } = this.options;
    const { commitSha, scannedAt, ...counts } = this.archify.summaryCounts(asOf);
    const progress = this.progressOf(p, commitSha, asOf);
    if (!progress) return;
    const known = scannedAt === null ? { issues: null, boundaryBreaks: null, uncoveredFolders: null } : counts;
    const show = () => showReview(conn, progress, () => known, asOf, blobs);
    // A milestone queues its review inside the transaction that delivers the event.
    if (conn.db.isTransaction) show();
    else conn.transaction(show);
  }

  head(asOf = this.now()): AuditHead {
    const settings = this.store.readSettings();
    const owners = readOwnersMeta(this.options.conn);
    const branch = readTargetBranch(this.options.conn);
    const summary = this.archify.summaryCounts(asOf);
    const stage2 = this.archify.progress();
    const progress = this.progressOf(stage2, summary.commitSha, asOf);
    const snapshot = createHash('sha256')
      .update(`${this.projectKey}:${summary.commitSha ?? 'none'}:${summary.scannedAt ?? 0}`)
      .digest('hex');

    return {
      snapshot,
      rev: settings.configRev,
      asOf,
      nextExpiry: null,
      enabled: settings.enabled,
      afterMilestone: settings.afterMilestone,
      configRev: settings.configRev,
      upgradeNotice: settings.upgradeNotice,
      budget: { ...REVIEW_BUDGET },
      branch,
      commitSha: summary.commitSha,
      scannedAt: summary.scannedAt,
      coverage: structuredClone(EMPTY_COVERAGE),
      currentTarget: null,
      stale: null,
      mapRunId: summary.scannedAt !== null ? (stage2.runId ?? `scan-${summary.scannedAt}`) : null,
      lastCompleteRunId: stage2.state === 'complete' ? stage2.runId : null,
      ownersConfigured: owners.ownersConfigured,
      ownersRev: owners.ownersRev,
      ownerBase: owners.ownerBase,
      counts: summary.scannedAt !== null
        ? { issues: summary.issues, boundaryBreaks: summary.boundaryBreaks, uncoveredFolders: summary.uncoveredFolders }
        : { issues: null, boundaryBreaks: null, uncoveredFolders: null },
      needsRecheck: 0,
      progress,
    };
  }

  async get(rawInput: ArchitectureAuditReadInput): Promise<ArchitectureAuditReadOutput> {
    const input = architectureAuditReadInput.parse(rawInput);
    const asOf = this.now();
    const data = await this.readData(input, asOf);
    const head = this.head(this.now());
    return architectureAuditReadOutputFor(input).parse({ op: input.op, head, data } as ArchitectureAuditReadOutput);
  }

  private async readData(input: ArchitectureAuditReadInput, asOf: number): Promise<ArchitectureAuditReadOutput['data']> {
    if (input.op === 'diagram') return this.archify.diagram(input.scopeId ?? null, input.focusId ?? null, asOf, Boolean(input.drift));
    if (input.op === 'findings') return this.archify.findings(input, asOf);
    return this.archify.mapSummary(asOf);
  }

  async act(rawInput: ArchitectureAuditWriteInput, caller: AuditCaller): Promise<ArchitectureAuditWriteOutput> {
    if (!caller.trusted) throw new Error('forbidden');
    if (this.closing) throw new Error('stale_run');
    const input = architectureAuditWriteInput.parse(rawInput);
    const asOf = this.now();

    if (input.op === 'configure') {
      const configRev = this.store.configure(input, asOf);
      if (!input.enabled) this.stopReview();
      return architectureAuditWriteOutput.parse({ op: 'configure', head: this.head(asOf), result: { configRev } });
    }

    if (input.op === 'ignore_finding') {
      const result = this.archify.ignoreFinding(input.findingId, input.reason, input.expiresOn, asOf);
      return architectureAuditWriteOutput.parse({ op: 'ignore_finding', head: this.head(asOf), result });
    }
    if (input.op === 'reopen_finding') {
      const result = this.archify.reopenFinding(input.findingId, asOf);
      return architectureAuditWriteOutput.parse({ op: 'reopen_finding', head: this.head(asOf), result });
    }

    return this.actGated(input, asOf);
  }

  /** A control that names a review acts only on the one on record, as the caller last saw it. */
  private requireCurrent(input: { readonly runId: string; readonly expectedRev: number }): AuditProgress {
    const { progress } = this.head(this.now());
    if (progress?.runId !== input.runId || progress.rev !== input.expectedRev) throw new Error('stale_run');
    return progress;
  }

  private async actRunControl(
    input: Extract<ArchitectureAuditWriteInput, { op: 'pause_enrich' | 'resume_enrich' | 'pause' | 'cancel' | 'resume' }>,
  ): Promise<ArchitectureAuditWriteOutput> {
    if (input.op === 'pause_enrich') {
      this.stopReview();
      return architectureAuditWriteOutput.parse({ op: input.op, head: this.head(this.now()), result: this.archify.progress() });
    }
    if (input.op === 'resume_enrich') {
      await this.resumeReview();
      return architectureAuditWriteOutput.parse({ op: input.op, head: this.head(this.now()), result: this.archify.progress() });
    }
    const current = this.requireCurrent(input);
    if (input.op === 'resume') {
      if (!current.canResume && !this.running()) throw new Error('stale_run');
      const result = await this.resumeReview();
      return architectureAuditWriteOutput.parse({ op: input.op, head: this.head(this.now()), result });
    }
    this.stopReview();
    return architectureAuditWriteOutput.parse({
      op: input.op, head: this.head(this.now()), result: { runId: input.runId, state: 'paused', joined: false },
    });
  }

  private async actEnabledWork(
    input: Extract<ArchitectureAuditWriteInput, { op: 'scan_static' | 'run' | 'explain' }>,
    configRev: number,
    asOf: number,
  ): Promise<ArchitectureAuditWriteOutput> {
    if (input.op === 'scan_static') {
      const result = await this.archify.scanStatic(readTargetBranch(this.options.conn));
      return architectureAuditWriteOutput.parse({ op: 'scan_static', head: this.head(this.now()), result });
    }
    if (input.op === 'run') {
      if (configRev !== input.expectedRev) throw new Error('stale_config');
      const result = this.launchFullRun('manual', asOf);
      return architectureAuditWriteOutput.parse({ op: 'run', head: this.head(this.now()), result });
    }
    const result = await this.archify.explain({
      question: input.question,
      target: input.target ?? null,
      ...(input.history?.length ? { history: input.history } : {}),
    }, asOf);
    return architectureAuditWriteOutput.parse({ op: 'explain', head: this.head(this.now()), result });
  }

  private async actGated(
    input: Exclude<ArchitectureAuditWriteInput, { op: 'configure' | 'ignore_finding' | 'reopen_finding' }>,
    asOf: number,
  ): Promise<ArchitectureAuditWriteOutput> {
    const settings = this.store.readSettings();
    const allowWhileOff = input.op === 'pause' || input.op === 'cancel' || input.op === 'pause_enrich';
    if (!settings.enabled && !allowWhileOff) throw new Error('disabled');
    if (input.op === 'scan_static' || input.op === 'run' || input.op === 'explain') {
      return this.actEnabledWork(input, settings.configRev, asOf);
    }
    return this.actRunControl(input);
  }

  /** Starts a whole new review in the background, or joins the one already under way or waiting. */
  private launchFullRun(source: AuditProgress['source'], startedAt: number, runId = `audit-${randomUUID()}`): StartedReview {
    const running = this.running();
    if (running) return { runId: running.runId, state: running.phase, joined: true };
    if (this.queuedRun) return { runId: this.queuedRun.runId, state: 'queued', joined: true };
    return this.startReview({ runId, startedAt, scan: true, watched: source === 'manual' });
  }

  /** Continues a stopped or failed review under its own id, or starts one when there is nothing to continue. */
  private async resumeReview(): Promise<StartedReview> {
    // One that was just stopped may still be winding down.
    if (!this.running()) await this.waitForIdle();
    const running = this.running();
    if (running) return { runId: running.runId, state: running.phase, joined: true };
    if (this.closing) throw new Error('stale_run');
    if (!this.store.readSettings().enabled) throw new Error('disabled');
    const last = this.archify.progress();
    const resumable = last.runId !== null && last.state !== 'complete' && last.state !== 'idle';
    return this.startReview({
      runId: resumable ? last.runId : `audit-${randomUUID()}`,
      startedAt: (resumable ? last.startedAt : null) ?? this.now(),
      // A review stopped before its AI part has no units yet, so it still needs its scan.
      scan: !this.archify.loadScan() || (resumable && last.total === 0),
      watched: true,
    });
  }

  private startReview(input: { readonly runId: string; readonly startedAt: number; readonly scan: boolean; readonly watched: boolean }): StartedReview {
    const { runId, startedAt, scan, watched } = input;
    const review: ActiveReview = { runId, stop: new AbortController(), phase: scan ? 'scanning' : 'reviewing' };
    const previous = this.activeTask;
    this.review = review;
    this.progressRev += 1;
    this.options.conn.transaction(() => {
      openReview(this.options.conn, runId, watched, this.now());
      this.archify.beginRun(runId, startedAt);
    });
    const task = this.runReview(review, scan, previous).finally(() => {
      if (this.review === review) this.review = null;
      if (this.activeTask === task) this.activeTask = null;
      this.startQueued();
    });
    this.activeTask = task;
    return { runId, state: review.phase, joined: false };
  }

  /** Scans, then reviews. Anything that goes wrong is saved on the review, so this never rejects. */
  private async runReview(review: ActiveReview, scan: boolean, previous: Promise<void> | null): Promise<void> {
    const { runId, stop: { signal } } = review;
    try {
      await previous;
      if (scan) await this.archify.scanForReview(readTargetBranch(this.options.conn), signal);
      if (signal.aborted) return;
      // Settings can also change outside this service, so they are read again right before any AI call.
      if (!this.store.readSettings().enabled) {
        this.stopReview();
        return;
      }
      review.phase = 'reviewing';
      this.archify.startEnrich(runId, scan);
      await this.archify.waitForIdle();
    } catch (error) {
      if (!signal.aborted) this.archify.failRun(runId, error instanceof Error ? error.message : String(error));
    }
  }

  /** Stops the review under way, scan included, drops a waiting one, and saves the progress so far as paused. */
  private stopReview(): void {
    this.queuedRun = null;
    this.progressRev += 1;
    this.review?.stop.abort();
    this.archify.pauseEnrich();
  }

  /** Subscribes to `milestone.target_reached` so milestones automatically run a unified Architecture review when enabled. */
  auditSubscription(_event: AuditEvent): Subscription {
    return {
      revision: (destination) => {
        if (destination !== 'architecture') return null;
        const settings = this.store.readSettings();
        return settings.enabled && settings.afterMilestone ? settings.configRev : null;
      },
      prepare: async ({ fact, signal }) => {
        const { target } = fact.payload;
        if (typeof target !== 'string' || !target.trim()) return 'dead';
        return () => {
          if (signal.aborted || this.closing) return 'skipped';
          const settings = this.store.readSettings();
          if (!settings.enabled || !settings.afterMilestone) return 'skipped';
          if (target.trim() !== readTargetBranch(this.options.conn)) return 'skipped';
          // One already waiting will scan the newest code when it starts, so it covers this milestone too.
          if (this.queuedRun) return 'delivered';
          const queued = { runId: `audit-${randomUUID()}`, source: 'milestone', startedAt: this.now() } as const;
          this.queuedRun = queued;
          if (!this.running()) this.archify.beginRun(queued.runId, queued.startedAt);
          queueMicrotask(() => this.startQueued());
          return 'delivered';
        };
      },
    };
  }

  recover(): void {
    const now = this.now();
    this.archify.recover(now);
    settleInterruptedReviews(this.options.conn, null, now);
  }

  start(): void {
    this.started = true;
    this.startQueued();
  }

  private startQueued(): void {
    const queued = this.queuedRun;
    if (!queued || !this.started || this.closing || this.running()) return;
    this.queuedRun = null;
    this.launchFullRun(queued.source, queued.startedAt, queued.runId);
  }

  private railEntry(
    state: 'queued' | 'scanning' | 'reviewing',
    runId: string,
    label: string,
    done: number,
    total: number | null,
    startedAt: number,
  ): NonNullable<Extract<ViewPatch['view'], { name: 'workRail' }>['value']['architecture']> {
    const route = this.currentRoute();
    return {
      runId,
      state,
      label,
      checkedAreas: done,
      totalAreas: total,
      checkedFiles: done,
      totalFiles: total,
      startedAt,
      sessionId: null,
      ...(route ? { runner: route.runner, model: route.model } : {}),
    };
  }

  railState(): NonNullable<Extract<ViewPatch['view'], { name: 'workRail' }>['value']['architecture']> | null {
    const review = this.running();
    if (!review) return this.idleRailState();
    if (review.phase === 'scanning') return this.scanningRailEntry(review.runId, this.archify.progress().startedAt);
    const p = this.archify.progress();
    const label = p.total > 0 ? `Reviewing ${p.done} of ${p.total} architecture units` : 'Reviewing architecture…';
    return this.railEntry('reviewing', review.runId, label, p.done, p.total > 0 ? p.total : null, p.startedAt ?? this.now());
  }

  /** The rail with no review under way: a queued one, else a scan on its own. */
  private idleRailState() {
    if (this.queuedRun) {
      return this.railEntry('queued', this.queuedRun.runId, 'Waiting to start…', 0, null, this.queuedRun.startedAt);
    }
    return this.archify.isScanning() ? this.scanningRailEntry('architecture', null) : null;
  }

  private scanningRailEntry(runId: string, startedAt: number | null | undefined) {
    return this.railEntry('scanning', runId, 'Scanning repository structure…', 0, null, startedAt ?? this.now());
  }

  nextScheduleAt(): number | null {
    if (!this.store.readSettings().enabled) return null;
    return this.queuedRun || this.running() || this.archify.isScanning() ? this.now() : null;
  }

  /** Waits for the review under way and any that starts as it ends. */
  async waitForIdle(): Promise<void> {
    while (this.activeTask) await this.activeTask;
    await this.archify.waitForIdle();
  }

  fence(): void {
    this.closing = true;
    this.stopReview();
    this.archify.stopAll();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.review?.stop.abort();
    await this.archify.close();
    await this.waitForIdle();
  }
}

function inOwnersWords(error: unknown): never {
  const reason = AUDIT_REASONS.find((each) => error instanceof Error && error.message === each);
  throw reason === undefined ? error : problem(reason);
}

export function architectureHandlers(
  service: Pick<ArchitectureService, 'get' | 'act'>,
  caller: AuditCaller = { actor: 'owner', trusted: true },
): ArchitectureHandlers {
  return {
    'architecture.get': (input) => service.get(input).catch(inOwnersWords),
    'architecture.act': (input) => service.act(input, caller).catch(inOwnersWords),
  };
}
