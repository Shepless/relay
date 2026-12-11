// A milestone release as `project.db` keeps it: the `releases` row (its idempotency key, notes and version), the
// release run linked by `runs.release_id` with the workflow snapshot it started on, and that run's step dispatches.
// Every write runs inside the caller's `BEGIN IMMEDIATE`; nothing a resumed release needs lives only in memory.
import { assertTransition, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { rollUpTurns } from '../pipeline/runtime';

/** Where a release stands, as its row shows it; which steps are done is read from its run's dispatches. */
export type ReleaseState = 'pending' | 'running' | 'awaiting_gate' | 'held' | 'released';

/** One release with its open run (null before it starts or once it has ended). */
export interface ReleaseRow {
  readonly id: string;
  readonly milestoneId: string;
  readonly idempotencyKey: string;
  readonly state: ReleaseState;
  readonly version: string | null;
  readonly notes: string;
  readonly runId: string | null;
  readonly workflow: Workflow | null;
}

/** The latest attempt at one step of a release run. */
export interface StepAttempt {
  readonly id: string;
  readonly attempt: number;
  /**
   * Null while the attempt runs. `interrupted`: the engine restarted under it (`reconcileAfterRestart`);
   * `timed_out`: the watchdog reaped it (`sweepStaleDispatches`).
   */
  readonly outcome: 'succeeded' | 'failed' | 'timed_out' | 'interrupted' | null;
  /** Attempts at the step that ended without success, not counting those a restart interrupted: the retry budget spent. */
  readonly failures: number;
}

/** What a step wrote to the release once it succeeded. */
export interface ReleasePatch {
  readonly notes?: string;
  readonly version?: string;
  readonly commitId?: string | null;
}

/**
 * The pending release of a just-completed slice's milestone, created when that slice was the last one left to finish
 * and the milestone has no release still open. Its key is the milestone and its release number, so a repeated sync
 * makes nothing new. One statement, every lookup through an index.
 */
const SYNC = `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
  SELECT ?1, m.id, m.id || ':' || ((SELECT count(*) FROM releases AS n WHERE n.milestone_id = m.id) + 1), m.title, ?3, 'pending', ?4, ?4
  FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id
  WHERE s.id = ?2 AND s.state = 'completed'
    AND NOT EXISTS (SELECT 1 FROM slices AS o WHERE o.milestone_id = m.id AND o.state NOT IN ('completed', 'released'))
    AND NOT EXISTS (SELECT 1 FROM releases AS r WHERE r.milestone_id = m.id AND r.released_at IS NULL)
  RETURNING id`;

const LOAD = `SELECT r.id, r.milestone_id AS milestoneId, r.idempotency_key AS idempotencyKey, r.state, r.version, r.notes,
    u.id AS runId, u.pipeline_json AS workflow
  FROM releases AS r LEFT JOIN runs AS u ON u.release_id = r.id AND u.ended_at IS NULL
  WHERE r.id = ?`;

const OPEN_FOR_MILESTONE = 'SELECT id FROM releases WHERE milestone_id = ? AND released_at IS NULL';

const INSERT_RUN = `INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, release_id,
    created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, 'release', ?, ?, ?)`;

const LATEST_ATTEMPTS = `SELECT step_name AS step, id, max(attempt) AS attempt, outcome,
    count(*) FILTER (WHERE ended_at IS NOT NULL AND outcome NOT IN ('succeeded', 'interrupted')) AS failures
  FROM step_dispatches WHERE run_id = ? GROUP BY step_name`;

const INSERT_DISPATCH = `INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, config_json,
    workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
  SELECT ?, id, ?, ?, ?, ?, 'running', ?, workflow_id, workflow_slug, workflow_kind, ?, ? FROM runs WHERE id = ?`;

const FINISH_DISPATCH = `UPDATE step_dispatches SET state = 'ended', outcome = ?1, last_error = ?2, updated_at = ?3, ended_at = ?3
  WHERE id = ?4 AND ended_at IS NULL`;

/** The release's extra data as JSON, starting afresh when a migrated row holds something else. */
const DATA = "CASE WHEN json_valid(data_json) THEN data_json ELSE '{}' END";

/** The owner's "Not yet" at the gate, with their optional note. */
const MARK_NOT_YET = `UPDATE releases SET data_json = json_set(${DATA}, '$.notYet', json('true'), '$.notYetNote', ?1), updated_at = ?2
  WHERE id = ?3`;

/** Clears a "Not yet" once the owner says go; a row without one is left as it is. */
const CLEAR_NOT_YET = `UPDATE releases SET data_json = json_remove(data_json, '$.notYet', '$.notYetNote'), updated_at = ?1
  WHERE id = ?2 AND json_valid(data_json)`;

/** The publish phase a release is in (`$.publishPhase`), or none once it is cleared. */
const SET_PHASE = `UPDATE releases SET data_json = CASE WHEN ?1 IS NULL THEN json_remove(${DATA}, '$.publishPhase')
    ELSE json_set(${DATA}, '$.publishPhase', ?1) END, updated_at = ?2 WHERE id = ?3`;

/** Pins what the publish ships: its version and its commit, each kept once set unless given anew. */
const PIN = 'UPDATE releases SET version = coalesce(?1, version), commit_id = coalesce(?2, commit_id), updated_at = ?3 WHERE id = ?4';

/** A dismissed release's open dispatches end interrupted, and its open runs stopped. */
const END_OPEN_DISPATCHES = `UPDATE step_dispatches SET state = 'ended', outcome = 'interrupted', last_error = 'The owner dismissed the release',
    updated_at = ?1, ended_at = ?1 WHERE ended_at IS NULL AND run_id IN (SELECT id FROM runs WHERE release_id = ?2 AND ended_at IS NULL) RETURNING id`;
const STOP_OPEN_RUNS = "UPDATE runs SET state = 'stopped', updated_at = ?1, ended_at = ?1 WHERE release_id = ?2 AND ended_at IS NULL RETURNING id";

/**
 * An open release whose publish has not reached git or the registry: its recipe and commit may still change. Once
 * `publishPhase` is `git` or `push` (or the release is `running`, mid-publish or crash-resuming) both stay frozen.
 */
const SAFE_TO_REFRESH = `released_at IS NULL AND state IN ('pending', 'awaiting_gate', 'held')
  AND coalesce(json_extract(${DATA}, '$.publishPhase'), '') NOT IN ('git', 'push')`;

/** The target a release carries until the publish pins the project's recipe (`pinRecipe`): anything but a JSON object. */
const UNPINNED_TARGET = 'none';

const REFRESH_TARGETS = `UPDATE releases SET target = ?1, updated_at = ?2 WHERE ${SAFE_TO_REFRESH} AND target <> ?1 RETURNING id`;
const UNPIN = `UPDATE releases SET target = ?1, commit_id = CASE WHEN ?2 THEN NULL ELSE commit_id END, updated_at = ?3
  WHERE id = ?4 AND ${SAFE_TO_REFRESH} RETURNING id`;

const RELEASE_SLICES = `UPDATE slices SET state = 'released', release_id = ?1, updated_at = ?2
  WHERE milestone_id = ?3 AND state = 'completed' RETURNING id`;

const RELEASE_EVENTS = `INSERT INTO pipeline_events (slice_id, run_id, kind, from_state, to_state, at)
  SELECT value, ?2, 'released', 'completed', 'released', ?3 FROM json_each(?1)`;

export class ReleaseStore {
  constructor(private readonly conn: SqlConnection) {}

  /** After a slice merges: the id of the release its milestone is now ready for, or null. Inside a transaction. */
  sync(sliceId: string, target: string, at: number): string | null {
    const row = this.conn.prepare(SYNC).get(randomUUID(), sliceId, target, at) as { id: string } | undefined;
    if (!row) return null;
    this.conn.changed('releases', row.id);
    return row.id;
  }

  load(releaseId: string): ReleaseRow | undefined {
    const row = this.conn.prepare(LOAD).get(releaseId) as (Omit<ReleaseRow, 'workflow'> & { workflow: string | null }) | undefined;
    if (!row) return undefined;
    return { ...row, workflow: row.workflow === null ? null : JSON.parse(row.workflow) as Workflow };
  }

  /** The milestone's release still open, or null. */
  openFor(milestoneId: string): string | null {
    return (this.conn.prepare(OPEN_FOR_MILESTONE).get(milestoneId) as { id: string } | undefined)?.id ?? null;
  }

  /** Opens the release's run on a snapshot of `workflow`. */
  openRun(release: ReleaseRow, workflow: Workflow, at: number): string {
    const runId = randomUUID();
    this.conn.prepare(INSERT_RUN).run(runId, `Release ${release.idempotencyKey}`, JSON.stringify(workflow), workflow.id, workflow.slug, release.id, at, at);
    this.setState(release.id, 'running', at);
    return runId;
  }

  /** The latest attempt at each step the run has dispatched, by step name. */
  attempts(runId: string): Map<string, StepAttempt> {
    const rows = this.conn.prepare(LATEST_ATTEMPTS).all(runId) as unknown as (StepAttempt & { step: string })[];
    return new Map(rows.map(({ step, ...attempt }) => [step, attempt]));
  }

  /**
   * Opens attempt `attempt` of `step` of release `releaseId`'s run, with the deadlines the watchdog judges it by. The
   * release's steps are shown from its dispatches, so the release is marked changed too.
   */
  openDispatch(releaseId: string, runId: string, step: WorkflowStep, attempt: number, at: number): string {
    const id = randomUUID();
    const deadlines = JSON.stringify({ timeoutMs: step.timeout_ms, idleTimeoutMs: step.idle_timeout_ms });
    this.conn.prepare(INSERT_DISPATCH).run(id, step.step_name, step.step_type, step.role ?? null, attempt, deadlines, at, at, runId);
    this.conn.changed('step_dispatches', id);
    this.conn.changed('releases', releaseId);
    return id;
  }

  /**
   * Records how a dispatch ended, with its turns' tokens, cost and time. False when it had already ended (the watchdog
   * reaped it first): nothing is written.
   */
  finishDispatch(releaseId: string, id: string, outcome: 'succeeded' | 'failed', error: string | null, at: number): boolean {
    if (this.conn.prepare(FINISH_DISPATCH).run(outcome, error, at, id).changes === 0) return false;
    rollUpTurns(this.conn, id);
    this.conn.changed('step_dispatches', id);
    this.conn.changed('releases', releaseId);
    return true;
  }

  setState(releaseId: string, state: ReleaseState, at: number, patch: ReleasePatch = {}): void {
    this.conn.prepare(`UPDATE releases SET state = ?, notes = coalesce(?, notes), version = coalesce(?, version),
      commit_id = coalesce(?, commit_id), updated_at = ? WHERE id = ?`)
      .run(state, patch.notes ?? null, patch.version ?? null, patch.commitId ?? null, at, releaseId);
    this.conn.changed('releases', releaseId);
  }

  /** Records the owner's "Not yet" at the gate, with their note (null for none); the release keeps waiting. */
  markNotYet(releaseId: string, note: string | null, at: number): void {
    this.conn.prepare(MARK_NOT_YET).run(note, at, releaseId);
    this.conn.changed('releases', releaseId);
  }

  /** Forgets a "Not yet" once the owner says go. */
  clearNotYet(releaseId: string, at: number): void {
    this.conn.prepare(CLEAR_NOT_YET).run(at, releaseId);
    this.conn.changed('releases', releaseId);
  }

  /** Records the publish phase the release is in; null clears it. */
  setPhase(releaseId: string, phase: string | null, at: number): void {
    this.conn.prepare(SET_PHASE).run(phase, at, releaseId);
    this.conn.changed('releases', releaseId);
  }

  /** Pins the version and commit the release publishes, without moving its state. */
  pin(releaseId: string, pinned: { readonly version?: string; readonly commitId?: string }, at: number): void {
    this.conn.prepare(PIN).run(pinned.version ?? null, pinned.commitId ?? null, at, releaseId);
    this.conn.changed('releases', releaseId);
  }

  /** The owner saved a new recipe: every open release not yet publishing to git or the registry takes it. Inside a transaction. */
  refreshOpenTargets(targetJson: string, at: number): void {
    for (const { id } of this.conn.prepare(REFRESH_TARGETS).all(targetJson, at) as { id: string }[]) this.conn.changed('releases', id);
  }

  /**
   * Lets the publish pin the project's recipe afresh (and, with `clearCommit`, the main branch's head afresh) when the
   * release is still safe to refresh; one already at `git` or `push` keeps both. Inside a transaction.
   */
  unpinBeforePublish(releaseId: string, at: number, clearCommit: boolean): void {
    if (this.conn.prepare(UNPIN).get(UNPINNED_TARGET, Number(clearCommit), at, releaseId)) this.conn.changed('releases', releaseId);
  }

  /**
   * The owner dismisses the milestone's open release: its open run (and any open dispatch) ends and the release row is
   * deleted; the runs and slices that named it keep their rows (`ON DELETE SET NULL`). A release being published
   * (`running`) or already out is refused. Answers the dismissed release's id. Inside a transaction.
   */
  dismiss(milestoneId: string, at: number): string {
    const releaseId = this.openFor(milestoneId);
    const release = releaseId === null ? undefined : this.load(releaseId);
    if (!release) throw new Error(`Milestone ${milestoneId} has no open release to dismiss`);
    if (release.state === 'running') throw new Error(`Release ${release.id} is being published and cannot be dismissed now`);
    if (release.state === 'released') throw new Error(`Release ${release.id} is already released`);
    for (const { id } of this.conn.prepare(END_OPEN_DISPATCHES).all(at, release.id) as { id: string }[]) this.conn.changed('step_dispatches', id);
    for (const { id } of this.conn.prepare(STOP_OPEN_RUNS).all(at, release.id) as { id: string }[]) this.conn.changed('runs', id);
    this.conn.prepare('DELETE FROM releases WHERE id = ?').run(release.id);
    this.conn.changed('releases', release.id);
    return release.id;
  }

  /** Ends the run and the release, and moves every completed slice of its milestone to `released`, linked to it. */
  release(release: ReleaseRow, runId: string, at: number): void {
    assertTransition('completed', 'released');
    const moved = this.conn.prepare(RELEASE_SLICES).all(release.id, at, release.milestoneId) as { id: string }[];
    this.conn.prepare(RELEASE_EVENTS).run(JSON.stringify(moved.map(({ id }) => id)), runId, at);
    for (const { id } of moved) this.conn.changed('slices', id);
    this.conn.prepare(`UPDATE releases SET state = 'released', released_at = ?1, updated_at = ?1,
      data_json = json_remove(${DATA}, '$.publishPhase') WHERE id = ?2`).run(at, release.id);
    this.conn.prepare("UPDATE runs SET state = 'completed', ended_at = ?1, updated_at = ?1 WHERE id = ?2").run(at, runId);
    this.conn.changed('releases', release.id);
  }
}
