// Relay's backups: one folder per backup holding `global.db`, `project-icons/` and each project's `project.db`, `blobs/`,
// `records/` and `uploads/`, written under a partial name and renamed into place whole; restored into a fresh folder and proved by
// SQLite's own integrity and foreign-key checks. Nothing here blocks the sidecar's one thread: files are copied with
// `fs/promises` and SQLite runs on a worker thread. Only `node:*` modules may be imported here.
import { constants, existsSync, type Stats } from 'node:fs';
import { access, copyFile, cp, link, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';

const GLOBAL_DB = 'global.db';
const PROJECT_DB = 'project.db';
const PROJECTS = 'projects';
const PROJECT_ICONS = 'project-icons';
const BLOBS = 'blobs';
const RECORDS = 'records';
const UPLOADS = 'uploads';
/** Where a restore gathers its copies, inside `home` so each is moved into place by a same-filesystem rename. */
const RESTORE_STAGING = '.restore-staging';
/** Where a restore sets aside the databases it replaces (one new folder per restore), so a failed swap can put them back. */
const RESTORE_ROLLBACK = '.restore-rollback-';
const STAMP = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})$/;

export interface BackupResult {
  readonly path: string;
  readonly projects: number;
}

/** One database that failed its checks, and what SQLite said about it. */
interface Fault {
  readonly db: string;
  readonly problem: string;
}

export interface DrillResult {
  readonly backup: string;
  readonly databases: number;
  readonly faults: readonly Fault[];
}

type SqliteJob = { readonly op: 'snapshot'; readonly source: string; readonly target: string } | { readonly op: 'check'; readonly path: string };

/**
 * The SQLite work, run as one worker thread per batch. A snapshot opens the live database read-write, since a read-only
 * open cannot recover a WAL a crashed Relay left behind; `VACUUM INTO` then reads it in one transaction and writes a
 * single file. A check answers what is wrong with a database: `integrity_check` not `ok`, or any `foreign_key_check` row.
 */
const SQLITE_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
parentPort.postMessage(workerData.map((job) => {
  const db = job.op === 'snapshot' ? new DatabaseSync(job.source) : new DatabaseSync(job.path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (job.op === 'snapshot') {
      db.prepare('VACUUM INTO ?').run(job.target);
      return null;
    }
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
    if (integrity.length !== 1 || integrity[0] !== 'ok') return 'integrity_check: ' + integrity.join('; ');
    const orphans = db.prepare('PRAGMA foreign_key_check').all().length;
    return orphans === 0 ? null : 'foreign_key_check: ' + orphans + ' rows';
  } finally {
    db.close();
  }
}));
`;

function onWorker(jobs: readonly SqliteJob[]): Promise<(string | null)[]> {
  if (jobs.length === 0) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const worker = new Worker(SQLITE_WORKER, { eval: true, workerData: jobs });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`SQLite worker exited with code ${code}`)));
  });
}

const stampOf = (at: Date): string => at.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.(\d{3})Z$/, '-$1');

/** Null only when nothing is there: a permission or I/O failure throws, so data that cannot be read is never taken as absent. */
async function statOf(path: string): Promise<Stats | null> {
  return stat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
}

async function isDir(path: string): Promise<boolean> {
  return (await statOf(path))?.isDirectory() ?? false;
}

/** The ids of the projects under `home` that have a database. */
async function projectIds(home: string): Promise<string[]> {
  const root = join(home, PROJECTS);
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && (await statOf(join(root, entry.name, PROJECT_DB))) !== null) ids.push(entry.name);
  }
  return ids.sort();
}

/** Every database in a Relay home or backup, relative to it. */
async function databasesIn(dir: string): Promise<string[]> {
  const projects = (await projectIds(dir)).map((id) => join(PROJECTS, id, PROJECT_DB));
  return existsSync(join(dir, GLOBAL_DB)) ? [GLOBAL_DB, ...projects] : projects;
}

/** A home or backup without `global.db` is the wrong folder or a broken one: never back it up, restore it or pass it as checked. */
function requireGlobalDb(dir: string): void {
  if (!existsSync(join(dir, GLOBAL_DB))) throw new Error(`No ${GLOBAL_DB} in ${dir}`);
}

/** The finished backups in `backupDir`, newest first. */
async function backupsIn(backupDir: string): Promise<string[]> {
  const names = await readdir(backupDir).catch(() => []);
  return names.filter((name) => STAMP.test(name)).sort().reverse();
}

/** When the newest finished backup in `backupDir` was taken, in epoch ms, or null when there is none. */
export async function newestBackupAt(backupDir: string): Promise<number | null> {
  const [newest] = await backupsIn(backupDir);
  const parts = newest === undefined ? null : STAMP.exec(newest);
  if (!parts) return null;
  const [, y, mo, d, h, mi, s, ms] = parts.map(Number) as number[];
  return Date.UTC(y ?? 0, (mo ?? 1) - 1, d, h, mi, s, ms);
}

/** Refuses a backup folder that cannot be created or written, before anything that costs downtime. */
export async function checkBackupDir(backupDir: string): Promise<void> {
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await access(backupDir, constants.W_OK);
}

/**
 * Backs up Relay's `home` into a new `<backupDir>/<UTC stamp>/` and keeps the newest `keep` backups. Every database is
 * snapshotted before any blob is copied, so every blob a snapshot names was already on disk. Blobs are content-addressed
 * and never change, so one already in the previous backup is hard-linked rather than copied: a backup costs what was
 * added since. A backup that fails part-way leaves only a `.partial-` folder, which is removed.
 */
export async function backupRelay(home: string, backupDir: string, keep: number, at: Date = new Date()): Promise<BackupResult> {
  // checked first, so a refused backup creates nothing and prunes no earlier backup
  requireGlobalDb(home);
  const stamp = stampOf(at);
  const partial = join(backupDir, `.partial-${stamp}`);
  const done = join(backupDir, stamp);
  const [previous] = await backupsIn(backupDir);
  await mkdir(partial, { recursive: true, mode: 0o700 });
  try {
    const ids = await projectIds(home);
    for (const id of ids) await mkdir(join(partial, PROJECTS, id), { recursive: true, mode: 0o700 });
    const databases = await databasesIn(home);
    await onWorker(databases.map((db) => ({ op: 'snapshot', source: join(home, db), target: join(partial, db) })));
    for (const id of ids) {
      const from = join(home, PROJECTS, id);
      const to = join(partial, PROJECTS, id);
      if (await isDir(join(from, BLOBS))) await copyBlobs(join(from, BLOBS), join(to, BLOBS), previous && join(backupDir, previous, PROJECTS, id, BLOBS));
      if (await isDir(join(from, RECORDS))) await cp(join(from, RECORDS), join(to, RECORDS), { recursive: true });
      if (await isDir(join(from, UPLOADS))) await cp(join(from, UPLOADS), join(to, UPLOADS), { recursive: true });
    }
    await copyIcons(join(home, PROJECT_ICONS), join(partial, PROJECT_ICONS));
    await rename(partial, done);
    await prune(backupDir, keep);
    return { path: done, projects: ids.length };
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
}

/** Copies the projects' icons. Relay may be running: one half-written is left out, and one cleared meanwhile is passed over. */
async function copyIcons(from: string, to: string): Promise<void> {
  if (!(await isDir(from))) return;
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const name of await readdir(from)) {
    if (name.endsWith('.tmp')) continue;
    await copyFile(join(from, name), join(to, name)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}

/** Copies a blobs folder, hard-linking each blob the previous backup already holds under the same name. */
async function copyBlobs(from: string, to: string, previous: string | undefined): Promise<void> {
  const made = new Set<string>();
  for (const entry of await readdir(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const rel = relative(from, join(entry.parentPath, entry.name));
    const target = join(to, rel);
    if (!made.has(dirname(target))) {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      made.add(dirname(target));
    }
    if (previous === undefined || !(await linked(join(previous, rel), target))) await copyFile(join(from, rel), target);
  }
}

async function linked(existing: string, target: string): Promise<boolean> {
  try {
    await link(existing, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Keeps the newest `keep` finished backups, and drops any partial one a crash left behind. */
async function prune(backupDir: string, keep: number): Promise<void> {
  for (const old of (await backupsIn(backupDir)).slice(keep)) await rm(join(backupDir, old), { recursive: true, force: true });
  for (const name of (await readdir(backupDir)).filter((name) => name.startsWith('.partial-'))) {
    await rm(join(backupDir, name), { recursive: true, force: true });
  }
}

/** Moves `from` to `to`; false when there is nothing at `from`. */
async function movedIfThere(move: typeof rename, from: string, to: string): Promise<boolean> {
  try {
    await move(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Runs every step of an undo, newest first, even after one fails; answers what failed. */
async function unwind(undo: readonly (() => Promise<void>)[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const step of [...undo].reverse()) await step().catch((error: unknown) => failures.push(error));
  return failures;
}

/**
 * Moves each staged database into place, all or none. The live database is set aside first with its `-wal`/`-shm`, so
 * SQLite never replays a newer log onto the older file and a failure can put all three back. The set-aside copies are
 * removed once every swap succeeded or was undone; if undoing fails they are kept, and the error says where.
 */
async function swapIn(files: readonly string[], staging: string, home: string, move: typeof rename): Promise<void> {
  const rollback = await mkdtemp(join(home, RESTORE_ROLLBACK));
  const undo: (() => Promise<void>)[] = [];
  try {
    for (const file of files) {
      const live = join(home, file);
      const aside = join(rollback, file);
      await mkdir(dirname(aside), { recursive: true, mode: 0o700 });
      for (const suffix of ['-wal', '-shm', '']) {
        if (await movedIfThere(move, live + suffix, aside + suffix)) undo.push(() => move(aside + suffix, live + suffix));
      }
      await move(join(staging, file), live);
      undo.push(() => rm(live, { force: true }));
    }
  } catch (error) {
    const failures = await unwind(undo);
    if (failures.length > 0) throw new AggregateError([error, ...failures], `Restore failed and could not be undone; the replaced databases are in ${rollback}`);
    await rm(rollback, { recursive: true, force: true });
    throw error;
  }
  await rm(rollback, { recursive: true, force: true });
}

/**
 * Puts a backup's databases back over Relay's `home` after a failed update. Every copy is staged first, so one that
 * fails leaves the live databases and their logs as they were; so does a swap that fails part-way (see `swapIn`).
 * Blobs are content-addressed and only ever added, so the live ones are kept.
 */
export async function restoreDatabases(backup: string, home: string, move: typeof rename = rename): Promise<number> {
  requireGlobalDb(backup);
  const files = await databasesIn(backup);
  const staging = join(home, RESTORE_STAGING);
  // a restore a crash cut short may have left its copies behind
  await rm(staging, { recursive: true, force: true });
  try {
    for (const file of files) {
      await mkdir(dirname(join(staging, file)), { recursive: true, mode: 0o700 });
      await mkdir(dirname(join(home, file)), { recursive: true, mode: 0o700 });
      await copyFile(join(backup, file), join(staging, file));
    }
    await swapIn(files, staging, home, move);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return files.length;
}

/** The drill: restores `backup` into a fresh scratch folder, checks every database there, and removes the scratch. */
export async function drillBackup(backup: string, scratchRoot: string = tmpdir()): Promise<DrillResult> {
  requireGlobalDb(backup);
  const scratch = await mkdtemp(join(scratchRoot, 'relay-drill-'));
  try {
    const target = join(scratch, 'restored');
    await cp(backup, target, { recursive: true });
    const dbs = await databasesIn(target);
    const problems = await onWorker(dbs.map((db) => ({ op: 'check', path: join(target, db) })));
    const faults = dbs.flatMap((db, at) => (problems[at] ? [{ db, problem: problems[at] }] : []));
    return { backup, databases: dbs.length, faults };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
