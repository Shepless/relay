// One System Architecture run: scan the pinned commit, publish its map, then review it question by question.
import type { AuditProgress, EngineeringStandard } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { branchTip } from '../git/git';
import { readProjectContext } from '../files/context';
import { ReviewJournal } from './audit-journal';
import { Planner, planRecords } from './audit-plan';
import { coverageOf, digestOf, mapRecords, summaryOf, visitFiles } from './audit-publish';
import type { AuditStore } from './audit-store';
import { buildGraph } from './graph';
import { scanInventory } from './inventory';
import { reviewChunks } from './reviewer';

type Review = Parameters<typeof reviewChunks>[0];

export interface AuditRunOptions extends Pick<Review, 'snapshots' | 'strictLease' | 'spawn' | 'onTurnUsage' | 'onAuthFailed'> {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly store: AuditStore;
  /** The engine's own folder for this project, where isolated sessions keep their private files. */
  readonly projectDir: string;
  readonly repoDir: string;
  readonly recordsDir: string;
  readonly readHost: Parameters<typeof readProjectContext>[1];
  /** The scanner bundle, when it is not beside the engine. */
  readonly workerUrl?: URL;
  readonly now: () => number;
  readonly closing: () => boolean;
  /** Runs inside the transaction that saved this progress. */
  readonly saved: (progress: AuditProgress) => void;
}

type Standards = { readonly host: readonly EngineeringStandard[]; readonly project: readonly EngineeringStandard[] };
type Failure = NonNullable<AuditProgress['reason']>;
class RunFailure extends Error {
  constructor(readonly reason: Failure, message: string, cause?: unknown) { super(message, { cause }); }
}

/** Every saved secret, so none is ever quoted on the map or sent for review. */
function secretValues(options: AuditRunOptions) {
  const { secrets = {} } = options.snapshots();
  return [...new Set(Object.values(secrets).flatMap(group => Object.values(group)).filter(Boolean))];
}

function amend(options: AuditRunOptions, runId: string, patch: Partial<AuditProgress>) {
  options.conn.transaction(() => { options.saved(options.store.withinTransaction().amend(runId, patch)); });
}

function targetBranch(conn: SqlConnection) {
  const row = conn.prepare('SELECT target_branch AS branch FROM project_settings WHERE id = 1').get();
  return typeof row?.branch === 'string' && row.branch.trim() ? row.branch.trim() : 'main';
}

/** Replaces the stored rows of an earlier, unpublished attempt and publishes a complete map, or nothing. */
async function publishMap(options: AuditRunOptions, runId: string, signal: AbortSignal): Promise<void> {
  const { conn, store, repoDir, recordsDir, now } = options;
  const branch = targetBranch(conn);
  const pin = await branchTip(repoDir, branch, signal).catch((cause: unknown) => {
    signal.throwIfAborted();
    throw new RunFailure('target_unavailable', `Relay could not read the ${branch} branch.`, cause);
  });
  const context = await readProjectContext(conn, options.readHost, recordsDir);
  const digest = digestOf('audit-v1', pin, context.owners.rev, context.docs.digest);
  while (!store.restart(runId, digest)) signal.throwIfAborted();
  amend(options, runId, { state: 'scanning', commitSha: pin, checkedFiles: 0, totalFiles: null });
  const owners = context.owners.configured ? context.owners.rows : null;
  const inventory = await scanInventory({ repo: repoDir, pin, owners, recordsDir, signal, ...(options.workerUrl && { workerUrl: options.workerUrl }) })
    .catch((cause: unknown) => {
      signal.throwIfAborted();
      throw new RunFailure('inventory_incomplete', 'Relay could not read every file in the saved commit.', cause);
    });
  try {
    const totalFiles = inventory.files.size;
    amend(options, runId, { state: 'planning', checkedFiles: totalFiles - inventory.gaps.length, totalFiles });
    const graph = buildGraph(inventory);
    const planner = new Planner(graph, inventory, secretValues(options));
    let rank = await store.stageAll(runId, mapRecords(graph, inventory), signal);
    await visitFiles(repoDir, inventory.files.values(), signal, async (file, text) => {
      rank = await store.stageAll(runId, planner.visit(file, text), signal, rank);
    });
    const plan = await planner.plan(recordsDir);
    for (const [id, explanation] of plan.notes) store.annotate(runId, { type: 'concern', id }, { explanation });
    rank = await store.stageAll(runId, planner.hiddenRecords(), signal, rank);
    await store.stageAll(runId, planRecords(plan), signal, rank);
    signal.throwIfAborted();
    conn.transaction(() => {
      const tx = store.withinTransaction();
      tx.publish(runId, digest, summaryOf(graph), { branch, commitSha: pin, scannedAt: now(), ownersRev: context.owners.rev,
        boundaryBreaks: graph.boundaryBreaks, uncoveredFolders: graph.uncoveredFolders, coverage: coverageOf(graph, inventory) });
      options.saved(tx.amend(runId, { state: 'reviewing', totalAreas: plan.areas.length, remainingChunks: plan.ranges }));
    });
  } finally {
    inventory.close();
  }
}

async function reviewMap(options: AuditRunOptions, runId: string, stop: AbortSignal, pause: AbortSignal) {
  const { conn, store, now } = options;
  const context = await readProjectContext(conn, options.readHost, options.recordsDir);
  const standards: Standards = { host: context.host.rows, project: context.project.rows };
  const { published } = store.head(now());
  const { unconfirmed } = store.run();
  // The rail says reviewing from here on, also for a run that was resumed.
  amend(options, runId, { state: 'reviewing' });
  const journal = new ReviewJournal({ conn, store, runId, commitSha: published!.commitSha, branch: published!.branch, ownersRev: published!.ownersRev,
    repoDir: options.repoDir, recordsDir: options.recordsDir, standards, sources: options.snapshots, secrets: secretValues(options), signal: stop,
    now, closing: options.closing, saved: options.saved });
  const { conn: _conn, store: _store, repoDir: _repo, recordsDir: _records, readHost: _host, workerUrl: _worker, closing: _closing, saved: _saved, ...session } = options;
  return reviewChunks({ ...session, conn, journal, stop, pause, verify: (_range, answer) => journal.verify(answer),
    ...(unconfirmed && { confirmedAttempt: unconfirmed.sessionId }) });
}

/** Leaves the run complete, paused, failed or, when the engine is closing, queued for the next start. */
export async function runAudit(options: AuditRunOptions, runId: string, stop: AbortSignal, pause: AbortSignal): Promise<void> {
  const { conn, store } = options;
  const halt = AbortSignal.any([stop, pause]);
  try {
    if (store.run().staging === runId) await publishMap(options, runId, halt);
    const status = await reviewMap(options, runId, stop, pause);
    if (status.canResume || status.reason) return; // The journal saved why it paused.
    while (!store.foldChunk());
    amend(options, runId, { state: 'complete', reason: null, message: null, canResume: false, mayHaveSpent: false });
  } catch (error) {
    conn.transaction(() => { options.saved(settle(options, runId, stop, halt, error)); });
  }
}

function settle(options: AuditRunOptions, runId: string, stop: AbortSignal, halt: AbortSignal, error: unknown): AuditProgress {
  const tx = options.store.withinTransaction();
  tx.settleAttempt();
  const { progress, staging } = tx.run();
  const rev = progress!.rev + 1;
  if (halt.aborted) {
    // Scanning costs nothing, so a closing engine simply starts it again next time.
    if (options.closing()) return tx.amend(runId, { state: 'queued', reason: null, message: null });
    return tx.amend(runId, { state: 'paused', rev, reason: stop.aborted ? 'stopped' : null, message: null, canResume: true });
  }
  console.error('relay-engine: System Architecture run:', error);
  const reason = error instanceof RunFailure ? error.reason : 'storage_error';
  const message = error instanceof RunFailure ? error.message : 'Relay could not finish this review.';
  // A published map stays, and its review can be resumed. A run without one has nothing to resume.
  return staging === runId ? tx.amend(runId, { state: 'failed', rev, reason, message, canResume: false })
    : tx.amend(runId, { state: 'paused', rev, reason, message, canResume: true });
}
