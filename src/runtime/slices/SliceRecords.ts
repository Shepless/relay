import type { Check, Loop, Run } from '../../shared/contracts/orchestration';
import type { Failure, SentBack, SliceCheck, SliceEvent, SliceEvidence, SliceRecord, SliceRevision, SliceState, SliceTokens, SliceView, TokenSum } from '../../shared/contracts/slices';
import { liveStep } from '../board/activity';
import { sliceProgress } from '../board/progress';
import { workChat } from '../board/workChat';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore, RunLanding } from '../store/OrchestrationStore';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';

const COLUMNS = `id, project, spec_path AS specPath, state, reason, run_id AS runId, merge_commit AS mergeCommit, merged_into AS mergedInto,
  merged_at AS mergedAt, created_at AS createdAt, updated_at AS updatedAt, stamp, tier, does_now AS doesNow`;

/** How long a slice's chat may take to start its build before a quiet chat means it never will. */
const STARTING_MS = 3 * 60_000;

const norm = (specPath: string) => specPath.replace(/\\/g, '/');
/** A slice marked by hand: as what, why, by whom, and for which of its jobs. */
interface Marked {
  /**
   * stopped: the owner stopped its build. cutoff: Relay restarted part-way through it and could not pick it up
   * again (a failure, not the owner's doing). Like done and not done, each holds for this job only.
   */
  as: 'done' | 'failed' | 'stopped' | 'cutoff';
  reason: string;
  by: string;
  at: number;
  runId: string;
}
const markedLine = (marked: Marked) => `marked ${marked.as === 'done' ? 'done' : 'not done'} by ${marked.by || 'an agent'}: ${marked.reason}`;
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
  /** Approved work is merged by itself: always, in the product (nothing waits for the owner before a merge). Off only where a test drives the merge step by step. */
  autoMerge(): boolean;
  /** An earlier build of a slice that is now merged from a newer one: its unmerged copy is removed. */
  supersede(project: string, specPath: string, keepRunId: string): void;
  /** The commit a job's own copy of the project is at, when it still has one. */
  headOf?(runId: string): Promise<string | undefined>;
  /** A slice has just become done, or failed: its one line is said in its chat and its receipt written. */
  ended?(record: SliceRecord): void;
  /** The pull request a job's work was put up as, in a project that opens pull requests instead of merging (`PullRequests`). */
  pullRequestOf?(runId: string): { number: number | null; url: string | null; state: 'open' | 'merged' | 'closed' } | undefined;
  /**
   * The new core (docs/plans/relay-core.md, rule 2): for a slice whose life is its event list, where it is as these
   * records show it (`shownAs`) and what its view adds, both read from that list. Undefined for any other slice.
   * `waits`: for one held for the baseline, the end of its line (`heldToBuild`, the sentence a waiting slice has).
   */
  /**
   * A slice stopped, put back to Planned, or merged: what its job asked the owner is withdrawn everywhere (nobody
   * needs it answered any more), with `why` said quietly in the chat it was asked in.
   */
  questionsEnd?(record: Pick<SliceRecord, 'specPath'>, why: string): void;
  ofCore?(record: SliceRecord): { state: SliceState; reason: string | null; view: NonNullable<SliceView['core']>; output: string | null; waits?: string; /** Its check is passed: what is left is its merge. */ approved?: boolean } | undefined;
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

  /** Projects live `slice_log` state onto a slice record so every reader sees the same state before `sync()` runs. */
  private project(record: SliceRecord | undefined): SliceRecord | undefined {
    if (!record?.runId) {
      return record;
    }
    const core = this.deps.ofCore?.(record);
    return core && (core.state !== record.state || core.reason !== record.reason) ? { ...record, state: core.state, reason: core.reason } : record;
  }

  /**
   * A slice's record while it stands for a build. One put back to Planned (`putBack`) has none and reads as Planned to
   * every reader, as `list` has it: its stored row (kept for its id and history) is reached only by `attach`, which takes
   * it up again, and `forget`, which deletes it (`raw`).
   */
  get(project: string, specPath: string): SliceRecord | undefined {
    return this.project(this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? AND spec_path = ? AND run_id IS NOT NULL`, project, norm(specPath)));
  }

  /** A slice's stored row, put back to Planned or not: for `attach` and `forget` only. */
  private raw(project: string, specPath: string): SliceRecord | undefined {
    return this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? AND spec_path = ?`, project, norm(specPath));
  }

  /**
   * Forgets a slice the owner deleted: its record and its history go with its plan, so a new slice written later under
   * the same name starts fresh (not failed with the old reason, nor done and never to be built).
   */
  forget(project: string, specPath: string): void {
    const record = this.raw(project, specPath);
    // (its cards end with it, record or none: nothing is left to answer them for)
    this.deps.questionsEnd?.({ specPath: norm(specPath) }, 'the slice was deleted');
    if (!record) {
      return;
    }
    const { core } = this.deps;
    core.transaction(() => {
      for (const table of ['slice_events', 'slice_checks', 'slice_tasks', 'slice_evidence', 'slice_revisions', 'file_changes', 'slice_log']) {
        core.run(`DELETE FROM ${table} WHERE slice_id = ?`, record.id);
      }
      core.run('DELETE FROM slices WHERE id = ?', record.id);
    });
    core.emit({ table: 'slices', op: 'update', id: record.id });
  }

  /** The plan a slice record is for, by the record's id. */
  specOf(sliceId: string): string | undefined {
    return this.deps.core.get<{ specPath: string }>('SELECT spec_path AS specPath FROM slices WHERE id = ?', sliceId)?.specPath;
  }

  /** The project's slices that stand for a build: one put back to Planned (`putBack`) has none, and reads as Planned. */
  list(project: string): SliceRecord[] {
    return this.deps.core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? AND run_id IS NOT NULL ORDER BY created_at, rowid`, project).map((record) => this.project(record) as SliceRecord);
  }

  /**
   * A slice of the new core put back to Planned (`Pipeline.putBack`): its record keeps its id and its history, and no
   * longer stands for a build, so every screen reads it as Planned until it is built again (`attach` takes it up).
   */
  putBack(sliceId: string): void {
    const record = this.byId(sliceId);
    if (!record?.runId) {
      return;
    }
    const { core } = this.deps;
    this.note(record, 'state', null, 'put back to Planned');
    core.run('UPDATE slices SET run_id = NULL, state = ?, reason = NULL, marked_json = NULL, updated_at = ? WHERE id = ?', 'planned', core.clock.now(), record.id);
    core.emit({ table: 'slices', op: 'update', id: record.id });
    this.deps.log.info('slice.put_back', { sliceId: record.id, runId: record.runId });
    this.deps.questionsEnd?.(record, 'the slice was put back to Planned');
  }

  ofRun(runId: string): SliceRecord | undefined {
    return this.project(this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE run_id = ?`, runId));
  }

  /** What happened to a slice and when, oldest first. */
  history(project: string, specPath: string): SliceEvent[] {
    const record = this.get(project, specPath);
    return record
      ? this.deps.core.all<SliceEvent>('SELECT seq, slice_id AS sliceId, run_id AS runId, at, kind, state, text, actor FROM slice_events WHERE slice_id = ? ORDER BY seq', record.id)
      : [];
  }

  /** Where each check of a slice stands, as last ruled, in the order of its plan. */
  checks(project: string, specPath: string): SliceCheck[] {
    const record = this.get(project, specPath);
    const rows = record ? this.deps.core.all<Omit<SliceCheck, 'evidence'> & { evidence: string }>('SELECT check_id AS checkId, n, status, reason, evidence, spec, ruled_by AS ruledBy, ruled_at AS ruledAt, stamp FROM slice_checks WHERE slice_id = ? ORDER BY n', record.id) : [];
    return rows.map((row) => ({ ...row, evidence: JSON.parse(row.evidence) as string[] }));
  }

  /** When the owner first opened a done slice; null while they have not (Part E: its dot on Home). */
  seenAt(sliceId: string): number | null {
    return this.deps.core.get<{ at: number }>('SELECT seen_at AS at FROM delivered_seen WHERE slice_id = ?', sliceId)?.at ?? null;
  }

  /** The owner opened a done slice: its dot on Home clears, for good. False when it is not done. */
  seen(project: string, specPath: string): boolean {
    const record = this.get(project, specPath);
    if (!record || record.state !== 'done') {
      return false;
    }
    const { core } = this.deps;
    if (this.seenAt(record.id) === null) {
      core.run('INSERT OR IGNORE INTO delivered_seen (slice_id, seen_at) VALUES (?, ?)', record.id, core.clock.now());
      core.emit({ table: 'slices', op: 'update', id: record.id });
    }
    return true;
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

  /** How big a check the slice's build gets, as its pipeline decided it (before the build, then after it). False when the job is not a slice's. */
  tiered(runId: string, tier: NonNullable<SliceRecord['tier']>): boolean {
    const record = this.ofRun(runId);
    if (!record || this.stopped) {
      return false;
    }
    if (record.tier !== tier) {
      this.deps.core.run('UPDATE slices SET tier = ? WHERE id = ?', tier, record.id);
      this.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
    }
    return true;
  }

  /**
   * A job's checks were ruled on (after a round of reviews, or when its build was approved): each check
   * now stands as this ruling says, by its id. Checks the ruling does not name are left as they were.
   */
  ruled(runId: string, ruling: { spec: string; verifier: string; results: { n: number; status: string; reason?: string; evidence: string[]; by?: string }[] }, idOf: (n: number) => string, stamp?: string): void {
    const record = this.ofRun(runId);
    if (!record || this.stopped) {
      return;
    }
    const { core } = this.deps;
    const now = core.clock.now();
    if (stamp) {
      core.run('UPDATE slices SET stamp = ? WHERE id = ?', stamp, record.id);
    }
    for (const row of ruling.results) {
      core.run(
        `INSERT INTO slice_checks (slice_id, check_id, n, status, reason, evidence, spec, run_id, ruled_by, ruled_at, stamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (slice_id, check_id) DO UPDATE SET n = excluded.n, status = excluded.status, reason = excluded.reason, evidence = excluded.evidence, spec = excluded.spec, run_id = excluded.run_id, ruled_by = excluded.ruled_by, ruled_at = excluded.ruled_at, stamp = excluded.stamp`,
        record.id, idOf(row.n), row.n, row.status, row.reason ?? null, JSON.stringify(row.evidence), ruling.spec, runId, row.by ?? ruling.verifier, now, stamp ?? null,
      );
      // The ruling is itself evidence for the check, on this code: what the reviewer showed, or why it is not met
      this.keep(record, { checkId: idOf(row.n), kind: 'review', result: row.status === 'met' ? 'passed' : row.status === 'not-met' ? 'failed' : 'unknown', text: row.reason ?? '', files: row.evidence, stamp: stamp ?? null, by: row.by ?? ruling.verifier, source: `ruling:${runId}:${stamp ?? now}:${idOf(row.n)}:${row.by ?? ruling.verifier}` });
    }
    core.emit({ table: 'slices', op: 'update', id: record.id, runId });
  }

  /** The evidence recorded for a slice, oldest first: each says whether it is on the code the slice is at now. */
  evidence(project: string, specPath: string): SliceEvidence[] {
    const record = this.get(project, specPath);
    const rows = record
      ? this.deps.core.all<Omit<SliceEvidence, 'files' | 'current'> & { files: string; phase: string }>('SELECT id, check_id AS checkId, kind, result, text, files, stamp, phase, recorded_by AS by, at FROM slice_evidence WHERE slice_id = ? ORDER BY id', record.id)
      : [];
    // (a test run made while it was being merged is on the code as merged: it counts as now)
    return rows.map(({ phase, ...row }) => ({ ...row, files: JSON.parse(row.files) as string[], current: phase === 'merging' || (!!row.stamp && row.stamp === record?.stamp) }));
  }

  /** A slice's revisions, oldest first: the code put up at one commit each time its build was approved. */
  revisions(project: string, specPath: string): SliceRevision[] {
    const record = this.get(project, specPath);
    const rows = record
      ? this.deps.core.all<{ n: number; commit: string | null; at: number; met: number; total: number; outcome: 'approved' | 'changes' | null; outcomeAt: number | null; outcomeText: string | null }>(
          'SELECT n, commit_id AS "commit", at, met, total, outcome, outcome_at AS outcomeAt, outcome_text AS outcomeText FROM slice_revisions WHERE slice_id = ? ORDER BY n',
          record.id,
        )
      : [];
    return rows.map((row, index) => ({ ...row, current: index === rows.length - 1 }));
  }

  /** The revision the latest approved build-and-review of a slice put up, if it has put one up. */
  private revisionOf(record: SliceRecord): { n: number; outcome: string | null } | undefined {
    const loop = record.runId ? this.loopOf(record.runId) : undefined;
    return loop ? this.deps.core.get<{ n: number; outcome: string | null }>('SELECT n, outcome FROM slice_revisions WHERE slice_id = ? AND (loop_id = ? OR (loop_id IS NULL AND run_id = ? AND at >= ?)) ORDER BY n DESC LIMIT 1', record.id, loop.id, record.runId, loop.endedAt ?? 0) : undefined;
  }

  /**
   * An agent shows something for one check of its slice (a file, a run, what it saw): kept as evidence on
   * the code as it is. It does not by itself make the check met: that is ruled from the review. Returns the
   * evidence's id, or undefined when the job is not a slice's.
   */
  shown(runId: string, input: { checkId: string; result: 'passed' | 'failed'; text: string; files: string[]; by: string }): number | undefined {
    const record = this.ofRun(runId);
    if (!record || this.stopped) {
      return undefined;
    }
    const id = this.keep(record, { ...input, kind: 'shown', stamp: record.stamp ?? null, source: null });
    this.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
    return id;
  }

  /**
   * The covering test of each check proved by tests, passed in Relay's own run on this code (D.3): evidence for its check,
   * recorded by Relay, once for each piece of code.
   */
  covered(runId: string, rows: { checkId: string; text: string; files: string[] }[], stamp: string): void {
    const record = this.ofRun(runId);
    if (!record || this.stopped) {
      return;
    }
    for (const row of rows) {
      this.keep(record, { checkId: row.checkId, kind: 'tests', result: 'passed', text: row.text, files: row.files, stamp, by: 'Relay', source: `covered:${runId}:${stamp}:${row.checkId}` });
    }
    this.deps.core.emit({ table: 'slices', op: 'update', id: record.id, runId });
  }

  /** The code a piece of evidence was recorded on, once it has been worked out. */
  stampEvidence(id: number, stamp: string): void {
    this.deps.core.run('UPDATE slice_evidence SET stamp = ? WHERE id = ?', stamp, id);
  }

  private keep(record: SliceRecord, input: { checkId: string | null; kind: SliceEvidence['kind']; result: SliceEvidence['result']; text: string; files: string[]; stamp: string | null; by: string; source: string | null }): number {
    const { core } = this.deps;
    core.run(
      'INSERT OR IGNORE INTO slice_evidence (slice_id, check_id, kind, result, text, files, stamp, phase, recorded_by, run_id, source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      record.id, input.checkId, input.kind, input.result, input.text, JSON.stringify(input.files), input.stamp, record.state, input.by, record.runId, input.source, core.clock.now(),
    );
    return core.get<{ id: number }>('SELECT max(id) AS id FROM slice_evidence WHERE slice_id = ?', record.id)?.id ?? 0;
  }

  /** Each run of the tests Relay made for a slice's job is evidence for the slice as a whole, on exactly the code it ran on. */
  private testRuns(record: SliceRecord): void {
    const { core, store } = this.deps;
    for (const check of store.listChecks(record.runId as string).filter((candidate) => candidate.state === 'passed' || candidate.state === 'failed' || candidate.state === 'errored')) {
      const counts = check.passCount !== null ? `${check.passCount} passed${check.failCount ? `, ${check.failCount} failed` : ''}` : check.state === 'passed' ? 'passed' : check.state === 'failed' ? 'failed' : 'could not run';
      const before = core.get<{ n: number }>('SELECT count(*) AS n FROM slice_evidence WHERE slice_id = ?', record.id)?.n ?? 0;
      this.keep(record, { checkId: null, kind: 'tests', result: check.state === 'passed' ? 'passed' : 'failed', text: `${check.command}: ${counts}`, files: [], stamp: check.treeStamp || null, by: 'Relay', source: `check:${check.id}` });
      // (while it is being built, tested and reviewed, the code it was last tested on is the code it is at)
      if ((core.get<{ n: number }>('SELECT count(*) AS n FROM slice_evidence WHERE slice_id = ?', record.id)?.n ?? 0) > before && check.treeStamp && record.state !== 'merging') {
        core.run('UPDATE slices SET stamp = ? WHERE id = ?', check.treeStamp, record.id);
      }
    }
  }

  /** A slice's build was approved: the code as it is, at its commit, is a revision (R1, the next time R2…). */
  private revise(record: SliceRecord): void {
    const { core } = this.deps;
    const runId = record.runId as string;
    const next = (core.get<{ n: number }>('SELECT coalesce(max(n), 0) AS n FROM slice_revisions WHERE slice_id = ?', record.id)?.n ?? 0) + 1;
    // (the same approval, seen again after a restart, is not a second revision; changes the owner asked for,
    // built on the same job and approved again, are one)
    const loop = this.loopOf(runId);
    if (this.revisionOf(record)) {
      return;
    }
    const checks = core.all<{ status: string }>('SELECT status FROM slice_checks WHERE slice_id = ?', record.id);
    const stamp = (this.get(record.project, record.specPath) as SliceRecord).stamp ?? null;
    core.run('INSERT INTO slice_revisions (slice_id, n, commit_id, stamp, run_id, loop_id, met, total, at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)', record.id, next, stamp, runId, loop?.id ?? null, checks.filter((check) => check.status === 'met').length, checks.length, core.clock.now());
    void this.deps
      .headOf?.(runId)
      .then((commit) => commit && core.run('UPDATE slice_revisions SET commit_id = ? WHERE slice_id = ? AND n = ? AND commit_id IS NULL', commit, record.id, next))
      .catch(() => undefined);
  }

  /** What a slice does now, in one sentence, when its pipeline had to ask for it (the new core): kept for the done card. */
  saidDoesNow(sliceId: string, text: string): void {
    this.deps.core.run('UPDATE slices SET does_now = ? WHERE id = ?', text.trim(), sliceId);
  }

  /** A slice's record, by its id. */
  byId(sliceId: string): SliceRecord | undefined {
    return this.project(this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE id = ?`, sliceId));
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
    const existing = this.raw(project, specPath);
    if (existing?.runId === run.id) {
      return existing;
    }
    if (existing) {
      // (built again: what was ruled of its checks was ruled of other code)
      // (its evidence and its revisions are kept: evidence from older code is shown as older, and the next approval is the next revision;
      // the code stamp goes, so none of the old build's evidence reads as current before the new build is first checked)
      core.run('DELETE FROM slice_checks WHERE slice_id = ?', existing.id);
      core.run('DELETE FROM slice_tasks WHERE slice_id = ?', existing.id);
      core.run('UPDATE slices SET run_id = ?, state = ?, reason = NULL, marked_json = NULL, tier = NULL, stamp = NULL, updated_at = ? WHERE id = ?', run.id, 'building', now, existing.id);
    } else {
      core.run('INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', core.ids.next(), project, specPath, 'building', run.id, now, now);
    }
    const record = this.get(project, specPath) as SliceRecord;
    // (built again after it was merged: a follow-up to what is already in, said with what it is for)
    this.note(record, 'state', 'building', existing ? (existing.state === 'done' ? `a follow-up after it was merged: ${run.objective.split('\n')[0].slice(0, 100)}` : 'built again') : '');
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
    for (const done of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state = 'done' AND run_id IS NOT NULL AND marked_json IS NULL AND updated_at > ?`, core.clock.now() - 7 * 24 * 60 * 60_000)) {
      this.deps.supersede(done.project, done.specPath, done.runId as string);
    }
    for (const record of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state != 'done' AND run_id IS NOT NULL`)) {
      const runId = record.runId as string;
      this.testRuns(record);
      const next = this.where(record);
      if (next.state !== record.state || next.reason !== record.reason) {
        this.set(record, next.state, next.reason);
      }
      // Approved, with its work waiting in its worktree: merged now, by the engine
      const approval = this.loopOf(runId)?.id ?? runId;
      // (a slice of the new core is merged by its own pipeline, as its next step)
      if (next.state === 'merging' && !this.deps.ofCore?.(record) && !this.merging.has(runId) && !this.tried.has(approval) && store.landingOf(runId)?.state !== 'adding' && this.deps.autoMerge()) {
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

  /** An agent in a chat asked Relay for something to be done with a slice (built, tried again, sent back): kept in its history, with who. */
  asked(project: string, specPath: string, text: string): void {
    const record = this.get(project, specPath);
    if (record) {
      this.note(record, 'asked', null, text);
      this.deps.core.emit({ table: 'slices', op: 'update', id: record.id, ...(record.runId ? { runId: record.runId } : {}) });
    }
  }

  /** What a slice was marked as by hand, for the job it has now. */
  private markOf(record: SliceRecord): Marked | undefined {
    const row = this.deps.core.get<{ marked: string | null }>('SELECT marked_json AS marked FROM slices WHERE id = ?', record.id);
    if (!row?.marked) {
      return undefined;
    }
    try {
      const marked = JSON.parse(row.marked) as Marked;
      return marked.runId === record.runId ? marked : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Marks a slice by hand, with who says so and why. Done: for one that failed although its work is in (it was
   * finished outside its job). Not done: for one that is done although what was merged does not work; trying it
   * again then builds it again. Nothing else can be marked: a slice at work says where it is by itself.
   * Returns why it was refused, or null.
   */
  mark(project: string, specPath: string, input: { as: 'done' | 'failed'; reason: string; by: string }): string | null {
    const record = this.get(project, specPath);
    if (!record?.runId) {
      return 'it has never been built, so it has no status to mark';
    }
    if (input.as === 'done' ? record.state !== 'failed' : record.state !== 'done') {
      return input.as === 'done' ? `only a slice that failed can be marked done, and this one is ${record.state}` : `only a slice that is done can be marked not done, and this one is ${record.state}`;
    }
    const marked: Marked = { as: input.as, reason: plain(input.reason), by: input.by, at: this.deps.core.clock.now(), runId: record.runId };
    this.deps.core.run('UPDATE slices SET marked_json = ? WHERE id = ?', JSON.stringify(marked), record.id);
    this.set(record, input.as, input.as === 'failed' ? markedLine(marked) : null);
    return null;
  }

  /**
   * The owner stops a slice's build: the job it is building with now, for the caller to stop. Its work stays in its
   * copy, and it is recorded as stopped, not failed: building it again carries on from that work. Only a build under
   * way can be stopped; one being merged, or waiting for the owner, cannot. Returns why it was refused, or the job.
   */
  stopBuild(project: string, specPath: string): { runId: string } | { problem: string } {
    const record = this.get(project, specPath);
    // (one its check and its builder could not settle is the owner's to stop too: its copy is kept until they delete the slice)
    const unsettled = record?.state === 'failed' && !!record.runId && this.loopOf(record.runId)?.endedReason === 'unsettled';
    if (!record?.runId || (!unsettled && !['building', 'checking', 'reviewing'].includes(record.state))) {
      return { problem: record?.state === 'merging' ? 'It is being merged now, so it cannot be stopped.' : 'It is not being built, so there is nothing to stop.' };
    }
    const marked: Marked = { as: 'stopped', reason: 'stopped by you; its work is kept', by: 'you', at: this.deps.core.clock.now(), runId: record.runId };
    this.deps.core.run('UPDATE slices SET marked_json = ? WHERE id = ?', JSON.stringify(marked), record.id);
    this.set(record, 'stopped', null);
    return { runId: record.runId };
  }

  /**
   * Relay restarted part-way through a slice's build and could not pick it up again (an agent's conversation would
   * not resume): it failed, with its work kept in its copy, and trying it again carries on there. Cut off a second
   * time (it was already carried on once by itself), it says so. The job is the caller's to stop.
   */
  cutOff(project: string, specPath: string, runId: string): void {
    const record = this.get(project, specPath);
    if (!record || record.runId !== runId) {
      return;
    }
    const again = !!this.deps.core.get<{ n: number }>(`SELECT COUNT(*) AS n FROM slice_events WHERE slice_id = ? AND state = 'failed' AND text LIKE 'Relay restarted part-way%'`, record.id)?.n;
    const reason = again
      ? 'Relay restarted part-way through its build, and could not pick it up again, even after carrying it on once by itself. Its work so far is kept'
      : 'Relay restarted part-way through its build, and could not pick it up again. Its work so far is kept';
    const marked: Marked = { as: 'cutoff', reason, by: 'Relay', at: this.deps.core.clock.now(), runId };
    this.deps.core.run('UPDATE slices SET marked_json = ? WHERE id = ?', JSON.stringify(marked), record.id);
    this.set(record, 'failed', reason);
  }

  /** The record of the slice a job is building, if it builds one. */
  forRun(runId: string): SliceRecord | undefined {
    return this.project(this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE run_id = ?`, runId));
  }

  /** Whether the slice's job was cut off by a restart (and not picked up again). */
  wasCutOff(project: string, specPath: string): boolean {
    const record = this.get(project, specPath);
    return !!record && this.markOf(record)?.as === 'cutoff';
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

  /**
   * What a slice's job spent in tokens: every recorded reply of the chats its tasks ran in, each counted once, for the
   * task that chat was on when the reply began (a chat kept for a later task, its builder's for "what it does now",
   * counts there). One query; `byRole` is its build and its check. Nothing while no reply of the job recorded any.
   */
  tokens(runId: string): SliceTokens | undefined {
    const rows = this.deps.core.all<{ role: string; input: number; cacheRead: number; output: number }>(
      `SELECT tasks.role AS role, SUM(COALESCE(turns.input_tokens, 0)) AS input, SUM(COALESCE(turns.cache_read_tokens, 0)) AS cacheRead, SUM(COALESCE(turns.output_tokens, 0)) AS output
       FROM turns
       JOIN dispatches ON dispatches.id = COALESCE(
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id AND d.created_at <= turns.created_at ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1),
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id ORDER BY d.created_at, d.rowid LIMIT 1))
       JOIN tasks ON tasks.id = dispatches.task_id
       WHERE tasks.run_id = ? AND turns.session_id IN (SELECT d.session_id FROM dispatches d JOIN tasks t ON t.id = d.task_id WHERE t.run_id = ? AND d.session_id IS NOT NULL)
         AND (turns.input_tokens IS NOT NULL OR turns.output_tokens IS NOT NULL)
       GROUP BY tasks.role`,
      runId,
      runId,
    );
    if (!rows.length) {
      return undefined;
    }
    const sum = (of: typeof rows): TokenSum => {
      const input = of.reduce((n, row) => n + row.input, 0);
      const cacheRead = of.reduce((n, row) => n + row.cacheRead, 0);
      const output = of.reduce((n, row) => n + row.output, 0);
      return { input, cacheRead, output, total: input + cacheRead + output };
    };
    const build = rows.filter((row) => row.role === 'build');
    const review = rows.filter((row) => row.role === 'review');
    return { ...sum(rows), byRole: { ...(build.length ? { build: sum(build) } : {}), ...(review.length ? { review: sum(review) } : {}) } };
  }

  /** A record as a screen shows it. */
  view(record: SliceRecord): SliceView {
    const tokens = record.runId ? this.tokens(record.runId) : undefined;
    const { store } = this.deps;
    const loop = record.runId ? this.loopOf(record.runId) : undefined;
    const phase = (loop?.config.progress as { phase?: string } | undefined)?.phase;
    const check = record.runId ? store.listChecks(record.runId).at(-1) : undefined;
    const sentBack = record.runId ? this.sentBack(record.runId) : [];
    const marked = this.markOf(record);
    // (a later try says so in every phase, with what it is for: it has not simply gone back a few steps)
    const again = loop && loop.round > 1 ? `try ${loop.round} of ${loop.maxRounds}` : '';
    const fixing = sentBack.at(-1)?.state === 'fixing' ? (sentBack.at(-1)?.why === 'tests' ? ', fixing the failing tests' : ', fixing what the review asked for') : '';
    const detail =
      record.state === 'building'
        ? loop
          ? again
            ? `${again}${fixing}`
            : ''
          : 'starting'
        : record.state === 'checking'
          ? `tests running${again ? `, ${again}` : ''}`
          : record.state === 'reviewing'
            ? phase === 'accept'
              ? 'approved, ruling on its checks'
              : `${check?.state === 'passed' ? 'tests passed, ' : ''}the reviewers are reading the code${again ? ` again, ${again}` : ''}`
          : record.state === 'merging'
            ? record.runId && store.landingOf(record.runId)?.state === 'adding'
              ? (store.landingOf(record.runId)?.text ?? '')
              : ''
            : record.state === 'done'
              ? marked?.as === 'done'
                ? markedLine(marked)
                : record.mergeCommit
                  ? `merged into ${record.mergedInto ?? 'your branch'} as ${record.mergeCommit}`
                  : 'merged'
              : '';
    // A slice that was merged and is being worked on again: said, so it is not read as the first build still going
    const followUp = !!record.mergeCommit && record.state !== 'done' && record.state !== 'failed';
    // (what its agent at work is doing this minute: the one rule, liveStep)
    const live = record.runId && (record.state === 'building' || record.state === 'checking' || record.state === 'reviewing') ? liveStep({ store, journal: this.deps.journal }, record.runId) : null;
    // (how it is going while it is at work: the one rule, sliceProgress)
    const saved = loop?.config.progress as { phase?: string; fixingSmall?: boolean } | undefined;
    const progress = record.runId
      ? sliceProgress({
          state: record.state,
          startedAt: store.getRun(record.runId)?.createdAt ?? record.updatedAt,
          phase: saved?.phase,
          fixingSmall: saved?.fixingSmall,
          builder: typeof loop?.config.builder === 'string' ? loop.config.builder : undefined,
          sentBack: sentBack.at(-1),
          openFindings: loop ? store.listFindings({ loopId: loop.id }).filter((finding) => finding.state === 'open' && !finding.answer).length : 0,
          live,
          adding: store.landingOf(record.runId)?.state === 'adding' ? (store.landingOf(record.runId)?.text ?? null) : null,
        })
      : null;
    // (the chat to show for it: the one rule, workChat)
    const chat = record.runId ? workChat({ store, journal: this.deps.journal }, record.runId) : null;
    const pullRequest = record.runId && record.state !== 'done' ? this.deps.pullRequestOf?.(record.runId) : undefined;
    // The new core: its line, its tries and what holds it are its event list's (one rule each, in core/sliceLog.ts)
    const core = this.deps.ofCore?.(record);
    if (core) {
      // (where it is, read from the same event list, at the same moment, as its line, its proof and how its checks stand
      // (`core.review`): its chip, its steps and its checks never disagree, even before its record is written again)
      const state = core.state;
      const working = state === 'building' || state === 'checking' || state === 'reviewing' || state === 'merging';
      const now = working ? live : null;
      // (held for the baseline: the sentence a slice waiting to start has; stopped by the owner: its word says it all, as for any stopped slice)
      const line = core.view.held?.kind === 'baseline' && core.waits ? core.waits : core.view.held?.kind === 'stopped' ? '' : (core.view.held?.text ?? core.view.line);
      // (its pull request was closed without being merged: the owner's choice between building it again and dropping it)
      const closed = pullRequest?.state === 'closed';
      return {
        ...record,
        state,
        ...(pullRequest ? { pullRequest: { number: pullRequest.number, url: pullRequest.url, state: pullRequest.state } } : {}),
        live: now,
        progress: working ? { stage: state, doing: core.view.held ? (core.view.held.kind === 'baseline' && core.waits ? core.waits : `${core.view.held.text} ${core.view.held.will}`.trim()) : now ?? (core.view.line || null), since: core.view.times.startedAt ?? record.updatedAt } : null,
        workChat: chat,
        detail: state === 'done' ? (record.mergeCommit ? `merged into ${record.mergedInto ?? 'your branch'} as ${record.mergeCommit}` : 'merged') : state === 'failed' ? '' : line,
        tries: core.view.tries.builds ? { n: core.view.tries.builds, of: Math.max(core.view.tries.builds, 3) } : null,
        // (held after its check was passed, its merge is what is tried again; held before, its build: the step it stopped at)
        retry: state === 'failed' ? (!closed && core.approved ? 'merge' : 'build') : null,
        sentBack: [],
        failure: state === 'failed' ? { owner: closed ? 'closed' : core.view.held?.again === 'replan' ? 'replan' : core.view.held?.declined ? 'declined' : null, branch: null, again: closed ? 'Building it again starts from its plan as it stands now, and puts up a new pull request.' : core.view.held?.again === 'replan' ? 'Lead writes a new plan for it first, then it is built and checked again. You are not asked to judge the code.' : core.view.held?.declined ? 'Building it again gives it back to its builder, told that you have read what it said. Putting it back to Planned removes its copy; it waits to be built from its plan.' : 'Trying again carries on from where it is: nothing that is already done is done twice.', output: core.output, tried: (core.view.held?.tried ?? []).map((said) => ({ agent: 'Relay', said })) } : null,
        core: core.view,
        ...(tokens ? { tokens } : {}),
      };
    }
    return { ...record, ...(tokens ? { tokens } : {}), ...(pullRequest ? { pullRequest: { number: pullRequest.number, url: pullRequest.url, state: pullRequest.state } } : {}), live, progress, workChat: chat, detail: followUp ? `${detail && detail !== 'starting' ? `${detail} · ` : ''}a follow-up after it was merged as ${record.mergeCommit}` : detail, tries: loop ? { n: loop.round, of: loop.maxRounds } : null, retry: record.state === 'failed' ? this.retryOf(record) : null, sentBack, failure: record.state === 'failed' ? this.failureOf(record) : null, ...(loop?.config.noTests === true ? { notProven: true } : {}) };
  }

  /**
   * Each time a job's work went back to its builder: its tests failed, or a reviewer asked for changes. Read from
   * the checks and reviews themselves, so it is the same after a restart, and for work done before this was shown.
   */
  private sentBack(runId: string): SentBack[] {
    const { store } = this.deps;
    const loops = store.listLoops(runId).filter((loop) => loop.kind === 'review_loop');
    const reviews = store.listReviews(runId).filter((review) => review.verdict === 'changes_needed' && review.shard !== 'spec');
    const checks = store.listChecks(runId).filter((check) => check.state === 'failed' || check.state === 'errored');
    return loops.flatMap((loop, index) => {
      const until = loops[index + 1]?.createdAt ?? Infinity;
      const mine = <T,>(rows: T[], at: (row: T) => number) => rows.filter((row) => at(row) >= loop.createdAt && at(row) < until);
      const rounds = new Map<number, typeof reviews>();
      for (const review of mine(reviews, (row) => row.createdAt)) {
        rounds.set(review.round, [...(rounds.get(review.round) ?? []), review]);
      }
      const times = [
        ...[...rounds.values()].map((asked) => ({ at: asked[0].createdAt, why: 'review' as const, by: asked.map((review) => ({ agent: review.reviewerAgent, said: review.said ?? null })), command: null })),
        ...mine(checks, (row) => row.endedAt ?? row.startedAt).map((check) => ({ at: check.endedAt ?? check.startedAt, why: 'tests' as const, by: [], command: check.command })),
      ].sort((a, b) => a.at - b.at);
      // (the last one is what its builder is fixing while the build goes on; one that ended the build was left as it was)
      return times.map((time, at) => ({ ...time, n: at + 1, state: at < times.length - 1 || loop.state === 'approved' ? ('fixed' as const) : loop.state === 'running' ? ('fixing' as const) : ('left' as const) }));
    });
  }

  /**
   * The knowledge that covers what a merged slice changed was checked and corrected (`Upkeep.afterMerged`): one line
   * of the slice's Activity, after its merge ("Knowledge: 2 topics checked, 1 updated").
   */
  knowledgeKept(sliceId: string, text: string): void {
    const record = this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE id = ?`, sliceId);
    if (!record || this.stopped) {
      return;
    }
    this.note(record, 'knowledge', null, text);
    this.deps.core.emit({ table: 'slices', op: 'update', id: record.id, ...(record.runId ? { runId: record.runId } : {}) });
  }

  private note(record: SliceRecord, kind: SliceEvent['kind'], state: SliceState | null, text: string, actor = 'relay'): void {
    const { core } = this.deps;
    core.run('INSERT INTO slice_events (slice_id, run_id, at, kind, state, text, actor) VALUES (?, ?, ?, ?, ?, ?, ?)', record.id, record.runId, core.clock.now(), kind, state, text, actor);
  }

  /**
   * What a slice's failure carries for the owner: who can settle it, the output of what failed, what an agent tried,
   * and what trying again runs. Read from the job's own facts, so it is the same after a restart.
   */
  private failureOf(record: SliceRecord): Failure {
    const { store } = this.deps;
    const reason = record.reason ?? '';
    const landing = record.runId ? store.landingOf(record.runId) : undefined;
    const loop = record.runId ? this.loopOf(record.runId) : undefined;
    const merge = this.retryOf(record) === 'merge';
    const lastCheck = record.runId ? store.listChecks(record.runId).at(-1) : undefined;
    // (after two rounds of the check: the owner chooses between a new plan and stopping, never between two readings of the code)
    const unsettled = !merge && loop?.endedReason === 'unsettled';
    const closed = record.runId ? this.deps.pullRequestOf?.(record.runId)?.state === 'closed' : false;
    const owner =
      unsettled
        ? ('settle' as const)
        : closed
        ? ('closed' as const)
        : landing?.state === 'in_the_way'
        ? ('commit' as const)
        : landing?.state === 'refused' || loop?.endedReason === 'check_refused'
          ? ('allow' as const)
          : /^its (job was deleted|chat ended|worktree was removed)|^it was stopped|^its job ended/.test(reason)
            ? ('rebuild' as const)
            : null;
    return {
      owner,
      branch: null,
      again: merge ? 'Trying again brings its work up to date, runs the tests on it, and merges it. Nothing is built again.' : unsettled ? 'Re-planning makes a new revision of its plan with Lead, then builds it again. You are not asked to judge the code.' : this.markOf(record)?.as === 'cutoff' ? 'Trying again carries its build on from the work it kept, in the same copy.' : 'Trying again builds it again, with what went wrong told to its builder.',
      // (the tests on the combined work, or the last tests of a build that did not get through)
      output: landing?.state === 'tests_failed' ? landing.text || null : !merge && lastCheck && lastCheck.state !== 'passed' ? (lastCheck.tail ?? null) : null,
      tried: landing?.tried ?? [],
      ...(unsettled && loop ? { sides: store.listFindings({ loopId: loop.id }).filter((finding) => finding.severity === 'must' && (finding.state === 'open' || finding.state === 'disputed')).map((finding) => ({ reviewer: finding.reviewerAgent, wants: finding.text, builder: String(loop.config.builder ?? 'Coder'), says: finding.answer === 'disputed' ? (finding.answerWhy ?? '') : null })) } : {}),
    };
  }

  /** What to say of a move back to Build from its tests or its review: who sent it back, and which try begins. */
  private sentBackText(record: SliceRecord, state: SliceState): string {
    if (state !== 'building' || (record.state !== 'checking' && record.state !== 'reviewing') || !record.runId) {
      return '';
    }
    const loop = this.loopOf(record.runId);
    const last = this.sentBack(record.runId).at(-1);
    const tries = loop ? `try ${loop.round} of ${loop.maxRounds}` : 'another try';
    // (sent back for a reason that is on record; otherwise the work changed under its review and is gone through again)
    return last?.state === 'fixing' ? `sent back by ${last.why === 'tests' ? 'its tests' : `its review (${last.by.map((reviewer) => reviewer.agent).join(', ')})`}: ${tries}` : `sent back: ${tries}`;
  }

  private retryOf(record: SliceRecord): 'merge' | 'build' {
    // (marked not done by hand: what was merged does not work, so it is built again; so is one whose pull request was closed)
    return this.markOf(record) || (record.runId && this.deps.pullRequestOf?.(record.runId)?.state === 'closed') ? 'build' : record.runId && this.loopOf(record.runId)?.state === 'approved' && this.deps.holdsWork(record.runId) ? 'merge' : 'build';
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
    // The new core: where it is is read from its event list, and from nothing else
    const ofCore = this.deps.ofCore?.(record);
    if (ofCore) {
      return { state: ofCore.state, reason: ofCore.reason };
    }
    const run = store.getRun(runId);
    const failed = (reason: string) => ({ state: 'failed' as const, reason });
    // Marked by hand: what was said of it stands, whatever its job's facts say, until it is built again
    const marked = this.markOf(record);
    if (marked) {
      return marked.as === 'done' ? { state: 'done', reason: null } : marked.as === 'stopped' ? { state: 'stopped', reason: null } : marked.as === 'cutoff' ? failed(marked.reason) : failed(markedLine(marked));
    }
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
      // (a builder that reported it could not do it: its own first words say why)
      const said = loop.endedReason === 'builder_failed' ? (store.listTasks(runId).filter((task) => task.role === 'build').at(-1)?.result as { summary?: string } | undefined)?.summary : undefined;
      return failed(whyNotApproved(loop, store.listChecks(runId).at(-1), said));
    }
    const landing = store.landingOf(runId);
    if (landing && landing.state !== 'adding') {
      return failed(whyNotMerged(landing));
    }
    if (!landing && !this.deps.holdsWork(runId)) {
      // (built in the project's own folder, with no worktree of its own: there is nothing to merge)
      return run.worktreeId ? failed('its worktree was removed before its work was merged') : { state: 'done', reason: null };
    }
    // Put up as a pull request, and closed there without being merged: the slice says so, with what can be done
    const pr = this.deps.pullRequestOf?.(runId);
    if (!landing && pr?.state === 'closed') {
      return failed(`its pull request${pr.number ? ` #${pr.number}` : ''} was closed without being merged`);
    }
    // (nothing waits for the owner before a merge: a slice that passed its tests and its check is merged, decision 1)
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
      const marked = state === 'done' ? this.markOf(now) : undefined;
      // (marked by hand: by whoever said so; stopped: by the owner; anything else Relay moved)
      const by = this.markOf(now);
      this.note(record, 'state', state, reason ?? (marked ? markedLine(marked) : merged || this.sentBackText(record, state)), by && (state === 'stopped' || by.as === state) ? (by.by === 'you' ? 'owner' : by.by || 'relay') : 'relay');
    }
    // (what it does now, in its builder's own sentence, kept on the record once its build is approved: the done card's "Does now")
    if ((state === 'merging' || state === 'done') && record.runId) {
      const said = this.deps.store.listTasks(record.runId).filter((task) => task.role === 'build' && typeof (task.result as { doesNow?: unknown } | null)?.doesNow === 'string').at(-1);
      const doesNow = said ? String((said.result as { doesNow: string }).doesNow).trim() : '';
      if (doesNow && doesNow !== record.doesNow) {
        core.run('UPDATE slices SET does_now = ? WHERE id = ?', doesNow, record.id);
      }
    }
    // (a revision is put up the moment its build is approved, to be merged)
    if (state === 'merging' && record.state !== 'merging' && record.state !== 'awaiting' && record.runId) {
      this.revise(record);
    }
    core.emit({ table: 'slices', op: 'update', id: record.id, ...(record.runId ? { runId: record.runId } : {}) });
    this.deps.log.info('slice.state', { sliceId: record.id, runId: record.runId, from: record.state, to: state, ...(reason ? { reason } : {}) });
    // (marked done by hand: nothing was merged, so no earlier build's work is replaced by it)
    if (state === 'done' && record.runId && !this.markOf(record)) {
      this.deps.supersede(record.project, record.specPath, record.runId);
    }
    if (state === 'done' || state === 'failed') {
      // (as it stands now: with its merge, when it has one)
      this.deps.ended?.(this.get(record.project, record.specPath) as SliceRecord);
    }
    if (state !== record.state && (state === 'stopped' || state === 'done')) {
      this.deps.questionsEnd?.(record, state === 'stopped' ? 'the slice was stopped' : 'the slice was merged');
    }
  }
}

/** Why a slice's build and review did not end approved, in a line. */
function whyNotApproved(loop: Loop, check: Check | undefined, builderSaid?: string): string {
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
    case 'unsettled':
      return 'two rounds of checking were not enough';
    case 'builder_failed': {
      // (its first sentence, without the line breaks and code marks of a report)
      const first = (builderSaid ?? '').replace(/\s+/g, ' ').replace(/`/g, '').trim().split(/(?<=[.!?])\s/)[0] ?? '';
      return first ? `its builder could not finish it: ${first.length > 200 ? `${first.slice(0, 199).trimEnd()}…` : first.replace(/[.]$/, '')}` : 'its builder could not finish it';
    }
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
