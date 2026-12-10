// A v2 project's roadmap (plan_milestones, plan_slices + slices, plan_specs, plan_tasks, plan_checks, releases) written
// into v3's milestones, slices, slice_dependencies, slice_checklist, acceptance_checks and releases. Runs on the v3
// connection with the v2 store attached as `v2`, inside the project's migration transaction.
import { isId, SLICE_KINDS } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MigrationReport } from './report';

/** A slice's milestone is the folder its plan lives in: `.relay/milestones/<milestone>/<file>.md`. */
const MILESTONE_FOLDER = /(?:^|\/)milestones\/([^/]+)\/[^/]+$/;
const PURPOSE = /^- Purpose:\s*(.+)$/m;
const KIND = /^kind:\s*(\S+)\s*$/m;

interface PlanSlice {
  list_path: string;
  position: number;
  hex_id: string;
  spec_file: string;
  spec_path: string;
  title: string;
  depends_json: string;
  lanes_json: string;
  uuid: string | null;
  state: string | null;
  core_state: string | null;
  created_at: number | null;
  updated_at: number | null;
  body: string | null;
  front: string | null;
}

/** v2 tables this module reads. */
export const ROADMAP_TABLES = ['plan_milestones', 'plan_slices', 'plan_specs', 'plan_tasks', 'plan_checks', 'slices', 'releases'];

interface ReleaseRow {
  id: string;
  milestone: string;
  title: string;
  state: string;
  version: string | null;
  notes: string;
  runs: string;
  slices_json: string;
  commit_id: string | null;
  created_at: number | null;
  updated_at: number | null;
  released_at: number | null;
}

/** Each migrated slice by its v2 plan path, for the run, event, check and release links that name it by path. */
const SLICE_MAP = `CREATE TEMP TABLE slice_map (spec_path TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, list_path TEXT NOT NULL,
  spec_file TEXT NOT NULL) STRICT`;

const SELECT_PLAN = `SELECT p.list_path, p.position, p.slice_id AS hex_id, p.spec_file, p.spec_path, p.title, p.depends_json, p.lanes_json,
    s.id AS uuid, s.state, s.core_state, s.created_at, s.updated_at, sp.body, sp.front
  FROM v2.plan_slices AS p LEFT JOIN v2.slices AS s ON s.spec_path = p.spec_path LEFT JOIN v2.plan_specs AS sp ON sp.path = p.spec_path
  ORDER BY p.list_path, p.position`;

/**
 * v3 ids are canonical lowercase UUIDs; v2 named milestones by code (`M27`), unbuilt slices by a hex id and decisions by
 * `<milestone>/dN`. A canonical id is kept; any other is hashed with its kind into a UUID (version 8), so every re-run
 * derives the same one. (A decision has no id kind of its own: every kind checks the same canonical form.)
 */
export function canonicalId(kind: 'milestone' | 'slice' | 'decision', value: string): string {
  if (isId('milestone', value)) return value;
  const hex = createHash('sha256').update(`relay-v2:${kind}:${value}`).digest('hex');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Writes the roadmap; returns nothing, but leaves `temp.slice_map` for the rest of the project's migration. */
export function migrateRoadmap(db: DatabaseSync, now: number, report: MigrationReport): void {
  db.exec(SLICE_MAP);
  const milestones = migrateMilestones(db, now);
  const slices = db.prepare(SELECT_PLAN).all() as unknown as PlanSlice[];
  const write = sliceWriter(db, milestones, now, report);
  for (const slice of slices) write(slice);
  migrateDependencies(db, slices, report);
  migratePlanLists(db, report);
  migrateReleases(db, milestones, now, report);
  reportUnplannedSlices(db, report);
}

/**
 * Every v2 milestone under a canonical id, its v2 code kept as `code`; the goal is the `- Purpose:` line of its roadmap
 * section. Returns each milestone's id by its code.
 */
function migrateMilestones(db: DatabaseSync, now: number): Map<string, string> {
  const rows = db.prepare('SELECT id, title, section, position FROM v2.plan_milestones ORDER BY position').all();
  const insert = db.prepare('INSERT INTO milestones (id, code, title, goal, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const ids = new Map<string, string>();
  for (const row of rows) {
    const code = String(row['id']);
    const id = canonicalId('milestone', code);
    const goal = PURPOSE.exec(String(row['section']))?.[1]?.trim() ?? '';
    insert.run(id, code, String(row['title']) || code, goal, Number(row['position']), now, now);
    ids.set(code, id);
  }
  return ids;
}

const milestoneOf = (slice: PlanSlice): string | undefined =>
  MILESTONE_FOLDER.exec(slice.spec_path)?.[1] ?? MILESTONE_FOLDER.exec(slice.list_path)?.[1];

const sliceKind = (front: string | null): string => {
  const kind = KIND.exec(front ?? '')?.[1];
  return kind !== undefined && (SLICE_KINDS as readonly string[]).includes(kind) ? kind : 'feature';
};

/**
 * Writes one slice under one canonical id: the v2 execution record's UUID when it was ever built, else one derived from
 * the plan's hex id. A
 * slice v2 merged is `completed` (or `released`, once its release is read); any other is `planned`.
 */
function sliceWriter(db: DatabaseSync, milestones: ReadonlyMap<string, string>, now: number, report: MigrationReport): (slice: PlanSlice) => void {
  const seen = new Set<string>();
  const map = db.prepare('INSERT INTO temp.slice_map (spec_path, id, list_path, spec_file) VALUES (?, ?, ?, ?)');
  const insert = db.prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, state, created_at, updated_at, spec_markdown,
    lanes_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  return (slice) => {
    const code = milestoneOf(slice);
    const milestone = code === undefined ? undefined : milestones.get(code);
    if (milestone === undefined) {
      report.anomalies.push(`slice ${slice.spec_path} is in no known milestone folder, skipped`);
      return;
    }
    if (seen.has(slice.spec_path)) {
      report.anomalies.push(`slice ${slice.spec_path} is listed twice, kept once`);
      return;
    }
    seen.add(slice.spec_path);
    const id = canonicalId('slice', slice.uuid ?? slice.hex_id);
    map.run(slice.spec_path, id, slice.list_path, slice.spec_file);
    insert.run(id, milestone, slice.title || slice.spec_file, slice.position, sliceKind(slice.front), ...sliceState(slice, now));
  };
}

/** v2's New Core `core_state` is authoritative where `state` may lag behind it. */
const RELEASED_CORE = 'released';
const MERGED_CORE = new Set(['merged', RELEASED_CORE]);

/**
 * A slice's state, created and updated times, plan and lanes: one v2 merged (`state` done, or New Core `core_state`
 * merged or released) is `completed`, or `released` when its core says so; any other is `planned`.
 */
function sliceState(slice: PlanSlice, now: number): [string, number, number, string, string] {
  const merged = slice.state === 'done' || MERGED_CORE.has(slice.core_state ?? '');
  return [slice.core_state === RELEASED_CORE ? 'released' : merged ? 'completed' : 'planned', slice.created_at ?? now, slice.updated_at ?? now, slice.body ?? '', slice.lanes_json];
}

/** v2 names a dependency by its plan file in the same list (or by its path); one that names no slice is reported. */
function migrateDependencies(db: DatabaseSync, slices: readonly PlanSlice[], report: MigrationReport): void {
  const byPath = new Map(db.prepare('SELECT spec_path, id, list_path, spec_file FROM temp.slice_map').all()
    .map((row) => [String(row['spec_path']), row]));
  const byFile = new Map([...byPath.values()].map((row) => [`${String(row['list_path'])}\n${String(row['spec_file'])}`, String(row['id'])]));
  const insert = db.prepare('INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
  for (const slice of slices) {
    const id = byPath.get(slice.spec_path)?.['id'];
    if (id === undefined) continue;
    for (const name of JSON.parse(slice.depends_json) as string[]) {
      const on = byFile.get(`${slice.list_path}\n${name}`) ?? byPath.get(name)?.['id'];
      if (on === undefined || on === id) report.anomalies.push(`slice ${slice.spec_path}: dependency "${name}" names no other slice, dropped`);
      else insert.run(String(id), String(on));
    }
  }
}

/** Each slice's task list and acceptance checks; a check key repeated within a slice is kept once and reported. */
function migratePlanLists(db: DatabaseSync, report: MigrationReport): void {
  db.exec(`INSERT INTO slice_checklist (slice_id, position, text, done)
    SELECT m.id, t.position, t.text, CASE WHEN t.checked THEN 1 ELSE 0 END
    FROM v2.plan_tasks AS t JOIN temp.slice_map AS m ON m.spec_path = t.spec_path WHERE t.text <> '' ORDER BY m.id, t.position`);
  const { offered } = db.prepare(`SELECT count(*) AS offered FROM v2.plan_checks AS c JOIN temp.slice_map AS m ON m.spec_path = c.spec_path
    WHERE c.check_id <> '' AND c.text <> ''`).get() as { offered: number };
  const { changes } = db.prepare(`INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof, met)
    SELECT m.id, c.check_id, c.position, c.text, coalesce(c.kind, 'tests'), CASE WHEN c.checked THEN 1 ELSE 0 END
    FROM v2.plan_checks AS c JOIN temp.slice_map AS m ON m.spec_path = c.spec_path
    WHERE c.check_id <> '' AND c.text <> '' ORDER BY m.id, c.position
    ON CONFLICT (slice_id, check_key) DO NOTHING`).run();
  if (Number(changes) < offered) report.anomalies.push(`${offered - Number(changes)} repeated acceptance check keys kept once`);
}

/**
 * Each v2 release of a known milestone, resumable by its own idempotency key; the slices it lists link to it, and a
 * released one's completed slices are `released`. A released row is kept verbatim; any other is `pending`.
 */
function migrateReleases(db: DatabaseSync, milestones: ReadonlyMap<string, string>, now: number, report: MigrationReport): void {
  const rows = db.prepare(`SELECT id, milestone, title, state, version, notes, runs, slices_json, commit_id, created_at, updated_at, released_at
    FROM v2.releases ORDER BY created_at, id`).all() as unknown as ReleaseRow[];
  const insert = db.prepare(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, notes, commit_id, data_json,
    created_at, updated_at, released_at) VALUES (?, ?, ?, ?, 'v2', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const link = db.prepare(`UPDATE slices SET release_id = ?1, state = CASE WHEN ?2 AND state = 'completed' THEN 'released' ELSE state END,
    updated_at = max(updated_at, ?3) WHERE id IN (SELECT m.id FROM json_each(?4) AS j JOIN temp.slice_map AS m ON m.spec_path = j.value)`);
  for (const row of rows) {
    const milestone = milestones.get(row.milestone);
    if (milestone === undefined) {
      report.anomalies.push(`release ${row.id} of unknown milestone ${row.milestone} skipped`);
      continue;
    }
    const shipped = row.state === 'released';
    // An unshipped v2 release (`ready`, a side-request version, …) waits in v3's own terms: unversioned, and "Not yet"
    // so it never ships by itself before the owner looks at it.
    const data = shipped ? { runs: row.runs } : { runs: row.runs, notYet: true, notYetNote: 'Migrated from v2' };
    insert.run(row.id, milestone, `v2-release:${row.id}`, row.title, shipped ? row.state : 'pending', shipped ? row.version : null, row.notes,
      row.commit_id, JSON.stringify(data), row.created_at ?? now, row.updated_at ?? now, shipped ? row.released_at : null);
    link.run(row.id, shipped ? 1 : 0, shipped ? (row.released_at ?? 0) : 0, row.slices_json);
  }
}

/** v2 execution records with no plan on the roadmap are not carried as slices (their runs keep their history). */
function reportUnplannedSlices(db: DatabaseSync, report: MigrationReport): void {
  const rows = db.prepare(`SELECT s.id, s.spec_path FROM v2.slices AS s
    WHERE NOT EXISTS (SELECT 1 FROM temp.slice_map AS m WHERE m.spec_path = s.spec_path) ORDER BY s.spec_path`).all();
  for (const row of rows) report.anomalies.push(`slice record ${String(row['id'])} (${String(row['spec_path'])}) has no plan, not carried`);
}
