// A train release as `project.db` keeps it: the `releases` row (its idempotency key, notes and version), the
// release run linked by `runs.release_id` with the workflow snapshot it started on, and that run's step dispatches.
// Every write runs inside the caller's `BEGIN IMMEDIATE`; nothing a resumed release needs lives only in memory.
import { assertTransition, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, OPEN_RELEASE } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { Listeners } from '../events/subscription';
import { triggerReceiver, type ProjectConnection } from '../events/listeners';
import { rollUpTurns } from '../pipeline/runtime';
import { applyImageOverrides, validateImageOverrides, type ImageOverrides, type PublishedImage, type PublishPlan } from './publish-plan';

/** Where a release stands, as its row shows it; which steps are done is read from its run's dispatches. */
export type ReleaseState = 'pending' | 'running' | 'awaiting_gate' | 'held' | 'released';

/** One release with its open run (null before it starts or once it has ended). */
export interface ReleaseRow {
  readonly id: string;
  /** The milestone an auto-cut release was made for; null for a manual train, which may span several. */
  readonly milestoneId: string | null;
  readonly idempotencyKey: string;
  readonly state: ReleaseState;
  readonly version: string | null;
  readonly notes: string;
  /** Who wrote `notes`: the release-notes step, or the owner (whose edit later steps never overwrite). */
  readonly notesSource: 'llm' | 'owner';
  /** The publish phase reached (`$.publishPhase`), null before any. */
  readonly publishPhase: string | null;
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
  readonly baseVersion?: string;
  readonly commitId?: string | null;
}

const TARGET = '(SELECT target_branch FROM project_settings WHERE id = 1)';

/**
 * A completed slice eligible to ride a train: no open/closed PR, and landed on the target branch, or with no branch
 * recorded (legacy). With no `target_branch` set the target is the repository's main branch, whose name lives only in
 * the engine's worktrees, so there a slice is ready unless it still sits on its own milestone's branch (`on_own_branch`).
 */
export const readySlice = (alias = 'slices'): string => {
  const col = (name: string): string => `${alias}.${name}`;
  return `(${col('pr_state')} IS NULL OR ${col('pr_state')} = 'merged') AND (${col('landed_branch')} IS NULL OR CASE WHEN ${TARGET} IS NULL
    THEN ${col('on_own_branch')} = 0 ELSE ${col('landed_branch')} = ${TARGET} END)`;
};

/**
 * The one rule of which slices release `release` (an SQL expression naming its id) ships, as a subquery of slice ids: the
 * completed slices pinned to it, else, for a legacy release that pinned none, its milestone's completed unpinned ones.
 * Notes, version and the release itself all read this, so a slice finished after the pin never slips in.
 */
export const releaseMembers = (release: string): string => `SELECT id FROM slices WHERE release_id = ${release} AND state = 'completed'
  UNION ALL SELECT l.id FROM releases AS legacy JOIN slices AS l ON l.milestone_id = legacy.milestone_id
    WHERE legacy.id = ${release} AND l.state = 'completed' AND l.release_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM slices WHERE release_id = ${release})`;

/** Whether a release row's extra JSON marks it deferred by the owner ("Not yet"). */
export const RELEASE_NOT_YET = `coalesce(CASE WHEN json_valid(data_json) THEN json_extract(data_json, '$.notYet') END, 0) = 1`;

/** Single Active Train invariant: no release is open (`updated_at >= 0` steers SQLite to SEARCH `releases_open`). */
const NO_OPEN_RELEASE = `NOT EXISTS (SELECT 1 FROM releases WHERE ${OPEN_RELEASE} AND updated_at >= 0)`;

/** A slice id for individual completions and PRs, or the milestone for a combined landing. */
export type ReleaseSource = string | { readonly milestoneId: string };

/** Check the whole milestone once, even when a combined landing moved many slices. */
const syncSql = (candidate: string) => `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
  SELECT ?1, m.id, m.id || ':' || ((SELECT count(*) FROM releases AS n WHERE n.milestone_id = m.id) + 1), m.title, ?3, 'pending', ?4, ?4
  FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id
  WHERE s.id = ${candidate} AND s.state = 'completed' AND s.release_id IS NULL AND ${readySlice('s')}
    AND (SELECT release_policy FROM project_settings WHERE id = 1) = 'auto_on_milestone'
    AND NOT EXISTS (SELECT 1 FROM slices AS o WHERE o.milestone_id = m.id AND (o.state NOT IN ('completed', 'released') OR (o.state = 'completed' AND NOT (${readySlice('o')}))))
    AND ${NO_OPEN_RELEASE}
  RETURNING id, milestone_id AS milestoneId`;

const SYNC_SLICE = syncSql('?2');
const SYNC_MILESTONE = syncSql(`(SELECT id FROM slices
  WHERE milestone_id = ?2 AND state = 'completed' AND release_id IS NULL LIMIT 1)`);

/** A manual train: a pending release with no milestone, made only while no release is open and some ready slice is unpinned. */
const CUT_TRAIN = `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
  SELECT ?1, NULL, 'train:' || ?1, ?2, ?3, 'pending', ?4, ?4
  WHERE EXISTS (SELECT 1 FROM slices WHERE state = 'completed' AND release_id IS NULL AND ${readySlice()})
    AND ${NO_OPEN_RELEASE}
  RETURNING id`;

/** Pins the ready slices (completed, unpinned, merged onto target branch), of one milestone (`?3`) or every milestone (`?3` null). */
const PIN_SLICES = `UPDATE slices SET release_id = ?1, updated_at = ?2
  WHERE state = 'completed' AND release_id IS NULL AND ${readySlice()} AND (?3 IS NULL OR milestone_id = ?3) RETURNING id`;

const LOAD = `SELECT r.id, r.milestone_id AS milestoneId, r.idempotency_key AS idempotencyKey, r.state, r.version, r.notes,
    u.id AS runId, u.pipeline_json AS workflow, CASE WHEN json_valid(r.data_json) THEN coalesce(r.data_json ->> '$.notesSource', 'llm') ELSE 'llm' END AS notesSource,
    CASE WHEN json_valid(r.data_json) THEN r.data_json ->> '$.publishPhase' END AS publishPhase
  FROM releases AS r LEFT JOIN runs AS u ON u.release_id = r.id AND u.ended_at IS NULL
  WHERE r.id = ?`;

/** The open release a reference names: its own id, or (legacy) the milestone it was made for. */
const OPEN_FOR = `SELECT id FROM releases WHERE (id = ?1 OR milestone_id = ?1) AND ${OPEN_RELEASE} ORDER BY created_at LIMIT 1`;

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

/**
 * The publish phase a release is in (`$.publishPhase`), or none once it is cleared. Past the point of no return it never
 * moves back: a retry of a release whose tag or first images are already out re-enters `build` without un-freezing it.
 */
const NEXT_PHASE = `CASE WHEN (json_extract(${DATA}, '$.publishPhase') = 'push' AND ?1 <> 'push')
    OR (json_extract(${DATA}, '$.publishPhase') = 'git' AND ?1 IN ('build', 'verify')) THEN ${DATA}
  ELSE json_set(${DATA}, '$.publishPhase', ?1) END`;
/** The detail (`?4`) always says what is happening now, so it moves even where the phase stays frozen. */
const SET_PHASE = `UPDATE releases SET data_json = CASE WHEN ?1 IS NULL THEN json_remove(${DATA}, '$.publishPhase', '$.publishDetail')
    WHEN ?4 IS NULL THEN json_remove(${NEXT_PHASE}, '$.publishDetail')
    ELSE json_set(${NEXT_PHASE}, '$.publishDetail', ?4) END, updated_at = ?2 WHERE id = ?3`;

/** Pins what the publish ships: its version and its commit, each kept once set unless given anew. */
const PIN = 'UPDATE releases SET version = coalesce(?1, version), commit_id = coalesce(?2, commit_id), updated_at = ?3 WHERE id = ?4';

/** A dismissed or aborted release's open dispatches end interrupted, and its open runs stopped. */
const END_OPEN_DISPATCHES = `UPDATE step_dispatches SET state = 'ended', outcome = 'interrupted', last_error = ?3,
    updated_at = ?1, ended_at = ?1 WHERE ended_at IS NULL AND run_id IN (SELECT id FROM runs WHERE release_id = ?2 AND ended_at IS NULL) RETURNING id`;
const UNPIN_SLICES = 'UPDATE slices SET release_id = NULL, updated_at = ?1 WHERE release_id = ?2 AND state = \'completed\' RETURNING id';

const STOP_OPEN_RUNS = "UPDATE runs SET state = 'stopped', updated_at = ?1, ended_at = ?1 WHERE release_id = ?2 AND ended_at IS NULL RETURNING id";

/**
 * An open release whose publish has not reached git or the registry: its recipe and commit may still change. Once
 * `publishPhase` is `git` or `push` (or the release is `running`, mid-publish or crash-resuming) both stay frozen.
 */
const SAFE_TO_REFRESH = `${OPEN_RELEASE} AND state IN ('pending', 'awaiting_gate', 'held')
  AND coalesce(json_extract(${DATA}, '$.publishPhase'), '') NOT IN ('git', 'push')`;

/** The owner's own notes: only while the release is safe to refresh, and they then stay theirs. */
const EDIT_NOTES = `UPDATE releases SET notes = ?1, data_json = json_remove(json_set(${DATA}, '$.notesSource', 'owner'), '$.notesModel'), updated_at = ?2
  WHERE id = ?3 AND ${SAFE_TO_REFRESH} RETURNING id`;

/** The version the notes were drafted for, which they may name. */
const SAVE_NOTES_VERSION = `UPDATE releases SET data_json = json_set(${DATA}, '$.notesVersion', ?1) WHERE id = ?2`;
const SAVE_BASE_VERSION = `UPDATE releases SET data_json = json_set(${DATA}, '$.baseVersion', ?1) WHERE id = ?2`;

/** The adapter of the one step that publishes, whatever the workflow names that step. */
export const PUBLISH_ADAPTER = 'release-publish';

/** The open run's publish step has not succeeded. A command or `none` deployment records no `publishPhase`, so only this says its version is out. */
const NOT_PUBLISHED = `NOT EXISTS (SELECT 1 FROM runs AS u JOIN step_dispatches AS d ON d.run_id = u.id JOIN json_each(u.pipeline_json, '$.steps') AS s
    ON s.value ->> '$.step_name' = d.step_name
  WHERE u.release_id = releases.id AND u.ended_at IS NULL AND d.outcome = 'succeeded' AND s.value ->> '$.adapter' = '${PUBLISH_ADAPTER}')`;

/** The owner's chosen version, kept over what later steps name; a different one drops the image plan, whose tags named the old. */
const SET_VERSION = `UPDATE releases SET version = ?1, updated_at = ?2,
    data_json = json_set(CASE WHEN version IS ?1 THEN ${DATA} ELSE json_remove(${DATA}, '$.publishPlan') END, '$.versionSource', 'owner')
  WHERE id = ?3 AND ${SAFE_TO_REFRESH} AND ${NOT_PUBLISHED} RETURNING id`;

/** Versions of the releases still open (through `releases_open`), other than this one: a version one of them holds is taken. */
export const OPEN_VERSIONS = `SELECT version FROM releases WHERE ${OPEN_RELEASE} AND id <> ? AND version IS NOT NULL`;

/** The target a release carries until the publish pins the project's recipe (`pinRecipe`): anything but a JSON object. */
const UNPINNED_TARGET = 'none';

/**
 * A release taking a new recipe forgets the plan it computed for the old one (which images it pushes and what the registry
 * held), and keeps the owner's image choices only for the companions the new recipe still has.
 */
const REFRESH_TARGETS = `UPDATE releases SET target = ?1, updated_at = ?2, data_json = json_set(json_remove(${DATA}, '$.publishPlan'), '$.publishOverrides',
    json(coalesce((SELECT json_group_object(o.key, json(CASE WHEN o.value THEN 'true' ELSE 'false' END)) FROM json_each(${DATA}, '$.publishOverrides') AS o
      WHERE o.key IN (SELECT json_extract(c.value, '$.id') FROM json_each(?1, '$.companions') AS c)), '{}')))
  WHERE ${SAFE_TO_REFRESH} AND target <> ?1 RETURNING id`;

/**
 * An open release whose publish has not started yet: the owner may choose companion images while `release_notes` or
 * `verify` runs before the gate, or while waiting at the gate / held before `git` or `push`.
 */
const SAFE_FOR_OVERRIDES = `${OPEN_RELEASE}
  AND coalesce(json_extract(${DATA}, '$.publishPhase'), '') NOT IN ('git', 'push')
  AND (
    state IN ('pending', 'awaiting_gate', 'held')
    OR (
      state = 'running'
      AND json_extract(${DATA}, '$.publishPhase') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM runs AS u JOIN step_dispatches AS d ON d.run_id = u.id
        WHERE u.release_id = releases.id AND u.ended_at IS NULL
          AND (d.step_name = 'publish' OR (d.step_type = 'gate' AND d.outcome = 'succeeded'))
      )
    )
  )`;

/** The plan of which images the release pushes, and the owner's choices over it, as stored. */
const READ_PLAN = `SELECT CASE WHEN json_valid(data_json) THEN data_json ->> '$.publishPlan' END AS plan,
    CASE WHEN json_valid(data_json) THEN data_json ->> '$.publishOverrides' END AS overrides FROM releases WHERE id = ?`;
const SAVE_PLAN = `UPDATE releases SET data_json = json_set(${DATA}, '$.publishPlan', json(?1)), updated_at = ?2 WHERE id = ?3 AND ${SAFE_TO_REFRESH} RETURNING id`;
const SAVE_OVERRIDES = `UPDATE releases SET data_json = json_set(${DATA}, '$.publishOverrides', json(?1)), updated_at = ?2 WHERE id = ?3 AND ${SAFE_FOR_OVERRIDES} RETURNING id`;
const READ_PUBLISHED = "SELECT CASE WHEN json_valid(data_json) THEN data_json ->> '$.publishedImages' END AS images FROM releases WHERE id = ?";
/** Unlike the plan, written while the release publishes: an image's record must outlive a crash in the very push phase it is made in. */
const SAVE_PUBLISHED = `UPDATE releases SET data_json = json_set(${DATA}, '$.publishedImages', json(?1)), updated_at = ?2 WHERE id = ?3 RETURNING id`;
/** Whether the release may have companion images its gate must plan before it can go: its pinned recipe has some, or it pins none yet. */
const MAY_HAVE_COMPANIONS = `SELECT CASE WHEN json_valid(target) THEN coalesce(json_array_length(target ->> '$.companions') > 0, 0) ELSE 1 END AS may FROM releases WHERE id = ?`;
/** The commit of the newest shipped release: what the next one's changes are measured from. */
const LAST_SHIPPED = 'SELECT commit_id AS commitId FROM releases WHERE released_at IS NOT NULL AND commit_id IS NOT NULL ORDER BY released_at DESC, id DESC LIMIT 1';
/** Shipped releases newest-first with their published image statuses, for per-companion drift baselines. */
const SHIPPED_IMAGES = `SELECT commit_id AS commitId,
    CASE WHEN json_valid(data_json) THEN data_json ->> '$.publishedImages' END AS images
  FROM releases WHERE released_at IS NOT NULL AND commit_id IS NOT NULL ORDER BY released_at DESC, id DESC`;
const SAVED_DEPLOYMENT = "SELECT config_json AS config FROM project_integrations WHERE area = 'deployment'";
const LEGACY_DEPLOYMENT = 'SELECT release_target AS value FROM project_settings WHERE id = 1';
/** Unpinning takes the plan with it: it was made for the recipe and head commit being let go, and is planned again before the release publishes. */
const UNPIN = `UPDATE releases SET target = ?1, commit_id = NULL, data_json = json_remove(${DATA}, '$.publishPlan'), updated_at = ?2
  WHERE id = ?3 AND ${SAFE_TO_REFRESH} AND ${NOT_PUBLISHED} RETURNING id`;
/** A check passed on the commit an unpin lets go, so it runs again; interrupted, so it is not charged to the step's retries. */
const SUPERSEDE_CHECKS = `UPDATE step_dispatches SET outcome = 'interrupted', last_error = 'Superseded: the retry takes the main branch afresh', updated_at = ?1
  WHERE outcome = 'succeeded' AND step_type = 'command' AND run_id IN (SELECT id FROM runs WHERE ended_at IS NULL
    AND release_id = ?2) RETURNING id`;
/** Every open release not yet publishing lets go of its pinned recipe (and the plan made for it), keeping its commit and the owner's image choices. */
const UNPIN_OPEN = `UPDATE releases SET target = ?1, data_json = json_remove(${DATA}, '$.publishPlan'), updated_at = ?2
  WHERE ${SAFE_TO_REFRESH} AND target <> ?1 RETURNING id`;
const READ_TARGET = 'SELECT target FROM releases WHERE id = ?';

/** Moves the release's slices (`releaseMembers`) to `released`. */
const RELEASE_SLICES = `UPDATE slices SET state = 'released', release_id = ?1, updated_at = ?2
  WHERE id IN (${releaseMembers('?1')}) RETURNING id`;
const FINISHED_MILESTONES = `WITH members(id) AS MATERIALIZED (${releaseMembers('?1')})
  SELECT s.milestone_id AS id FROM slices AS s WHERE s.id IN members AND s.milestone_id IS NOT NULL
  GROUP BY s.milestone_id HAVING NOT EXISTS (SELECT 1 FROM slices AS o WHERE o.milestone_id = s.milestone_id
    AND o.state <> 'released' AND o.id NOT IN members) ORDER BY s.milestone_id`;

const RELEASE_EVENTS = `INSERT INTO pipeline_events (slice_id, run_id, kind, from_state, to_state, at)
  SELECT value, ?2, 'released', 'completed', 'released', ?3 FROM json_each(?1)`;

/** Companion ids declared in a stored target JSON object, or null when `raw` is not a JSON object. */
function companionIdsOfJson(raw: string | null): string[] | null {
  if (!raw?.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as { companions?: unknown };
    if (!Array.isArray(parsed.companions)) return [];
    return parsed.companions.flatMap((entry) =>
      typeof entry === 'object' && entry !== null && typeof (entry as { id?: unknown }).id === 'string' ? [(entry as { id: string }).id] : []);
  } catch {
    return null;
  }
}

/** Map of image id to recorded status from `$.publishedImages`, or null for a pre-companion release without an image list. */
function publishedStatusMap(raw: string | null): Map<string, string> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const map = new Map<string, string>();
    for (const entry of parsed) {
      if (typeof entry === 'object' && entry !== null) {
        const { id, status } = entry as { id?: unknown; status?: unknown };
        if (typeof id === 'string' && typeof status === 'string') map.set(id, status);
      }
    }
    return map;
  } catch {
    return null;
  }
}

export class ReleaseStore {
  constructor(private readonly conn: ProjectConnection) {}

  /** A slice completion or a whole milestone landing can qualify one train in the caller's transaction. */
  sync(source: ReleaseSource, target: string, at: number): string | null {
    const bySlice = typeof source === 'string';
    const statement = this.conn.prepare(bySlice ? SYNC_SLICE : SYNC_MILESTONE);
    const row = statement.get(randomUUID(), bySlice ? source : source.milestoneId, target, at) as { id: string; milestoneId: string } | undefined;
    if (!row) return null;
    this.pinReady(row.id, row.milestoneId, at);
    this.conn.changed('releases', row.id);
    return row.id;
  }

  /**
   * The owner cuts a train: a pending release pinning every slice that is ready now (completed, on no release),
   * whichever its milestone; later completions wait for the next train. Null when nothing is ready. Inside a transaction.
   */
  cutTrain(target: string, title: string, at: number): string | null {
    const row = this.conn.prepare(CUT_TRAIN).get(randomUUID(), title, target, at) as { id: string } | undefined;
    if (!row) return null;
    this.pinReady(row.id, null, at);
    this.conn.changed('releases', row.id);
    return row.id;
  }

  private pinReady(releaseId: string, milestoneId: string | null, at: number): void {
    for (const { id } of this.conn.prepare(PIN_SLICES).all(releaseId, at, milestoneId) as { id: string }[]) this.conn.changed('slices', id);
  }

  load(releaseId: string): ReleaseRow | undefined {
    const row = this.conn.prepare(LOAD).get(releaseId) as (Omit<ReleaseRow, 'workflow'> & { workflow: string | null }) | undefined;
    if (!row) return undefined;
    return { ...row, workflow: row.workflow === null ? null : JSON.parse(row.workflow) as Workflow };
  }

  /** The open release `ref` names (its id, or the milestone it was made for), or null. */
  openFor(ref: string): string | null {
    return (this.conn.prepare(OPEN_FOR).get(ref) as { id: string } | undefined)?.id ?? null;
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
    this.conn.prepare(`UPDATE releases SET state = ?, notes = CASE WHEN (${DATA}) ->> '$.notesSource' = 'owner' THEN notes ELSE coalesce(?, notes) END,
      version = CASE WHEN (${DATA}) ->> '$.versionSource' = 'owner' THEN version ELSE coalesce(?, version) END,
      commit_id = coalesce(?, commit_id), updated_at = ? WHERE id = ?`)
      .run(state, patch.notes ?? null, patch.version ?? null, patch.commitId ?? null, at, releaseId);
    if (patch.baseVersion !== undefined) this.conn.prepare(SAVE_BASE_VERSION).run(patch.baseVersion, releaseId);
    if (patch.notes !== undefined && patch.version !== undefined) this.conn.prepare(SAVE_NOTES_VERSION).run(patch.version, releaseId);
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

  /** Records the publish phase the release is in, and what exactly it is doing; a null phase clears both. */
  setPhase(releaseId: string, phase: string | null, at: number, detail: string | null = null): void {
    this.conn.prepare(SET_PHASE).run(phase, at, releaseId, detail);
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
   * The owner dropped the project's saved deployment: every open release not yet publishing lets go of the recipe it pinned,
   * which its gate or publish pins afresh from what the repository suggests. Inside a transaction.
   */
  unpinOpenTargets(at: number): void {
    for (const { id } of this.conn.prepare(UNPIN_OPEN).all(UNPINNED_TARGET, at) as { id: string }[]) this.conn.changed('releases', id);
  }

  /** The release's pinned recipe as stored (the unpinned marker before its gate or publish pins one), null when it is gone. */
  pinnedTarget(releaseId: string): string | null {
    return (this.conn.prepare(READ_TARGET).get(releaseId) as { target: string } | undefined)?.target ?? null;
  }

  /** The plan of which images the release pushes, null when it has none (a single-image release, or a gate not yet reached). */
  publishPlan(releaseId: string): PublishPlan | null {
    const { plan } = this.readPlan(releaseId);
    return plan === null ? null : JSON.parse(plan) as PublishPlan;
  }

  /** The owner's image choices kept on the release, by companion id. */
  publishOverrides(releaseId: string): ImageOverrides {
    const { overrides } = this.readPlan(releaseId);
    return overrides === null ? {} : JSON.parse(overrides) as ImageOverrides;
  }

  private readPlan(releaseId: string): { plan: string | null; overrides: string | null } {
    return (this.conn.prepare(READ_PLAN).get(releaseId) as { plan: string | null; overrides: string | null } | undefined) ?? { plan: null, overrides: null };
  }

  /** Whether the release's pinned recipe has companion images, or it has pinned none yet (so it may). */
  mayHaveCompanions(releaseId: string): boolean {
    return (this.conn.prepare(MAY_HAVE_COMPANIONS).get(releaseId) as { may: number } | undefined)?.may === 1;
  }

  /** The commit of the newest shipped release, null when none has shipped. */
  lastShippedCommit(): string | null {
    return (this.conn.prepare(LAST_SHIPPED).get() as { commitId: string } | undefined)?.commitId ?? null;
  }

  /**
   * For each companion id, the commit of the newest shipped release where that companion was actually pushed — walking
   * backward past releases where it was `"skipped"` and stopping at a `"pushed"` entry or a pre-companion release without
   * an entry for that id. Null when no such shipped release exists.
   */
  lastPushedCommits(companionIds: readonly string[]): Readonly<Record<string, string | null>> {
    const result: Record<string, string | null> = {};
    if (companionIds.length === 0) return result;
    const remaining = new Set(companionIds);
    for (const id of remaining) result[id] = null;
    for (const row of this.conn.prepare(SHIPPED_IMAGES).iterate() as Iterable<{ commitId: string; images: string | null }>) {
      const statusById = publishedStatusMap(row.images);
      for (const id of remaining) {
        const status = statusById?.get(id);
        if (status === 'skipped') continue;
        result[id] = row.commitId;
        remaining.delete(id);
      }
      if (remaining.size === 0) break;
    }
    return result;
  }

  /** Companion ids from the release's pinned target, or from the project's saved deployment while unpinned. */
  private companionIdsFor(releaseId: string): string[] | null {
    const pinned = companionIdsOfJson(this.pinnedTarget(releaseId));
    if (pinned !== null) return pinned;
    const row = this.conn.prepare(SAVED_DEPLOYMENT).get() as { config: string } | undefined;
    if (row) return companionIdsOfJson(row.config);
    const legacy = (this.conn.prepare(LEGACY_DEPLOYMENT).get() as { value: string | null }).value;
    return companionIdsOfJson(legacy);
  }

  /** The images the release has pushed or left out so far (`$.publishedImages`), in the order they were recorded. */
  publishedImages(releaseId: string): readonly PublishedImage[] {
    const { images } = (this.conn.prepare(READ_PUBLISHED).get(releaseId) as { images: string | null } | undefined) ?? { images: null };
    return images === null ? [] : JSON.parse(images) as PublishedImage[];
  }

  /** Keeps `image` among the release's published images, replacing an earlier record of the same image id. Inside a transaction. */
  recordPublishedImage(releaseId: string, image: PublishedImage, at: number): void {
    const kept = this.publishedImages(releaseId);
    const next = kept.some(({ id }) => id === image.id) ? kept.map((held) => (held.id === image.id ? image : held)) : [...kept, image];
    if (!this.conn.prepare(SAVE_PUBLISHED).get(JSON.stringify(next), at, releaseId)) throw new Error(`No release ${releaseId}`);
    this.conn.changed('releases', releaseId);
  }

  /** Keeps `plan` as the release's publish plan; refused once the release is publishing to git or the registry. Inside a transaction. */
  savePublishPlan(releaseId: string, plan: PublishPlan, at: number): void {
    if (!this.conn.prepare(SAVE_PLAN).get(JSON.stringify(plan), at, releaseId)) throw new Error(`Release ${releaseId} cannot have its images changed now`);
    this.conn.changed('releases', releaseId);
  }

  /**
   * The owner's choice of companion images for the open release `ref` (its id, or legacy its milestone's): merged over
   * any earlier choices, validated against the release's plan (or, pre-gate while `publishPlan` is null, against its
   * pinned/saved deployment companions), and saved. Refuses `primary: false` and unknown ids, changing nothing.
   * Answers the release's id. Inside a transaction.
   */
  applyImageOverrides(ref: string, overrides: ImageOverrides, at: number): string {
    const releaseId = this.openFor(ref);
    if (releaseId === null) throw new Error(`${ref} has no release with images to choose from`);
    const plan = this.publishPlan(releaseId);
    const merged = { ...this.publishOverrides(releaseId), ...overrides };
    if (plan === null) {
      const companions = this.companionIdsFor(releaseId);
      if (companions === null || companions.length === 0) throw new Error(`${ref} has no release with images to choose from`);
      validateImageOverrides(['primary', ...companions], merged);
      if (!this.conn.prepare(SAVE_OVERRIDES).get(JSON.stringify(merged), at, releaseId)) throw new Error(`Release ${releaseId} cannot have its images changed now`);
      this.conn.changed('releases', releaseId);
      return releaseId;
    }
    const applied = applyImageOverrides(plan, merged);
    if (!this.conn.prepare(SAVE_OVERRIDES).get(JSON.stringify(merged), at, releaseId)) throw new Error(`Release ${releaseId} cannot have its images changed now`);
    this.savePublishPlan(releaseId, applied, at);
    return releaseId;
  }

  /**
   * Lets a retried release pin the project's recipe and the main branch's head afresh, dropping the plan made for the old
   * ones, when it is still safe to refresh; one already at `git` or `push`, or whose publish step succeeded, keeps all
   * three. A check that passed on the old head runs again. Inside a transaction.
   */
  unpinForRetry(releaseId: string, at: number): void {
    if (!this.conn.prepare(UNPIN).get(UNPINNED_TARGET, at, releaseId)) return;
    for (const { id } of this.conn.prepare(SUPERSEDE_CHECKS).all(at, releaseId) as { id: string }[]) this.conn.changed('step_dispatches', id);
    this.conn.changed('releases', releaseId);
  }

  /**
   * The owner edits the release's notes in place; they stay theirs (`notesSource: 'owner'`). Refused once the release is
   * publishing (running, or at `git`/`push`) or out. Inside a transaction.
   */
  editNotes(ref: string, notes: string, at: number): void {
    const releaseId = this.openFor(ref);
    if (releaseId === null || !this.conn.prepare(EDIT_NOTES).get(notes, at, releaseId)) throw new Error(`Release ${ref} cannot have its notes edited now`);
    this.conn.changed('releases', releaseId);
  }

  /**
   * The owner chooses the open release's version (already normalised, and free of tags); refused once it is publishing,
   * published or out, or when another open release took the version since it was checked. Inside a transaction.
   */
  setVersion(ref: string, version: string, at: number): void {
    const releaseId = this.openFor(ref);
    const held = this.conn.prepare(OPEN_VERSIONS).all(releaseId ?? '') as { version: string }[];
    if (held.some((other) => other.version === version || `v${other.version}` === version)) throw new Error(`Version ${version} is already taken by a release or git tag`);
    if (releaseId === null || !this.conn.prepare(SET_VERSION).get(version, at, releaseId)) throw new Error(`Release ${ref} cannot have its version changed now`);
    this.conn.changed('releases', releaseId);
  }

  /**
   * The owner dismisses the open release `ref`: its open run (and any open dispatch) ends, its slices are unpinned and
   * the release row deleted; the runs that named it keep their rows (`ON DELETE SET NULL`). A release being published
   * (`running`), past the point of no return (`publishPhase` `'git'` or `'push'`), or already out is refused. Answers
   * the dismissed release's id. Inside a transaction.
   */
  dismiss(ref: string, at: number): string {
    const release = this.openRelease(ref, 'dismiss');
    if (release.state === 'running') throw new Error(`Release ${release.id} is being published and cannot be dismissed now`);
    if (release.publishPhase === 'git' || release.publishPhase === 'push') {
      throw new Error(`Release ${release.id} has reached ${release.publishPhase} and cannot be dismissed`);
    }
    this.remove(release, 'The owner dismissed the release', at);
    return release.id;
  }

  /**
   * The owner aborts the open release `ref`, even mid-publish while nothing has reached git or the registry; once
   * `publishPhase` is `git` or `push` it is refused. Answers the aborted release's id and the dispatches it ended, for the
   * caller to cancel in flight. Inside a transaction.
   */
  abort(ref: string, at: number): { readonly id: string; readonly dispatchIds: readonly string[] } {
    const release = this.openRelease(ref, 'abort');
    if (release.publishPhase === 'git' || release.publishPhase === 'push') throw new Error(`Release ${release.id} has reached ${release.publishPhase} and cannot be aborted`);
    return { id: release.id, dispatchIds: this.remove(release, 'The owner aborted the release', at) };
  }

  private openRelease(ref: string, verb: string): ReleaseRow {
    const releaseId = this.openFor(ref);
    const release = releaseId === null ? undefined : this.load(releaseId);
    if (!release) throw new Error(`${ref} has no open release to ${verb}`);
    return release;
  }

  private remove(release: ReleaseRow, reason: string, at: number): string[] {
    const ended = (this.conn.prepare(END_OPEN_DISPATCHES).all(at, release.id, reason) as { id: string }[]).map(({ id }) => id);
    for (const id of ended) this.conn.changed('step_dispatches', id);
    for (const { id } of this.conn.prepare(STOP_OPEN_RUNS).all(at, release.id) as { id: string }[]) this.conn.changed('runs', id);
    for (const { id } of this.conn.prepare(UNPIN_SLICES).all(at, release.id) as { id: string }[]) this.conn.changed('slices', id);
    this.conn.prepare('DELETE FROM releases WHERE id = ?').run(release.id);
    this.conn.changed('releases', release.id);
    return ended;
  }

  /** Stage large trains before taking the write lock. Recheck their membership under the lock. */
  release(release: ReleaseRow, runId: string, at: number, blobs?: BlobStore, listeners?: Listeners): string[] {
    const { conn } = this;
    if (!blobs && !conn.db.isTransaction) return conn.transaction(() => this.release(release, runId, at, blobs, listeners));
    const finished = () => (conn.prepare(FINISHED_MILESTONES).all(release.id) as { id: string }[]).map(row => row.id);
    const milestoneIds = finished();
    const events = new DomainEventsStore(conn, blobs ?? new BlobStore(tmpdir(), 0));
    const fact = {
      kind: 'release.shipped', subject: release.id, occurrence: 'ship', occurredAt: at, schemaVersion: 1,
      payload: { milestoneIds, version: release.version },
    } as const;
    const commit = (record: (targets: Parameters<DomainEventsStore['record']>[1]) => string) => {
      const targets = [...(conn[triggerReceiver]?.receiver.targets('release_shipped') ?? [])];
      const configRevision = listeners?.get('audit:release_shipped')?.revision('architecture') ?? null;
      if (configRevision !== null) targets.push({ listener: 'audit:release_shipped', destination: 'architecture', configRevision });
      record(targets);
      this.finish(release, runId, at);
      return milestoneIds;
    };
    if (conn.db.isTransaction) return commit(targets => events.record(fact, targets));
    const source = { expected: JSON.stringify(milestoneIds), current: () => JSON.stringify(finished()) };
    return events.withPrepared(fact, source, record => conn.transaction(() => commit(record)));
  }

  private finish(release: ReleaseRow, runId: string, at: number): void {
    assertTransition('completed', 'released');
    const moved = (this.conn.prepare(RELEASE_SLICES).all(release.id, at) as { id: string }[]).map(({ id }) => id);
    const movedJson = JSON.stringify(moved);
    this.conn.prepare(RELEASE_EVENTS).run(movedJson, runId, at);
    for (const id of moved) this.conn.changed('slices', id);
    const result = this.conn.prepare(`UPDATE releases SET state = 'released', released_at = ?1, updated_at = ?1,
      data_json = json_remove(${DATA}, '$.publishPhase', '$.publishDetail')
      WHERE id = ?2 AND released_at IS NULL AND idempotency_key = ?3 AND version IS ?4`)
      .run(at, release.id, release.idempotencyKey, release.version);
    if (!result.changes) throw new Error('Release changed before shipment');
    this.conn.prepare("UPDATE runs SET state = 'completed', ended_at = ?1, updated_at = ?1 WHERE id = ?2").run(at, runId);
    this.conn.changed('releases', release.id);
    this.conn.changed('runs', runId);
  }
}
