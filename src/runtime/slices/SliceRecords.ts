import type { Run } from '../../shared/contracts/orchestration';
import type { SliceCheck, SliceEvent, SliceEvidence, SliceRecord, SliceRevision, SliceState, SliceTokens, SliceView } from '../../shared/contracts/slices';
import { Efficiency } from '../efficiency/Efficiency';
import { Trace } from '../trace/Trace';
import { COLUMNS, markedLine, norm, plain, type Marked, type SliceRecordsDeps, type SliceRecordsHost } from './sliceRecordsTypes';
import { loopOf, sentBackText, view, where } from './sliceRecordView';

export type { SliceRecordsDeps, SliceRecordsHost } from './sliceRecordsTypes';
export { failureOf, loopOf, sentBack, sentBackText, view, where, whyNotApproved, whyNotMerged } from './sliceRecordView';

/**
 * The slices of a roadmap, one record each: the only truth about where a slice is. A record is kept
 * in step with the engine's own durable facts (its job, its review loop, how merging went), and this
 * is also what moves an approved slice on to merging: by itself, at once, and again after a restart,
 * so approved work is never left waiting for a screen to notice it.
 *
 *   building → checking → reviewing → merging → done        (done = merged, nothing else)
 *        any of them → failed, with one reason  (retried: merged again, or built again)
 */
export class SliceRecords implements SliceRecordsHost {
  private soon: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopListening: (() => void) | undefined;
  private stopped = true;
  /** Every usage number (tokens, tries, minutes) is read through `efficiency`; a milestone's questions and decisions are `trace`. */
  readonly efficiency: Efficiency;
  readonly trace: Trace;
  constructor(readonly deps: SliceRecordsDeps) {
    this.efficiency = new Efficiency(deps.core);
    this.trace = new Trace(deps.core, this.efficiency);
  }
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
    const loop = record.runId ? loopOf(this, record.runId) : undefined;
    return loop ? this.deps.core.get<{ n: number; outcome: string | null }>('SELECT n, outcome FROM slice_revisions WHERE slice_id = ? AND (loop_id = ? OR (loop_id IS NULL AND run_id = ? AND at >= ?)) ORDER BY n DESC LIMIT 1', record.id, loop.id, record.runId, loop.endedAt ?? 0) : undefined;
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
    const loop = loopOf(this, runId);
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
   * Brings every slice that is not done in step with what the engine knows of its job. Safe to call at any time, any number of times.
   */
  sync(): void {
    if (this.stopped) {
      return;
    }
    const { core } = this.deps;
    // A second build of a slice that is done, still at work when the first was merged, is cleared away once it has come to rest
    for (const done of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state = 'done' AND run_id IS NOT NULL AND marked_json IS NULL AND updated_at > ?`, core.clock.now() - 7 * 24 * 60 * 60_000)) {
      this.deps.supersede(done.project, done.specPath, done.runId as string);
    }
    for (const record of core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE state != 'done' AND run_id IS NOT NULL`)) {
      this.testRuns(record);
      const next = where(this, record);
      if (next.state !== record.state || next.reason !== record.reason) {
        this.set(record, next.state, next.reason);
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
      // Not merged, and nothing recorded against it (an agent was still at work in its worktree)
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
  markOf(record: SliceRecord): Marked | undefined {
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
    const unsettled = record?.state === 'failed' && !!record.runId && loopOf(this, record.runId)?.endedReason === 'unsettled';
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

  /** Retry of a failed slice of the old build: it is built again, which is the caller's to start ('build'). */
  retry(project: string, specPath: string): 'build' | undefined {
    const record = this.get(project, specPath);
    return record?.state === 'failed' ? 'build' : undefined;
  }

  /** What a slice's job spent in tokens (`Efficiency.tokens`): nothing while no reply of the job recorded any. */
  tokens(runId: string): SliceTokens | undefined {
    return this.efficiency.tokens(runId);
  }

  /** A record as a screen shows it. */
  view(record: SliceRecord): SliceView {
    return view(this, record);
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
      this.note(record, 'state', state, reason ?? (marked ? markedLine(marked) : merged || sentBackText(this, record, state)), by && (state === 'stopped' || by.as === state) ? (by.by === 'you' ? 'owner' : by.by || 'relay') : 'relay');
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

