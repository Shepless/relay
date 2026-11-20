import type { Check, Loop, Run } from '../../shared/contracts/orchestration';
import type { SliceCheck, SliceEvent, SliceRecord, SliceState, SliceView } from '../../shared/contracts/slices';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore, RunLanding } from '../store/OrchestrationStore';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';

const COLUMNS = `id, project, spec_path AS specPath, state, reason, run_id AS runId, merge_commit AS mergeCommit, merged_into AS mergedInto,
  merged_at AS mergedAt, created_at AS createdAt, updated_at AS updatedAt`;

/** How long a slice's chat may take to start its build before a quiet chat means it never will. */
const STARTING_MS = 3 * 60_000;

const norm = (specPath: string) => specPath.replace(/\\/g, '/');
const plain = (text: string) => {
  const trimmed = text.trim().replace(/\.$/, '');
  return trimmed ? trimmed.charAt(0).toLowerCase() + trimmed.slice(1) : trimmed;
};

export interface SliceRecordsDeps {
  core: StoreCore;
  store: OrchestrationStore;
  journal: JournalStore;
  log: RuntimeLog;
  /** Merges an approved job's work (see Runtime.land): the engine's own next step, never a screen's. */
  land(runId: string): Promise<unknown>;
  /** The job's own worktree still holds its work. */
  holdsWork(runId: string): boolean;
  /** The chat, or an agent it handed work to, is still working. */
  chatBusy(sessionId: string): boolean;
  /** Approved work is merged by itself (the default). Off: it waits, and says so. */
  autoMerge(): boolean;
  /** An earlier build of a slice that is now merged from a newer one: its unmerged copy is removed. */
  supersede(project: string, specPath: string, keepRunId: string): void;
  /** A slice has just become done, or failed: its one line is said in its chat and its receipt written. */
  ended?(record: SliceRecord): void;
}

/**
 * The slices of a roadmap, one record each: the only truth about where a slice is. A record is kept
 * in step with the engine's own durable facts (its job, its review loop, how merging went), and this
 * is also what moves an approved slice on to merging: by itself, at once, and again after a restart,
 * so approved work is never left waiting for a screen to notice it.
 *
 *   building → checking → reviewing → merging → done        (done = merged, nothing else)
 *        any of them → failed, with one reason  (retried: merged again, or built again)
 */
export class SliceRecords {
  /** Jobs whose merge was started here and has not yet ended. */
  private readonly merging = new Set<string>();
  /** Approvals whose merge was tried here (by the approved loop): each is tried once by itself, again only when asked or after a restart. A later approval of the same job is a new try. */
  private readonly tried = new Set<string>();
  private soon: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopListening: (() => void) | undefined;
  private stopped = true;

  constructor(private readonly deps: SliceRecordsDeps) {}

  /** Keeps the records in step from now on: whenever the engine records something about a job, and every half minute. */
  start(): void {
    this.stopped = false;
    this.stopListening = this.deps.core.onChange((event) => {
      if (event.table === 'runs' && event.op === 'insert') {
        const run = this.deps.store.getRun(event.id);
        if (run?.specPath) {
          this.attach(run);
        }
      }
      if (event.table === 'runs' || event.table === 'loops' || event.table === 'checks' || event.table === 'dispatches' || event.table === 'tasks' || event.table === 'reviews') {
        this.soon ??= setTimeout(() => ((this.soon = undefined), this.sync()), 150);
        this.soon.unref?.();
      }
    });
    this.timer = setInterval(() => this.sync(), 30_000);
    this.timer.unref?.();
    this.sync();
  }

  stop(): void {
    this.stopped = true;
    this.stopListening?.();
    clearTimeout(this.soon);
    clearInterval(this.timer);
    this.soon = this.timer = this.stopListening = undefined;
  }

  get(project: string, specPath: string): SliceRecord | undefined {
    return this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? AND spec_path = ?`, project, norm(specPath));
  }

  list(project: string): SliceRecord[] {
    return this.deps.core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? ORDER BY created_at, rowid`, project);
  }

  ofRun(runId: string): SliceRecord | undefined {
    return this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE run_id = ?`, runId);
  }

  /** What happened to a slice and when, oldest first. */
  history(project: string, specPath: string): SliceEvent[] {
    const record = this.get(project, specPath);
    return record
      ? this.deps.core.all<SliceEvent>('SELECT seq, slice_id AS sliceId, run_id AS runId, at, kind, state, text FROM slice_events WHERE slice_id = ? ORDER BY seq', record.id)
      : [];
  }

  /** Where each check of a slice stands, as last ruled, in the order of its plan. */
  checks(project: string, specPath: string): SliceCheck[] {
    const record = this.get(project, specPath);
    const rows = record ? this.deps.core.all<Omit<SliceCheck, 'evidence'> & { evidence: string }>('SELECT check_id AS checkId, n, status, reason, evidence, spec, ruled_by AS ruledBy, ruled_at AS ruledAt FROM slice_checks WHERE slice_id = ? ORDER BY n', record.id) : [];
    return rows.map((row) => ({ ...row, evidence: JSON.parse(row.evidence) as string[] }));
  }

  /** The tasks of a slice's plan its builder has ticked as done, by their number in the plan's list. */
  tasksDone(project: string, specPath: string): number[] {
    const record = this.get(project, specPath);
    return record ? this.deps.core.all<{ n: number }>('SELECT n FROM slice_tasks WHERE slice_id = ? ORDER BY n', record.id).map((row) => row.n) : [];
  }

  /** A builder ticked a task of its slice's plan. False when the job is not a slice's. */
  taskDone(runId: string, n: number, by: string): boolean {
    const record = this.ofRun(runId);
    if (!record) {
      return false;
    }
    const { core } = this.deps;
    core.run('INSERT OR IGNORE INTO slice_tasks (slice_id, n, done_by, done_at) VALUES (?, ?, ?, ?)', record.id, n, by, core.clock.now());
    core.emit({ table: 'slices', op: 'update', id: record.id, runId });
    return true;
  }

  /**
   * A job's checks were ruled on (after a round of reviews, or when its build was approved): each check
   * now stands as this ruling says, by its id. Checks the ruling does not name are left as they were.
   */
  ruled(runId: string, ruling: { spec: string; verifier: string; results: { n: number; status: string; reason?: string; evidence: string[] }[] }, idOf: (n: number) => string): void {
    const record = this.ofRun(runId);
    if (!record || this.stopped) {
      return;
    }
    const { core } = this.deps;
    const now = core.clock.now();
    for (const row of ruling.results) {
      core.run(
        `INSERT INTO slice_checks (slice_id, check_id, n, status, reason, evidence, spec, run_id, ruled_by, ruled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (slice_id, check_id) DO UPDATE SET n = excluded.n, status = excluded.status, reason = excluded.reason, evidence = excluded.evidence, spec = excluded.spec, run_id = excluded.run_id, ruled_by = excluded.ruled_by, ruled_at = excluded.ruled_at`,
        record.id, idOf(row.n), row.n, row.status, row.reason ?? null, JSON.stringify(row.evidence), ruling.spec, runId, ruling.verifier, now,
      );
    }
    core.emit({ table: 'slices', op: 'update', id: record.id, runId });
  }

  /** A clash between a job's work and work merged before it was settled by its builder, or could not be. */
  clashed(runId: string, files: string[], settled: boolean): void {
    const record = this.ofRun(runId);
    if (!record || this.stopped) {
      return;
    }
    const named = `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`;
    this.note(record, 'clash', null, settled ? `a clash in ${named} was settled by its builder` : `a clash in ${named} could not be settled`);
    this.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
  }

  /** A job for a slice's spec has begun: the slice is being built by it (built again, when it was built before). */
  attach(run: Run): SliceRecord | undefined {
    const { core, journal } = this.deps;
    const project = journal.getSession(run.coordinatorSessionId)?.cwd;
    if (!run.specPath || !project) {
      return undefined;
    }
    const specPath = norm(run.specPath);
    const now = core.clock.now();
    const existing = this.get(project, specPath);
    if (existing?.runId === run.id) {
      return existing;
    }
    if (existing) {
      // (built again: what was ruled of its checks was ruled of other code)
      core.run('DELETE FROM slice_checks WHERE slice_id = ?', existing.id);
      core.run('DELETE FROM slice_tasks WHERE slice_id = ?', existing.id);
      core.run('UPDATE slices SET run_id = ?, state = ?, reason = NULL, updated_at = ? WHERE id = ?', run.id, 'building', now, existing.id);
    } else {
      core.run('INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', core.ids.next(), project, specPath, 'building', run.id, now, now);
    }
    const record = this.get(project, specPath) as SliceRecord;
    this.note(record, 'state', 'building', existing ? 'built again' : '');
    core.emit({ table: 'slices', op: existing ? 'update' : 'insert', id: record.id, runId: run.id });
    this.deps.log.info('slice.building', { sliceId: record.id, runId: run.id, again: !!existing });
    return record;
  }

  /**
   * Brings every slice that is not done in step with what the engine knows of its job, and moves an
   * approved one on to merging. Safe to call at any time, any number of times.
   */
  sync(): void {
    if (this.stopped) {
      return;
    }
    const { core, store } = this.deps;
    // A second build of a slice that is done, still at work when the first was merged, is cleared away once it has come to rest
    for (const done of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state = 'done' AND run_id IS NOT NULL AND updated_at > ?`, core.clock.now() - 7 * 24 * 60 * 60_000)) {
      this.deps.supersede(done.project, done.specPath, done.runId as string);
    }
    for (const record of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state != 'done' AND run_id IS NOT NULL`)) {
      const runId = record.runId as string;
      const next = this.where(record);
      if (next.state !== record.state || next.reason !== record.reason) {
        this.set(record, next.state, next.reason);
      }
      // Approved, with its work waiting in its worktree: merged now, by the engine
      const approval = this.loopOf(runId)?.id ?? runId;
      if (next.state === 'merging' && !this.merging.has(runId) && !this.tried.has(approval) && store.landingOf(runId)?.state !== 'adding' && this.deps.autoMerge()) {
        this.merging.add(runId);
        this.tried.add(approval);
        this.deps.log.info('slice.merging', { sliceId: record.id, runId });
        void this.deps
          .land(runId)
          .catch(() => this.deps.log.warn('slice.merge_failed', { sliceId: record.id, runId }))
          .finally(() => {
            this.merging.delete(runId);
            this.sync();
          });
      }
    }
  }

  /** How merging a job's work went (said by Runtime.land, whoever asked for it): a merged slice records its commit. */
  landed(runId: string, result: { state: string; commit?: string; into?: string }): void {
    const record = this.ofRun(runId);
    if (!record) {
      return;
    }
    if (this.stopped) {
      return;
    }
    if ((result.state === 'added' || result.state === 'nothing') && this.deps.store.landedAt(runId) !== null) {
      this.deps.core.run('UPDATE slices SET merge_commit = ?, merged_into = ?, merged_at = ? WHERE id = ?', result.commit ?? null, result.into ?? null, this.deps.store.landedAt(runId), record.id);
    } else if (this.deps.store.landingOf(runId) === null) {
      // Not merged, and nothing recorded against it (an agent was still at work in its worktree): tried again, later
      this.tried.delete(this.loopOf(runId)?.id ?? runId);
      return;
    }
    this.sync();
  }

  /**
   * Retry of a failed slice. One whose work is approved and still in its worktree is merged again
   * ('merge'); anything else has to be built again, which is the caller's to start ('build').
   */
  retry(project: string, specPath: string): 'merge' | 'build' | undefined {
    const record = this.get(project, specPath);
    if (!record || record.state !== 'failed') {
      return undefined;
    }
    if (this.retryOf(record) !== 'merge' || !record.runId) {
      return 'build';
    }
    this.note(record, 'retry', null, 'merging it was tried again');
    this.deps.store.setLanding(record.runId, null);
    this.tried.delete(this.loopOf(record.runId)?.id ?? record.runId);
    this.sync();
    return 'merge';
  }

  /** A record as a screen shows it. */
  view(record: SliceRecord): SliceView {
    const { store } = this.deps;
    const loop = record.runId ? this.loopOf(record.runId) : undefined;
    const phase = (loop?.config.progress as { phase?: string } | undefined)?.phase;
    const check = record.runId ? store.listChecks(record.runId).at(-1) : undefined;
    const detail =
      record.state === 'building'
        ? loop
          ? loop.round > 1
            ? `try ${loop.round} of ${loop.maxRounds}`
            : ''
          : 'starting'
        : record.state === 'checking'
          ? 'tests running'
          : record.state === 'reviewing'
            ? phase === 'accept'
              ? 'approved, ruling on its checks'
              : check?.state === 'passed'
                ? 'tests passed, the reviewers are reading the code'
                : 'the reviewers are reading the code'
          : record.state === 'merging'
            ? record.runId && store.landingOf(record.runId)?.state === 'adding'
              ? (store.landingOf(record.runId)?.text ?? '')
              : this.deps.autoMerge()
                ? ''
                : 'waiting for you: merging by itself is turned off'
            : record.state === 'done'
              ? record.mergeCommit
                ? `merged into ${record.mergedInto ?? 'your branch'} as ${record.mergeCommit}`
                : 'merged'
              : '';
    return { ...record, detail, tries: loop ? { n: loop.round, of: loop.maxRounds } : null, retry: record.state === 'failed' ? this.retryOf(record) : null };
  }

  private note(record: SliceRecord, kind: SliceEvent['kind'], state: SliceState | null, text: string): void {
    const { core } = this.deps;
    core.run('INSERT INTO slice_events (slice_id, run_id, at, kind, state, text) VALUES (?, ?, ?, ?, ?, ?)', record.id, record.runId, core.clock.now(), kind, state, text);
  }

  private retryOf(record: SliceRecord): 'merge' | 'build' {
    return record.runId && this.loopOf(record.runId)?.state === 'approved' && this.deps.holdsWork(record.runId) ? 'merge' : 'build';
  }

  private loopOf(runId: string): Loop | undefined {
    return this.deps.store
      .listLoops(runId)
      .filter((loop) => loop.kind === 'review_loop')
      .at(-1);
  }

  /** Where a slice is, worked out from the engine's own facts about its job. */
  private where(record: SliceRecord): { state: SliceState; reason: string | null } {
    const { store, core } = this.deps;
    const runId = record.runId as string;
    const run = store.getRun(runId);
    const failed = (reason: string) => ({ state: 'failed' as const, reason });
    if (!run) {
      return failed('its job was deleted before it was merged');
    }
    if (store.landedAt(runId) !== null) {
      return { state: 'done', reason: null };
    }
    const loop = this.loopOf(runId);
    if (!loop) {
      if (run.state !== 'active') {
        return failed(run.state === 'stopped' ? 'it was stopped before it was built' : 'its job ended before it was built');
      }
      const quiet = !this.deps.chatBusy(run.coordinatorSessionId) && core.clock.now() - run.createdAt > STARTING_MS;
      return quiet ? failed('its chat ended without building it') : { state: 'building', reason: null };
    }
    if (loop.state === 'running') {
      const phase = (loop.config.progress as { phase?: string } | undefined)?.phase;
      // (its tests are run first; then its reviewers read the code, and what done means is ruled on)
      return { state: !phase || phase === 'build' ? 'building' : phase === 'check' ? 'checking' : 'reviewing', reason: null };
    }
    if (loop.state !== 'approved') {
      return failed(whyNotApproved(loop, store.listChecks(runId).at(-1)));
    }
    const landing = store.landingOf(runId);
    if (landing && landing.state !== 'adding') {
      return failed(whyNotMerged(landing));
    }
    if (!landing && !this.deps.holdsWork(runId)) {
      // (built in the project's own folder, with no worktree of its own: there is nothing to merge)
      return run.worktreeId ? failed('its worktree was removed before its work was merged') : { state: 'done', reason: null };
    }
    return { state: 'merging', reason: null };
  }

  private set(record: SliceRecord, state: SliceState, reason: string | null): void {
    const { core } = this.deps;
    core.run('UPDATE slices SET state = ?, reason = ?, updated_at = ? WHERE id = ?', state, reason, core.clock.now(), record.id);
    if (state !== record.state) {
      // (its tests ran and passed faster than this looked: the step is in its history all the same)
      if (record.state === 'building' && state === 'reviewing' && record.runId && this.deps.store.listChecks(record.runId).length) {
        this.note(record, 'state', 'checking', '');
      }
      const now = this.get(record.project, record.specPath) as SliceRecord;
      const merged = state === 'done' && now.mergeCommit ? `merged into ${now.mergedInto ?? 'your branch'} as ${now.mergeCommit}` : '';
      this.note(record, 'state', state, reason ?? merged);
    }
    core.emit({ table: 'slices', op: 'update', id: record.id, ...(record.runId ? { runId: record.runId } : {}) });
    this.deps.log.info('slice.state', { sliceId: record.id, runId: record.runId, from: record.state, to: state, ...(reason ? { reason } : {}) });
    if (state === 'done' && record.runId) {
      this.deps.supersede(record.project, record.specPath, record.runId);
    }
    if (state === 'done' || state === 'failed') {
      // (as it stands now: with its merge, when it has one)
      this.deps.ended?.(this.get(record.project, record.specPath) as SliceRecord);
    }
  }
}

/** Why a slice's build and review did not end approved, in a line. */
function whyNotApproved(loop: Loop, check: Check | undefined): string {
  const tries = `${loop.round} ${loop.round === 1 ? 'try' : 'tries'}`;
  switch (loop.endedReason) {
    case 'rounds':
      return check && check.state !== 'passed' ? `the tests still fail after ${tries} (${check.command})` : `the reviewers still ask for changes after ${tries}`;
    case 'unchanged':
      return 'its builder changed nothing when asked to fix it';
    case 'check_refused':
      return 'the tests were not allowed to run';
    case 'no_verdict':
      return 'a reviewer gave no verdict';
    case 'builder_failed':
      return 'its builder could not finish it';
    case 'builder_not_started':
      return 'its builder could not be started';
    case 'internal_error':
      return 'Relay hit an error while building it';
  }
  if (loop.endedReason?.startsWith('builder_')) {
    return 'its builder stopped before finishing it';
  }
  return loop.state === 'stopped' ? 'it was stopped' : loop.state === 'interrupted' ? 'it was cut off when the window closed' : loop.state === 'failed' ? 'it could not be built' : 'it still needs changes';
}

/** Why an approved slice's work was not merged, in a line. */
function whyNotMerged(landing: RunLanding): string {
  const files = `${landing.files.slice(0, 3).join(', ')}${landing.files.length > 3 ? ` and ${landing.files.length - 3} more` : ''}`;
  switch (landing.state) {
    case 'clash':
      return `it clashes with work merged before it, in ${files}`;
    case 'tests_failed':
      return 'the tests fail once it is combined with what was merged before it';
    case 'in_the_way':
      return `commit first: your uncommitted changes to ${files} are in the way`;
    case 'refused':
      return 'the tests were not allowed to run on the combined work';
    default:
      return plain(landing.text) || 'it could not be merged';
  }
}
