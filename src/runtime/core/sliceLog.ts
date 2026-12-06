import type { StoreCore } from '../store/StoreCore';
import { stateOf } from './sliceLogFacts';
import { summaryOf } from './sliceSummary';
import { CORE_STATES, type LogData, type LogEvent, type LogKind } from './sliceLogTypes';

/**
 * A slice's event list (docs/plans/relay-core.md, rule 2): everything that happens to a slice of a project on the new
 * core, in the order it happened, only ever added to (`slice_log`). There is no other record of where such a slice
 * is: its state, what holds it, its tries, its proof, its times and its Activity are each read from this list by one
 * pure function below, and from nowhere else. The pipeline (`pipeline.ts`) writes it; nothing else does.
 */

export * from './sliceLogTypes';
export { stateOf, heldOf, goOf, planOf, triesOf, openSteps, restartsOf, approvedOf, outcomeOf, afterNoChange, flakyNote, gaveWayOf, waitingOf, isWait, afterTestsFailed, afterChanges, nextAsk, noVerdictIs, plainSentence, checkQuestion, lastFindingsOf, findingsOf, reviewOf, proofOf } from './sliceLogFacts';
export type { Tries, CoreReview } from './sliceLogFacts';

export { timesOf, shownAs, milestoneAllMerged, stepOf, stepCountOf } from './sliceLogTimes';
export type { Times, StepKey } from './sliceLogTimes';
export { waitLine, progressOf, failedPart, mergeSaid, mergeWords, mergeTroubleOf, nowSaid } from './sliceLogSaid';
export { activityOfLog } from './sliceLogActivity';
export { stepsOf, copyLine } from './sliceLogSteps';

// ---- The table ------------------------------------------------------------------------------------

/** The event list in the store: read whole for one slice, and only ever added to. */
export class SliceLog {
  constructor(private readonly core: StoreCore) {}

  /** Everything that happened to a slice, oldest first. */
  of(sliceId: string): LogEvent[] {
    return this.core
      .all<{ sliceId: string; seq: number; at: number; kind: string; data: string }>('SELECT slice_id AS sliceId, seq, at, kind, data_json AS data FROM slice_log WHERE slice_id = ? ORDER BY seq', sliceId)
      .map((row) => ({ ...row, data: JSON.parse(row.data) as never }) as LogEvent);
  }

  /** Adds one event to a slice's list, and tells whoever listens that the slice changed. */
  add<K extends LogKind>(sliceId: string, kind: K, data: LogData[K], runId?: string | null): LogEvent<K> {
    const { core } = this;
    return core.transaction(() => {
      const seq = (core.get<{ n: number }>('SELECT coalesce(max(seq), 0) AS n FROM slice_log WHERE slice_id = ?', sliceId)?.n ?? 0) + 1;
      const at = core.clock.now();
      core.run('INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, ?, ?, ?, ?)', sliceId, seq, at, kind, JSON.stringify(data));
      this.summarise(sliceId, seq);
      core.emit({ table: 'slices', op: 'update', id: sliceId, ...(runId ? { runId } : {}) });
      return { sliceId, seq, at, kind, data } as LogEvent<K>;
    });
  }

  /**
   * Writes where a slice stands onto its row, from its list as it is up to `seq` (the one writer of `core_state`,
   * `core_json` and `log_seq`). A slice with no row has nothing to write to: no row is made here.
   */
  private summarise(sliceId: string, seq: number): void {
    const events = this.of(sliceId);
    const summary = summaryOf(events);
    this.core.run('UPDATE slices SET core_state = ?, core_json = ?, log_seq = ? WHERE id = ?', stateOf(events), summary ? JSON.stringify(summary) : null, seq, sliceId);
  }

  /**
   * At start: every row whose summary is behind its list is written again. This is also the back-fill of the migration
   * that added the summary (which cannot replay a list in SQL): after it, every row is behind, once; afterwards none is,
   * unless its list was added to by a Relay from before the summary. A change to what `summaryOf` returns ships with a
   * migration `UPDATE slices SET log_seq = 0`, so that this writes every row again in the new shape.
   */
  heal(): void {
    const behind = this.core.all<{ id: string; top: number }>('SELECT s.id AS id, l.top AS top FROM slices s JOIN (SELECT slice_id, max(seq) AS top FROM slice_log GROUP BY slice_id) l ON l.slice_id = s.id WHERE s.log_seq < l.top');
    if (behind.length > 0) {
      this.core.transaction(() => behind.forEach((row) => this.summarise(row.id, row.top)));
    }
  }

  /** What is kept on a slice's row of where it stands (undefined with no row). */
  stored(sliceId: string): { coreState: string | null; coreJson: string | null; logSeq: number } | undefined {
    return this.core.get('SELECT core_state AS coreState, core_json AS coreJson, log_seq AS logSeq FROM slices WHERE id = ?', sliceId);
  }

  /**
   * The slices between Building and Merged: the ones the pipeline still has to move (one put back to Planned waits for a
   * new build). Read from the state kept on each row (`summarise`, indexed), so a finished slice's list is never read.
   */
  unfinished(): string[] {
    // (a positive list, so the index on `core_state` is sought: a NOT IN would read every finished row)
    const going = CORE_STATES.filter((state) => state !== 'planned' && state !== 'merged' && state !== 'released');
    return this.core.all<{ id: string }>(`SELECT id FROM slices WHERE core_state IN (${going.map(() => '?').join(', ')}) ORDER BY rowid`, ...going).map((row) => row.id);
  }

  /** Whether a slice has a list at all: it is then the pipeline's, whatever its project's switch says now. */
  has(sliceId: string): boolean {
    return !!this.core.get('SELECT 1 FROM slice_log WHERE slice_id = ? LIMIT 1', sliceId);
  }

  /** Forgets a slice the owner deleted. */
  forget(sliceId: string): void {
    this.core.run('DELETE FROM slice_log WHERE slice_id = ?', sliceId);
  }
}
