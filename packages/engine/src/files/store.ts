// The project's files as one list (`files.list`) and their deletion (`files.delete`). The five kinds live in five flat
// folders; what is attached to them and what made them is read from `project.db` in a few indexed statements, however
// long the project's history, so a listing costs what the files cost.
import { FILES_DELETE_MAX, isRecordPath, problem, RECORD_FOLDER_KIND, RECORD_FOLDERS, recordKindOf, recordTitleOf, type RecordKind, type RpcOutput, type RunId, type TriggerId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { lstat, open, readdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { keptIn } from '../pipeline/kept-records';
import { projectFileLocation, projectUploadsDir } from '../tools/records';
import { parseLivingDoc } from './docs';
import { changingRecords, unindexRecord } from './record-index';

type ProjectFile = RpcOutput<'files.list'>['files'][number];
type Attachment = ProjectFile['attachments'][number];
type Origin = NonNullable<ProjectFile['origin']>;

/** A Living Doc's frontmatter and first lines are all a listing reads of it. */
const DOC_HEAD_BYTES = 4096;
/** The runs whose kept files a listing attributes: the newest finished Playbook runs. */
const RUNS_READ = 200;
/** A file's `.relay-media` companion (frames and thumbnails an upload grew), removed with it. */
const MEDIA_SIDECAR = '.relay-media';

/**
 * Every attachment of the files `?` names (a JSON list of paths), walking `record_attachments_path`, with its owner's place
 * in the roadmap: the milestone by primary key, the slice's number among its milestone's (by position then id, as the plan
 * view numbers them, so slices sharing a position never share a code), and the counts that make the
 * milestone's status (as the plan view derives it: none started is scoped, all released is shipped). A standalone quick
 * task's attachment is kept, with no milestone: dropping it would leave the file looking unattached to clean-up.
 */
const ATTACHMENTS = `SELECT a.path, a.note, a.slice_id AS sliceId, s.title AS sliceTitle,
    (SELECT count(*) FROM slices AS earlier WHERE earlier.milestone_id = m.id
      AND (earlier.position < s.position OR (earlier.position = s.position AND earlier.id < s.id))) + 1 AS sliceNumber,
    m.id AS milestoneId, m.code AS milestoneCode, m.title AS milestoneTitle, m.position AS milestonePosition, m.archived_at IS NOT NULL AS archived,
    (SELECT count(*) FROM slices WHERE milestone_id = m.id) AS total,
    (SELECT count(*) FROM slices INDEXED BY slices_milestone WHERE milestone_id = m.id AND state = 'released') AS released,
    (SELECT count(*) FROM slices INDEXED BY slices_milestone WHERE milestone_id = m.id AND state = 'planned') AS planned
  FROM record_attachments AS a
  LEFT JOIN slices AS s ON s.id = a.slice_id
  LEFT JOIN milestones AS m ON m.id = coalesce(s.milestone_id, a.milestone_id)
  WHERE a.path IN (SELECT value FROM json_each(?))`;
/**
 * The newest finished Playbook runs: the predicate is migration 024's partial index's, spelled exactly and the index named
 * (as the work rail does), so the read walks it and stops at its LIMIT. The `slices_milestone` index is named above for the
 * same reason: the planner would otherwise seek `slices_active` by state and step over every slice of the project.
 */
const RUNS = `SELECT r.id AS runId, r.trigger_id AS triggerId, t.name AS triggerName, t.cron_expr AS schedule,
    coalesce(json_extract(r.pipeline_json, '$.title'), r.workflow_slug, '') AS workflowTitle
  FROM runs AS r INDEXED BY runs_playbook_recent LEFT JOIN workflow_triggers AS t ON t.id = r.trigger_id
  WHERE r.ended_at IS NOT NULL AND r.slice_id IS NULL AND r.workflow_kind = 'thinking'
  ORDER BY r.created_at DESC, r.id DESC LIMIT ${RUNS_READ}`;
/** What the steps of those runs said they kept (`PlaybookRunner` opens a step's summary with its "Kept …" lines), through `step_dispatches`' unique index on `run_id`. */
const KEPT_BY = "SELECT run_id AS runId, summary FROM step_dispatches WHERE run_id IN (SELECT value FROM json_each(?)) AND summary LIKE 'Kept %' ORDER BY run_id";
const RETENTION = 'SELECT file_retention_days AS days FROM project_settings WHERE id = 1';
const DETACH = 'DELETE FROM record_attachments WHERE path IN (SELECT value FROM json_each(?)) RETURNING id, milestone_id AS milestoneId, slice_id AS sliceId';
const BUMP = (table: 'milestones' | 'slices'): string => `UPDATE ${table} SET revision = revision + 1, updated_at = ?1 WHERE id IN (SELECT value FROM json_each(?2)) RETURNING id`;

interface AttachmentRow {
  readonly path: string;
  readonly note: string;
  readonly sliceId: string | null;
  readonly sliceTitle: string | null;
  readonly sliceNumber: number;
  readonly milestoneId: string | null;
  readonly milestoneCode: string | null;
  readonly milestoneTitle: string | null;
  readonly milestonePosition: number | null;
  readonly archived: number;
  readonly total: number;
  readonly released: number;
  readonly planned: number;
}

interface RunRow {
  readonly runId: RunId;
  readonly triggerId: TriggerId | null;
  readonly triggerName: string | null;
  readonly schedule: string | null;
  readonly workflowTitle: string;
}

/** The folder a kind's files are in: uploads stay beside `records/`, every other kind is inside it. */
const folderOf = (recordsDir: string, folder: (typeof RECORD_FOLDERS)[number]): string => (folder === 'uploads' ? projectUploadsDir(recordsDir) : join(recordsDir, folder));

const noEntry = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** The head of `file`: what a Living Doc's listing reads, never the whole of a long one. */
async function headOf(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(DOC_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, DOC_HEAD_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** One folder's files, newest first: a missing folder holds none, and a folder, link or odd name inside it is no file. */
/** A folder or file the system would not open: the system's own text (it names the path) stays in the details, not the sentence the owner reads. */
const unreadable = (error: unknown): Error => problem('files_unreadable', undefined, error instanceof Error ? error.message : String(error));

async function scanFolder(recordsDir: string, folder: (typeof RECORD_FOLDERS)[number]): Promise<Omit<ProjectFile, 'attachments' | 'origin'>[]> {
  const dir = folderOf(recordsDir, folder);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if (noEntry(error)) return [];
    throw unreadable(error);
  });
  const names = entries.filter((entry) => entry.isFile() && recordKindOf(`${folder}/${entry.name}`) !== undefined).map((entry) => entry.name);
  const files = await Promise.all(names.map(async (name) => {
    const path = `${folder}/${name}`;
    const kind = RECORD_FOLDER_KIND[folder];
    // a file deleted between the folder read and this (a concurrent delete or cleanup) is skipped, not a failed listing
    const info = await lstat(join(dir, name)).catch((error: unknown) => {
      if (noEntry(error)) return null;
      throw unreadable(error);
    });
    if (info === null) return null;
    // A doc that cannot be read is still listed, as the plain file it is: its title from its name, no summary.
    const doc = kind === 'doc' ? parseLivingDoc(path, await headOf(join(dir, name)).catch(() => '')) : undefined;
    return {
      path, kind, name, title: doc?.title ?? recordTitleOf(path), summary: doc === undefined ? null : doc.summary, alwaysInclude: doc?.alwaysInclude ?? false,
      bytes: info.size, mtimeMs: Math.floor(info.mtimeMs),
    };
  }));
  return files.filter((file) => file !== null);
}

/** A milestone's status from its slices' counts, as the plan view derives it; a standalone task has none. */
function statusOf({ milestoneId, total, released, planned }: AttachmentRow): Attachment['milestoneStatus'] {
  if (milestoneId === null) return null;
  return total > 0 && released === total ? 'shipped' : planned === total ? 'scoped' : 'active';
}

function attachmentOf(row: AttachmentRow): Attachment {
  const base = {
    milestoneId: row.milestoneId, milestoneCode: row.milestoneCode, milestoneTitle: row.milestoneTitle, milestoneStatus: statusOf(row),
    milestoneArchived: row.archived === 1, milestonePosition: row.milestonePosition, note: row.note,
  };
  // the table's CHECK gives an attachment with no slice a milestone, whose row holds its id and title
  if (row.sliceId === null) return { target: 'milestone', id: row.milestoneId!, code: row.milestoneCode, title: row.milestoneTitle!, ...base };
  const number = String(row.sliceNumber).padStart(2, '0');
  return { target: 'slice', id: row.sliceId, code: row.milestoneCode === null ? null : `${row.milestoneCode}/${number}`, title: row.sliceTitle ?? '', ...base };
}

/** Where an attachment comes in its milestone's: the milestone's own first, then each slice by its number. */
const placeIn = (row: AttachmentRow): number => (row.sliceId === null ? 0 : row.sliceNumber);

/** SQLite's binary text order, which the plan view's `ORDER BY m.position, m.id` uses (unlike `localeCompare`). */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A standalone task comes after every milestone. */
const milestonePlace = (row: AttachmentRow): number => row.milestonePosition ?? Number.MAX_SAFE_INTEGER;

/** Each listed file's attachments, in roadmap order (milestones by position then id, as the plan view orders them). */
function attachmentsByPath(conn: SqlConnection, paths: readonly string[]): Map<string, Attachment[]> {
  const byPath = new Map<string, Attachment[]>();
  const rows = conn.prepare(ATTACHMENTS).all(JSON.stringify(paths)) as unknown as AttachmentRow[];
  for (const row of rows.sort((a, b) => milestonePlace(a) - milestonePlace(b) || byText(a.milestoneId ?? '', b.milestoneId ?? '') || placeIn(a) - placeIn(b))) {
    byPath.set(row.path, [...byPath.get(row.path) ?? [], attachmentOf(row)]);
  }
  return byPath;
}

/** What made each file the newest Playbook runs kept (a trigger's run, or one started by hand), by path; the newest run wins. */
function originsByPath(conn: SqlConnection): Map<string, Origin> {
  const runs = conn.prepare(RUNS).all() as unknown as RunRow[];
  const origins = new Map<string, Origin>();
  if (runs.length === 0) return origins;
  const summaries = new Map<string, string[]>();
  for (const { runId, summary } of conn.prepare(KEPT_BY).all(JSON.stringify(runs.map((run) => run.runId))) as { runId: string; summary: string }[]) {
    summaries.set(runId, [...summaries.get(runId) ?? [], summary]);
  }
  for (const run of runs) {
    const origin: Origin = run.triggerId === null
      ? { kind: 'playbook', runId: run.runId, workflowTitle: run.workflowTitle }
      : { kind: 'trigger', triggerId: run.triggerId, triggerName: run.triggerName || run.workflowTitle, schedule: run.schedule, runId: run.runId };
    for (const summary of summaries.get(run.runId) ?? []) {
      for (const { path } of keptIn(summary)) if (!origins.has(path)) origins.set(path, origin);
    }
  }
  return origins;
}

/**
 * The project's files (of `kind` only, when given), newest first, each with what it is attached to and what made it.
 * Five flat folder scans, then at most three indexed statements (attachments of exactly those files; the 200 newest
 * Playbook runs and what they kept, only when a report, design or screenshot is listed) and the retention setting.
 */
export async function listProjectFiles(conn: SqlConnection, recordsDir: string, kind?: RecordKind): Promise<RpcOutput<'files.list'>> {
  const folders = RECORD_FOLDERS.filter((folder) => kind === undefined || RECORD_FOLDER_KIND[folder] === kind);
  const scanned = (await Promise.all(folders.map((folder) => scanFolder(recordsDir, folder)))).flat();
  const attachments = scanned.length === 0 ? new Map<string, Attachment[]>() : attachmentsByPath(conn, scanned.map((file) => file.path));
  const made = scanned.some((file) => file.kind === 'report' || file.kind === 'design' || file.kind === 'screenshot') ? originsByPath(conn) : new Map<string, Origin>();
  const files = scanned
    .map((file): ProjectFile => ({ ...file, attachments: attachments.get(file.path) ?? [], origin: made.get(file.path) ?? (file.kind === 'screenshot' ? { kind: 'visual_qa' } : null) }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1));
  return { files, retentionDays: retentionDaysOf(conn) };
}

/** The auto-clean window in days (null: off). */
export function retentionDaysOf(conn: SqlConnection): number | null {
  return (conn.prepare(RETENTION).get() as { days: number | null }).days;
}

/** `paths` as `files.delete` takes them: 1 to `FILES_DELETE_MAX` distinct project files, or the reason not. */
export function checkedPaths(paths: readonly string[]): readonly string[] {
  if (paths.length === 0) throw new Error('Name at least one file to delete');
  if (paths.length > FILES_DELETE_MAX) throw new Error(`Delete at most ${FILES_DELETE_MAX} files at a time`);
  if (new Set(paths).size !== paths.length) throw new Error('Name each file once');
  const stray = paths.find((path) => !isRecordPath(path));
  if (stray !== undefined) throw new Error(`${stray} is not a project file`);
  return paths;
}

/** Detaches `paths` from every milestone and slice, announcing what changed; answers how many attachments went. */
function detach(conn: SqlConnection, paths: readonly string[], now: number): number {
  const rows = conn.prepare(DETACH).all(JSON.stringify(paths)) as { id: number; milestoneId: string | null; sliceId: string | null }[];
  for (const { id } of rows) conn.changed('record_attachments', id);
  // Each owner moves on as a detach by hand moves it, so an edit made against its old attachments is refused.
  for (const [table, owners] of [['milestones', rows.map((row) => row.milestoneId)], ['slices', rows.map((row) => row.sliceId)]] as const) {
    const ids = [...new Set(owners.filter((owner): owner is string => owner !== null))];
    if (ids.length === 0) continue;
    for (const { id } of conn.prepare(BUMP(table)).all(now, JSON.stringify(ids)) as { id: string }[]) conn.changed(table, id);
  }
  return rows.length;
}

/** Each of `paths`' size on disk: null for one already gone; a folder where a file should be is refused. */
async function sizesOf(recordsDir: string, paths: readonly string[]): Promise<(number | null)[]> {
  return Promise.all(paths.map(async (path) => {
    const info = await lstat(projectFileLocation(recordsDir, path)?.file ?? path).catch((error: unknown) => {
      if (noEntry(error)) return null;
      throw error;
    });
    if (info?.isDirectory()) throw new Error(`${path} is a folder, not a file`);
    return info === null ? null : info.size;
  }));
}

/**
 * Removes each of `paths` from disk and the record index. Answers whether this call's unlink removed each file: a
 * concurrent delete that got there first owns it, so it is neither reported nor counted twice. Every removal settles
 * before a failure is thrown, so none is still under way when the next change to the records starts.
 */
async function removeFiles(conn: SqlConnection, recordsDir: string, paths: readonly string[]): Promise<boolean[]> {
  const results = await Promise.allSettled(paths.map(async (path) => {
    const file = projectFileLocation(recordsDir, path)?.file;
    if (file === undefined) return false;
    const unlinked = await unlink(file).then(() => true, (error: unknown) => {
      if (!noEntry(error)) throw error;
      return false;
    });
    unindexRecord(conn, path);
    if (recordKindOf(path) === 'upload') await rm(`${file}${MEDIA_SIDECAR}`, { recursive: true, force: true });
    return unlinked;
  }));
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/**
 * Deletes `paths` and detaches them from every milestone and slice (one transaction), then removes each file and an
 * upload's `.relay-media` companion. A file already gone still has its attachments detached. Nothing is touched unless
 * every path is a project file.
 */
export async function deleteProjectFiles(conn: SqlConnection, recordsDir: string, paths: readonly string[], now: () => number): Promise<RpcOutput<'files.delete'>> {
  const checked = checkedPaths(paths);
  const sizes = await sizesOf(recordsDir, checked);
  const detached = conn.transaction(() => detach(conn, checked, now()));
  const removed = await changingRecords(conn, () => removeFiles(conn, recordsDir, checked));
  return {
    deleted: checked.filter((_, index) => removed[index]),
    detached,
    freedBytes: sizes.reduce<number>((sum, size, index) => sum + (removed[index] ? size ?? 0 : 0), 0),
  };
}
