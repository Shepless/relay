// The one coordinator of System Architecture: it accepts runs, launches them one at a time, keeps their controls and
// answers reads from the published map. Scanning, planning and reviewing live in `audit-run`.
import {
  architectureAuditReadInput,
  architectureAuditReadOutputFor,
  architectureAuditWriteInput,
  architectureAuditWriteOutput,
  AUDIT_REASONS,
  problem,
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
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { AuditEvent } from '../events/listeners';
import type { Subscription } from '../events/subscription';
import { branchTip } from '../git/git';
import { runAudit, type AuditRunOptions } from './audit-run';
import { AuditStore } from './audit-store';
import { openReview, settleInterruptedReviews, showReview } from './review-report';
import { REVIEW_INTERVAL } from './reviewer';

const UNKNOWN_COVERAGE = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 } as const;
const EMPTY_COVERAGE = {
  inventory: UNKNOWN_COVERAGE,
  references: UNKNOWN_COVERAGE,
  rules: UNKNOWN_COVERAGE,
  folders: UNKNOWN_COVERAGE,
  docs: UNKNOWN_COVERAGE,
  history: UNKNOWN_COVERAGE,
} as const;
const NEW_INTERVAL = { deadline: null, inputRemaining: REVIEW_INTERVAL.inputBytes, outputRemaining: REVIEW_INTERVAL.outputBytes };

type ArchitectureHandlers = Pick<RpcHandlerMap, 'architecture.get' | 'architecture.act'>;
type Resting = 'paused' | 'complete' | 'failed' | 'superseded';
/** Finished, or waiting for the owner. */
const resting = (state: AuditProgress['state']): state is Resting => ['paused', 'complete', 'failed', 'superseded'].includes(state);
type RunResult = { runId: string; state: AuditProgress['state']; joined: boolean };
type Decision = Extract<ArchitectureAuditWriteInput, { op: 'ignore' | 'resolve' | 'reopen' }>;

interface AuditCaller {
  readonly actor: string;
  readonly trusted: boolean;
}

export interface ArchitectureServiceOptions extends Omit<AuditRunOptions, 'store' | 'now' | 'saved' | 'closing'> {
  readonly projectKey?: string;
  readonly now?: () => number;
}

function projectKeyOf(repoDir: string, explicit?: string): string {
  return explicit ?? createHash('sha256').update(repoDir).digest('hex');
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

type PublishedMap = ReturnType<AuditStore['head']>['published'];

const publishedFacts = (published: PublishedMap) => ({
  commitSha: published?.commitSha ?? null,
  scannedAt: published?.scannedAt ?? null,
  coverage: published?.coverage ?? structuredClone(EMPTY_COVERAGE),
});

const breakdown = (issues: number | null, published: PublishedMap): AuditHead['counts'] => ({
  issues, boundaryBreaks: published?.boundaryBreaks ?? null, uncoveredFolders: published?.uncoveredFolders ?? null,
});

export class ArchitectureService {
  private readonly store: AuditStore;
  private readonly now: () => number;
  /** The run in progress, with its own stop signals so ending one never affects the next. */
  private active: { readonly runId: string; readonly stop: AbortController; readonly pause: AbortController; done: Promise<void> } | null = null;
  private started = false;
  private closing = false;

  constructor(private readonly options: ArchitectureServiceOptions) {
    this.now = options.now ?? Date.now;
    this.store = new AuditStore(options.conn, projectKeyOf(options.repoDir, options.projectKey));
  }

  /** The map facts come from the published run. Only `progress` describes the run under way. */
  head(asOf = this.now()): AuditHead {
    const { published, ...raw } = this.store.head(asOf);
    const settings = this.store.settings();
    const owners = readOwnersMeta(this.options.conn);
    const branch = readTargetBranch(this.options.conn);
    // A changed branch or owner list is certain. A newer commit is only known once the branch has been read again.
    const stale = published && (published.branch !== branch || published.ownersRev !== owners.ownersRev) ? true : null;
    return {
      snapshot: raw.snapshot,
      rev: raw.rev,
      asOf,
      nextExpiry: raw.nextExpiry,
      enabled: settings.enabled,
      afterMilestone: settings.afterMilestone,
      configRev: settings.configRev,
      upgradeNotice: settings.upgradeNotice,
      budget: { ...REVIEW_INTERVAL },
      branch,
      ...publishedFacts(published),
      currentTarget: null,
      stale,
      mapRunId: raw.current,
      lastCompleteRunId: raw.completed ?? null,
      ownersConfigured: owners.ownersConfigured,
      ownersRev: owners.ownersRev,
      ownerBase: owners.ownerBase,
      counts: breakdown(raw.current || raw.issues > 0 ? raw.issues : null, published),
      needsRecheck: raw.needsRecheck,
      progress: raw.progress,
    };
  }

  /** Handles all 14 read operations of `architecture.get` using seek-indexed paging. */
  async get(rawInput: ArchitectureAuditReadInput): Promise<ArchitectureAuditReadOutput> {
    const input = architectureAuditReadInput.parse(rawInput);
    const asOf = this.now();
    const head = this.head(asOf);
    const data = this.store.read(input, asOf);
    const reply = { op: input.op, head, data } as ArchitectureAuditReadOutput;
    return architectureAuditReadOutputFor(input).parse(reply);
  }

  /** Handles all 8 write operations of `architecture.act`. Mutating calls require a trusted caller. */
  async act(rawInput: ArchitectureAuditWriteInput, caller: AuditCaller): Promise<ArchitectureAuditWriteOutput> {
    const input = this.admit(rawInput, caller);
    const asOf = this.now();
    switch (input.op) {
      case 'configure': {
        const configRev = this.store.configure(input, asOf);
        if (input.enabled) this.launch();
        else this.active?.pause.abort();
        return architectureAuditWriteOutput.parse({ op: 'configure', head: this.head(asOf), result: { configRev } });
      }
      case 'run': {
        const tip = await this.tip();
        const result = this.options.conn.transaction(() => this.enqueueWithinTx(input.expectedRev, 'manual', asOf, tip));
        this.launch();
        return architectureAuditWriteOutput.parse({ op: 'run', head: this.head(asOf), result });
      }
      case 'pause':
      case 'cancel': {
        const result = this.controlRun(input.op, input.runId, input.expectedRev);
        return architectureAuditWriteOutput.parse({ op: input.op, head: this.head(asOf), result });
      }
      case 'resume': {
        const result = this.resumeRun(input.runId, input.expectedRev, asOf);
        return architectureAuditWriteOutput.parse({ op: 'resume', head: this.head(asOf), result });
      }
      case 'ignore':
      case 'resolve':
      case 'reopen': {
        const issue = this.decide(input, caller.actor, asOf);
        return architectureAuditWriteOutput.parse({ op: input.op, head: this.head(asOf), result: { issue } });
      }
    }
  }

  private admit(rawInput: ArchitectureAuditWriteInput, caller: AuditCaller): ArchitectureAuditWriteInput {
    if (!caller.trusted) throw new Error('forbidden');
    if (this.closing) throw new Error('stale_run');
    return architectureAuditWriteInput.parse(rawInput);
  }

  /** The newest commit of the target branch, or null when it cannot be read. The run itself reports why. */
  private tip(): Promise<string | null> {
    return branchTip(this.options.repoDir, readTargetBranch(this.options.conn)).catch(() => null);
  }

  /** Links first, then the decision and the map badges together. One issue's links are the only unbounded part. */
  private decide(input: Decision, actor: string, asOf: number) {
    return this.options.conn.transaction(() => {
      const store = this.store.withinTransaction();
      while (!store.foldChunk());
      const chunk = `@links:decision-${randomUUID()}`;
      while (!store.prepareLinks(chunk, input));
      const issue = store.decide(input, actor, asOf, chunk);
      while (!store.foldChunk());
      return issue;
    });
  }

  /** The one way a run is accepted. The caller owns the transaction, because an event is settled in the same one. */
  private enqueueWithinTx(expectedConfigRev: number, source: AuditProgress['source'], asOf: number, tip: string | null): RunResult {
    const { conn, blobs } = this.options;
    const store = this.store.withinTransaction();
    const settings = store.settings();
    if (!settings.enabled) throw new Error('disabled');
    if (settings.configRev !== expectedConfigRev) throw new Error('stale_config');
    const { progress: before, staging, current } = store.run();
    if (before && this.joins(before, tip, current)) {
      // The run under way already pinned an older commit, so the newer one gets its own run afterwards.
      if (source === 'milestone' && !resting(before.state) && before.commitSha && before.commitSha !== tip) store.setFollowUp(true);
      return { runId: before.runId, state: before.state, joined: true };
    }
    if (before?.state === 'paused') showReview(conn, store.amend(before.runId, { state: 'superseded', canResume: false }), () => this.counts(asOf), asOf, blobs);
    if (staging) store.discard(staging);
    const runId = `audit-${randomUUID()}`;
    const progress: AuditProgress = {
      runId, rev: 1, source, state: 'queued', startedAt: asOf, commitSha: null, checkedAreas: 0, totalAreas: null, checkedFiles: 0, totalFiles: null,
      completedChunks: 0, remainingChunks: null, starts: 0, inputBytes: 0, outputBytes: 0, interval: NEW_INTERVAL,
      usage: null, route: null, reason: null, message: null, canResume: false, mayHaveSpent: false,
    };
    store.begin(runId, 'queued');
    store.checkpoint(progress, null);
    store.setUnconfirmed(null);
    store.setFollowUp(false);
    openReview(conn, progress, source === 'manual', asOf);
    showReview(conn, progress, () => this.counts(asOf), asOf, blobs);
    return { runId, state: progress.state, joined: false };
  }

  /** One run at a time: a request joins the run under way, or the paused one that still answers it. */
  private joins(before: AuditProgress, tip: string | null, current: string | null) {
    return !resting(before.state) || (before.state === 'paused' && before.canResume && this.sameInput(before, tip, current));
  }

  /** A paused run still answers for this commit and owner list, so it is resumed instead of paid for again. */
  private sameInput(paused: AuditProgress, tip: string | null, current: string | null) {
    if (paused.commitSha && paused.commitSha !== tip) return false;
    const { published } = this.store.withinTransaction().head(this.now());
    return paused.runId !== current || published?.ownersRev === readOwnersMeta(this.options.conn).ownersRev;
  }

  private counts(asOf: number) {
    const { published, issues } = this.store.withinTransaction().head(asOf);
    return breakdown(issues, published);
  }

  /** Save-time hook: refresh the cards, and start the follow-up once a finished run leaves the way clear. */
  private saved(progress: AuditProgress) {
    const at = this.now();
    showReview(this.options.conn, progress, () => this.counts(at), at, this.options.blobs);
    // A run the owner stopped stays theirs to resume. One that ended by itself makes way for the newer commit.
    if (!resting(progress.state) || progress.reason === 'stopped' || (progress.state === 'paused' && !progress.reason)) return;
    const store = this.store.withinTransaction();
    const settings = store.settings();
    if (!store.run().followUp || !settings.enabled || !settings.afterMilestone) return;
    this.enqueueWithinTx(settings.configRev, 'milestone', at, null);
  }

  private control(runId: string, expectedRev: number): AuditProgress {
    const { progress } = this.store.run();
    if (!progress || progress.runId !== runId || progress.rev !== expectedRev) throw new Error('stale_run');
    return progress;
  }

  private controlRun(op: 'pause' | 'cancel', runId: string, expectedRev: number): RunResult {
    const { conn } = this.options;
    const before = this.control(runId, expectedRev);
    if (before.state === 'complete' || before.state === 'failed' || before.state === 'superseded') throw new Error('stale_run');
    const rev = before.rev + 1;
    const reason = op === 'cancel' ? 'stopped' as const : null;
    if (this.active?.runId === runId) {
      const next = this.store.amend(runId, { rev, state: 'pausing' });
      // Pause lets the open request finish. Stop ends it now.
      this.active[op === 'pause' ? 'pause' : 'stop'].abort();
      return { runId, state: next.state, joined: false };
    }
    const next = conn.transaction(() => {
      const paused = this.store.withinTransaction().amend(runId, { rev, state: 'paused', reason, canResume: true });
      this.saved(paused);
      return paused;
    });
    return { runId, state: next.state, joined: false };
  }

  /** The owner's agreement to continue: a fresh allowance and, if a request was cut off, permission to repeat that one. */
  private resumeRun(runId: string, expectedRev: number, asOf: number): RunResult {
    const { conn, blobs } = this.options;
    const before = this.control(runId, expectedRev);
    if (before.state !== 'paused' || !before.canResume) throw new Error('stale_run');
    if (!this.store.settings().enabled) throw new Error('disabled');
    conn.transaction(() => {
      const store = this.store.withinTransaction();
      const next = store.amend(runId, { rev: before.rev + 1, state: 'queued', reason: null, message: null, canResume: false, interval: NEW_INTERVAL });
      openReview(conn, next, true, asOf);
      showReview(conn, next, () => this.counts(asOf), asOf, blobs);
    });
    this.launch();
    return { runId, state: 'queued', joined: false };
  }

  /** Start the committed queued run, if there is one and nothing else is running. */
  private launch(): void {
    if (this.active || !this.started || this.closing) return;
    const { progress } = this.store.run();
    if (progress?.state !== 'queued' || !this.store.settings().enabled) return;
    const active = { runId: progress.runId, stop: new AbortController(), pause: new AbortController(), done: Promise.resolve() };
    this.active = active;
    active.done = this.execute(active).then(() => true, (error: unknown) => {
      console.error('relay-engine: System Architecture run failed to settle:', error);
      return false;
    }).then(settled => {
      this.active = null;
      if (settled) this.launch();
    });
  }

  private async execute({ runId, stop, pause }: NonNullable<ArchitectureService['active']>) {
    await runAudit({ ...this.options, store: this.store, now: this.now, closing: () => this.closing, saved: progress => this.saved(progress) },
      runId, stop.signal, pause.signal);
    // Remove replaced maps a page at a time, so the database can answer other work in between.
    for (let old = this.store.stale(); old && !this.closing; old = this.store.stale()) {
      while (!this.closing && Number(this.store.prune(old)) > 0) await yieldTurn();
    }
  }

  /** Subscribes only to `milestone.target_reached` (`audit:milestone_completed`). */
  auditSubscription(_event: AuditEvent): Subscription {
    return {
      revision: (destination) => {
        if (destination !== 'architecture') return null;
        const settings = this.store.settings();
        return settings.enabled && settings.afterMilestone ? settings.configRev : null;
      },
      prepare: async ({ fact, signal }) => {
        const { target } = fact.payload;
        if (typeof target !== 'string' || !target.trim()) return 'dead';
        const tip = await this.tip();
        return () => {
          if (signal.aborted || this.closing) return 'skipped';
          const settings = this.store.settings();
          if (!settings.enabled || !settings.afterMilestone) return 'skipped';
          if (target.trim() !== readTargetBranch(this.options.conn)) return 'skipped';
          this.enqueueWithinTx(settings.configRev, 'milestone', this.now(), tip);
          // The dispatcher commits after this returns. A run must never start from work that could still be rolled back.
          queueMicrotask(() => this.launch());
          return 'delivered';
        };
      },
    };
  }

  /** Settles what a stopped engine left behind. Free work continues by itself. Work that may have cost something asks first. */
  recover(): void {
    const { conn } = this.options;
    const { progress } = this.store.run();
    const queued = conn.transaction(() => {
      const store = this.store.withinTransaction();
      const cut = store.settleAttempt();
      if (!progress || resting(progress.state)) return null;
      if (!cut && progress.state !== 'pausing') return store.amend(progress.runId, { state: 'queued' }).runId;
      store.amend(progress.runId, {
        rev: progress.rev + 1, state: 'paused', reason: cut ? 'interrupted' : 'stopped', canResume: true, mayHaveSpent: progress.mayHaveSpent || !!cut,
        message: 'The engine restarted while this review ran. Resume to continue.',
      });
      return null;
    });
    settleInterruptedReviews(conn, queued, this.now());
  }

  /** Called once the host has sent its settings and models. Starts a queued run, and does nothing when there is none. */
  start(): void {
    this.started = true;
    this.launch();
  }

  /** Live progress for Lead Chat's work rail, or null when nothing is running. */
  railState(): NonNullable<Extract<ViewPatch['view'], { name: 'workRail' }>['value']['architecture']> | null {
    const { progress } = this.store.run();
    if (!progress) return null;
    const { state } = progress;
    if (resting(state)) return null;
    const label = progress.totalAreas === null ? 'Finding areas…' : `Checking ${progress.checkedAreas} of ${progress.totalAreas} areas`;
    return {
      runId: progress.runId,
      state,
      label,
      checkedAreas: progress.checkedAreas,
      totalAreas: progress.totalAreas,
      checkedFiles: progress.checkedFiles,
      totalFiles: progress.totalFiles,
      startedAt: progress.startedAt,
      sessionId: null,
      ...(progress.route ? { runner: progress.route.runner, model: progress.route.model } : {}),
    };
  }

  /** Due now while accepted work still has to run, so a sleeping engine is woken for it. There is no timed schedule. */
  nextScheduleAt(): number | null {
    const { progress } = this.store.run();
    if (!progress || resting(progress.state) || progress.state === 'pausing' || !this.store.settings().enabled) return null;
    return this.now();
  }

  /** Stops new runs and ends the one under way. Call before other writers drain, then `close()` once they have. */
  fence(): void {
    this.closing = true;
    this.active?.stop.abort();
  }

  /** Waits until the run under way has saved where it stopped, so the database can close. */
  async close(): Promise<void> {
    this.fence();
    await this.active?.done;
  }
}

/** Refusals travel by reason, so a screen or Lead can say what changed and what to do next. */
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
