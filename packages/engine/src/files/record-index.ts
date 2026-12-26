// The index of saved reports and designs (`saved_record`), so the newest few are read without walking their folders.
// Relay's own writes keep it row by row. `record_index_state.dirty` is set while files are changing, so a change that
// failed or was cut off by a crash is repaired from disk at the next read. All work on one project's index runs in turn.
import { recordKindOf } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { lstat, opendir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type IndexedKind = 'report' | 'design';

export interface IndexedRecord {
  readonly path: string;
  readonly mtimeMs: number;
}

const FOLDERS = ['reports', 'designs'] as const;
/** How many files are looked at on disk at once. */
const STATS_AT_ONCE = 32;

const READ_DIRTY = 'SELECT dirty FROM record_index_state WHERE id = 1';
const WRITE_DIRTY = 'UPDATE record_index_state SET dirty = ? WHERE id = 1';
const UPSERT = `INSERT INTO saved_record (path, kind, mtime_ms) VALUES (?, ?, ?)
  ON CONFLICT (path) DO UPDATE SET kind = excluded.kind, mtime_ms = excluded.mtime_ms`;
const DELETE = 'DELETE FROM saved_record WHERE path = ?';
const DELETE_ALL = 'DELETE FROM saved_record';
const RECENT = 'SELECT path, mtime_ms AS mtimeMs FROM saved_record WHERE kind = ? ORDER BY mtime_ms DESC, path LIMIT ?';

/** The last work queued on each project's index. */
const queues = new WeakMap<SqlConnection, Promise<unknown>>();

function inTurn<T>(conn: SqlConnection, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(conn) ?? Promise.resolve()).then(work);
  queues.set(conn, result.catch(() => undefined)); // the caller gets the failure; the next in line still runs
  return result;
}

const isDirty = (conn: SqlConnection): boolean => (conn.prepare(READ_DIRTY).get() as { dirty: number }).dirty === 1;
const setDirty = (conn: SqlConnection, dirty: boolean): void => void conn.prepare(WRITE_DIRTY).run(dirty ? 1 : 0);

const kindOf = (path: string): IndexedKind | undefined => {
  const kind = recordKindOf(path);
  return kind === 'report' || kind === 'design' ? kind : undefined;
};

/** `lstat` of `path`, so a link is seen as a link; null when nothing is there. */
const look = (path: string) => lstat(path).catch((error: unknown) => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  throw error;
});

const isFolder = async (path: string): Promise<boolean> => (await look(path))?.isDirectory() === true;

/** `path` as it is on disk now: null unless it is a report or design that is a plain file in a plain folder (no links). */
async function onDisk(recordsDir: string, path: string): Promise<IndexedRecord | null> {
  if (kindOf(path) === undefined || !(await isFolder(join(recordsDir, dirname(path))))) return null;
  const info = await look(join(recordsDir, path));
  return info?.isFile() ? { path, mtimeMs: Math.floor(info.mtimeMs) } : null;
}

async function onDiskAll(recordsDir: string, paths: readonly string[]): Promise<IndexedRecord[]> {
  const found: IndexedRecord[] = [];
  for (let from = 0; from < paths.length; from += STATS_AT_ONCE) {
    const batch = await Promise.all(paths.slice(from, from + STATS_AT_ONCE).map((path) => onDisk(recordsDir, path)));
    found.push(...batch.filter((record) => record !== null));
  }
  return found;
}

async function pathsIn(recordsDir: string, folder: (typeof FOLDERS)[number]): Promise<string[]> {
  if (!(await isFolder(join(recordsDir, folder)))) return [];
  const paths: string[] = [];
  for await (const entry of await opendir(join(recordsDir, folder))) paths.push(`${folder}/${entry.name}`);
  return paths.filter((path) => kindOf(path) !== undefined);
}

/** Replaces the index with what the folders hold and marks it clean, in one transaction. A failed read leaves it dirty. */
async function rebuild(conn: SqlConnection, recordsDir: string): Promise<void> {
  setDirty(conn, true);
  const paths = (await Promise.all(FOLDERS.map((folder) => pathsIn(recordsDir, folder)))).flat();
  const records = await onDiskAll(recordsDir, paths);
  conn.transaction(() => {
    conn.prepare(DELETE_ALL).run();
    const upsert = conn.prepare(UPSERT);
    for (const { path, mtimeMs } of records) upsert.run(path, kindOf(path) as IndexedKind, mtimeMs);
    setDirty(conn, false);
  });
}

/**
 * Runs `change` (which writes or removes record files and then calls `indexRecord` or `unindexRecord`) with the index
 * marked dirty. A clean index is marked clean again only when all of it succeeds.
 */
export function changingRecords<T>(conn: SqlConnection, change: () => Promise<T>): Promise<T> {
  return inTurn(conn, async () => {
    const wasDirty = isDirty(conn);
    setDirty(conn, true);
    const result = await change();
    if (!wasDirty) setDirty(conn, false);
    return result;
  });
}

/** Indexes `path` as it is on disk now, or drops it when it is no report or design there. Call inside `changingRecords`. */
export async function indexRecord(conn: SqlConnection, recordsDir: string, path: string): Promise<void> {
  const record = await onDisk(recordsDir, path);
  if (record === null) unindexRecord(conn, path);
  else conn.prepare(UPSERT).run(path, kindOf(path) as IndexedKind, record.mtimeMs);
}

/** Drops `path` from the index. Call inside `changingRecords`. */
export function unindexRecord(conn: SqlConnection, path: string): void {
  conn.prepare(DELETE).run(path);
}

/** Rebuilds the index from disk if it is dirty: never built, or a change to the files did not finish. */
export function ensureRecordIndex(conn: SqlConnection, recordsDir: string): Promise<void> {
  return inTurn(conn, async () => {
    if (isDirty(conn)) await rebuild(conn, recordsDir);
  });
}

/**
 * The newest `limit` records of `kind`, newest first (ties by path), each verified on disk now. A row that no longer
 * matches its file (changed outside Relay) rebuilds the index once.
 */
export async function recentRecords(conn: SqlConnection, recordsDir: string, kind: IndexedKind, limit: number): Promise<IndexedRecord[]> {
  await ensureRecordIndex(conn, recordsDir);
  return inTurn(conn, async () => {
    const read = async () => {
      const rows = conn.prepare(RECENT).all(kind, limit) as unknown as IndexedRecord[];
      const disk = new Map((await onDiskAll(recordsDir, rows.map((row) => row.path))).map((record) => [record.path, record.mtimeMs]));
      return { rows: rows.length, verified: rows.filter((row) => disk.get(row.path) === row.mtimeMs).map(({ path, mtimeMs }) => ({ path, mtimeMs })) };
    };
    const first = await read();
    if (first.verified.length === first.rows) return first.verified;
    await rebuild(conn, recordsDir);
    return (await read()).verified;
  });
}
