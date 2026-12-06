import type { Run } from '../../shared/contracts/orchestration';
import type { SliceCheck, SliceEvent, SliceEvidence, SliceRecord, SliceRevision, SliceState, SliceTokens, SliceView } from '../../shared/contracts/slices';
import { Efficiency } from '../efficiency/Efficiency';
import { Trace } from '../trace/Trace';
import * as evidence from './sliceRecordEvidence';
import * as marks from './sliceRecordMarks';
import { COLUMNS, norm, type Marked, type SliceRecordsDeps, type SliceRecordsHost } from './sliceRecordsTypes';
import { view } from './sliceRecordView';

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
  /** The done slices (`id:runId`) whose earlier builds `sync` has set aside since start: each is looked at once, not every sync. */
  private readonly settled = new Set<string>();
  stopped = true;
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
    // (the first sync then looks once at every slice done this week: one may have finished just before a restart)
    this.settled.clear();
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
  raw(project: string, specPath: string): SliceRecord | undefined {
    return this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? AND spec_path = ?`, project, norm(specPath));
  }

  forget(project: string, specPath: string): void {
    marks.forget(this, project, specPath);
  }

  /** The plan a slice record is for, by the record's id. */
  specOf(sliceId: string): string | undefined {
    return this.deps.core.get<{ specPath: string }>('SELECT spec_path AS specPath FROM slices WHERE id = ?', sliceId)?.specPath;
  }

  /** The project's slices that stand for a build: one put back to Planned (`putBack`) has none, and reads as Planned. */
  list(project: string): SliceRecord[] {
    return this.deps.core.all<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE project = ? AND run_id IS NOT NULL ORDER BY created_at, rowid`, project).map((record) => this.project(record) as SliceRecord);
  }

  putBack(sliceId: string): void {
    marks.putBack(this, sliceId);
  }

  ofRun(runId: string): SliceRecord | undefined {
    return this.project(this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE run_id = ?`, runId));
  }

  history(project: string, specPath: string): SliceEvent[] {
    return evidence.history(this, project, specPath);
  }

  checks(project: string, specPath: string): SliceCheck[] {
    return evidence.checks(this, project, specPath);
  }

  /** When the owner first opened a done slice; null while they have not (Part E: its dot on Home). */
  seenAt(sliceId: string): number | null {
    return this.deps.core.get<{ at: number }>('SELECT seen_at AS at FROM delivered_seen WHERE slice_id = ?', sliceId)?.at ?? null;
  }

  seen(project: string, specPath: string): boolean {
    return evidence.seen(this, project, specPath);
  }

  /** The tasks of a slice's plan its builder has ticked as done, by their number in the plan's list. */
  tasksDone(project: string, specPath: string): number[] {
    const record = this.get(project, specPath);
    return record ? this.deps.core.all<{ n: number }>('SELECT n FROM slice_tasks WHERE slice_id = ? ORDER BY n', record.id).map((row) => row.n) : [];
  }

  taskDone(runId: string, n: number, by: string): boolean {
    return evidence.taskDone(this, runId, n, by);
  }

  tiered(runId: string, tier: NonNullable<SliceRecord['tier']>): boolean {
    return evidence.tiered(this, runId, tier);
  }

  ruled(runId: string, ruling: { spec: string; verifier: string; results: { n: number; status: string; reason?: string; evidence: string[]; by?: string }[] }, idOf: (n: number) => string, stamp?: string): void {
    evidence.ruled(this, runId, ruling, idOf, stamp);
  }

  evidence(project: string, specPath: string): SliceEvidence[] {
    return evidence.evidence(this, project, specPath);
  }

  revisions(project: string, specPath: string): SliceRevision[] {
    return evidence.revisions(this, project, specPath);
  }

  covered(runId: string, rows: { checkId: string; text: string; files: string[] }[], stamp: string): void {
    evidence.covered(this, runId, rows, stamp);
  }

  /** What a slice does now, in one sentence, when its pipeline had to ask for it (the new core): kept for the done card. */
  saidDoesNow(sliceId: string, text: string): void {
    this.deps.core.run('UPDATE slices SET does_now = ? WHERE id = ?', text.trim(), sliceId);
  }

  /** A slice's record, by its id. */
  byId(sliceId: string): SliceRecord | undefined {
    return this.project(this.deps.core.get<SliceRecord>(`SELECT ${COLUMNS} FROM slices WHERE id = ?`, sliceId));
  }

  clashed(runId: string, files: string[], settled: boolean): void {
    marks.clashed(this, runId, files, settled);
  }

  attach(run: Run): SliceRecord | undefined {
    return marks.attach(this, run);
  }

  sync(): void {
    marks.sync(this, this.settled);
  }

  landed(runId: string, result: { state: string; commit?: string; into?: string }): void {
    marks.landed(this, runId, result);
  }

  asked(project: string, specPath: string, text: string): void {
    marks.asked(this, project, specPath, text);
  }

  markOf(record: SliceRecord): Marked | undefined {
    return marks.markOf(this, record);
  }

  mark(project: string, specPath: string, input: { as: 'done' | 'failed'; reason: string; by: string }): string | null {
    return marks.mark(this, project, specPath, input);
  }

  stopBuild(project: string, specPath: string): { runId: string } | { problem: string } {
    return marks.stopBuild(this, project, specPath);
  }

  cutOff(project: string, specPath: string, runId: string): void {
    marks.cutOff(this, project, specPath, runId);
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

  note(record: SliceRecord, kind: SliceEvent['kind'], state: SliceState | null, text: string, actor = 'relay'): void {
    const { core } = this.deps;
    core.run('INSERT INTO slice_events (slice_id, run_id, at, kind, state, text, actor) VALUES (?, ?, ?, ?, ?, ?, ?)', record.id, record.runId, core.clock.now(), kind, state, text, actor);
  }
}

