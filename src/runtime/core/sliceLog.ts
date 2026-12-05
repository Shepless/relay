import type { StoreCore } from '../store/StoreCore';
import { stateOf } from './sliceLogFacts';
import type { LogData, LogEvent, LogKind } from './sliceLogTypes';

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
      core.emit({ table: 'slices', op: 'update', id: sliceId, ...(runId ? { runId } : {}) });
      return { sliceId, seq, at, kind, data } as LogEvent<K>;
    });
  }

  /** The slices that have a list and are between Building and Merged: the ones the pipeline still has to move (one put back to Planned waits for a new build). */
  unfinished(): string[] {
    return this.core
      .all<{ sliceId: string }>('SELECT DISTINCT slice_id AS sliceId FROM slice_log')
      .map((row) => row.sliceId)
      .filter((sliceId) => !['planned', 'merged', 'released'].includes(stateOf(this.of(sliceId))));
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
