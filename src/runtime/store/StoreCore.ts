import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChangeEvent } from '../../shared/contracts/runtimeApi';
import { checkDiskSpace, MIN_MIGRATION_OVERHEAD_BYTES } from '../core/diskGuard';
import { MIGRATIONS, type Migration } from './migrations';
import type { TransitionMap } from './transitions';

/** Facts a log line may carry: ids, counts, hashes, statuses and file paths. Never content. */
export type LogFacts = Record<string, string | number | boolean | null>;
export interface RuntimeLog {
  info(event: string, facts?: LogFacts): void;
  warn(event: string, facts?: LogFacts): void;
}
export const silentLog: RuntimeLog = { info: () => undefined, warn: () => undefined };

export interface Clock {
  now(): number;
}
export interface IdSource {
  next(): string;
}

/** `said_in_chat`: refused, and the chat already says why in a line of its own: the screen does not say it again. */
export type RefusalReason = 'not_found' | 'illegal_transition' | 'conflict' | 'said_in_chat';
export type Refusal = { ok: false; reason: RefusalReason; detail: string };
export type Outcome<T> = { ok: true; value: T } | Refusal;

export const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
export const refuse = (reason: RefusalReason, detail: string): Refusal => ({ ok: false, reason, detail });

/** The database was written by a newer Relay than this one. It is left untouched. */
export class StoreTooNewError extends Error {
  constructor(
    readonly found: number,
    readonly known: number,
  ) {
    super(`The Relay store is at schema version ${found}; this version of Relay knows up to ${known}.`);
  }
}

export interface StoreOptions {
  /** A file path, or ':memory:'. */
  path: string;
  clock?: Clock;
  ids?: IdSource;
  log?: RuntimeLog;
  migrations?: readonly Migration[];
}

type Row = Record<string, unknown>;

/** How many statements are kept ready. Most SQL here is fixed text; what is built per call (a list of ids) must not pile up. */
const STATEMENTS_KEPT = 400;
/** How many pre-migration store backups are kept per project store directory (distinct version boundaries). */
const STORE_BACKUPS_KEPT = 2;
/** Cap WAL file growth at 64 MiB so checkpoints stay bounded on long-running servers. */
export const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

export interface StoreBackup {
  id: string;
  dir: string;
  fromVersion: number;
  toVersion: number;
  at: number;
  files: string[];
}

const backupsDirOf = (storePath: string) => path.join(path.dirname(storePath), 'store-backups');

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Lists pre-migration store backups for `storePath`, newest first. */
export function listStoreBackups(storePath: string): StoreBackup[] {
  if (!storePath || storePath === ':memory:') {
    return [];
  }
  const root = backupsDirOf(storePath);
  if (!fs.existsSync(root)) {
    return [];
  }
  const out: StoreBackup[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(root, entry.name);
    const metaFile = path.join(dir, 'meta.json');
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Partial<StoreBackup>;
      if (typeof meta.fromVersion === 'number' && typeof meta.toVersion === 'number' && typeof meta.at === 'number') {
        out.push({ id: entry.name, dir, fromVersion: meta.fromVersion, toVersion: meta.toVersion, at: meta.at, files: Array.isArray(meta.files) ? meta.files.filter((f): f is string => typeof f === 'string') : [] });
      }
    } catch {
      // (skip unreadable or incomplete entries)
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * Creates a self-contained SQLite snapshot via `VACUUM INTO` before applying pending schema migrations.
 * Keeps the last `STORE_BACKUPS_KEPT` version boundaries and never overwrites an existing backup for the
 * same `fromVersion -> toVersion` boundary (so a retry after a failed upgrade preserves the clean snapshot).
 */
export function backupStoreBeforeMigration(
  storePath: string,
  fromVersion: number,
  toVersion: number,
  clock: Clock,
  log: RuntimeLog,
  openDb?: DatabaseSync,
): StoreBackup | null {
  if (!storePath || storePath === ':memory:' || fromVersion <= 0 || fromVersion >= toVersion || !fs.existsSync(storePath)) {
    return null;
  }
  const root = backupsDirOf(storePath);
  const id = `from-v${fromVersion}-to-v${toVersion}`;
  const target = path.join(root, id);
  const existingMeta = path.join(target, 'meta.json');
  if (fs.existsSync(existingMeta)) {
    try {
      const kept = JSON.parse(fs.readFileSync(existingMeta, 'utf8')) as StoreBackup;
      return { ...kept, id, dir: target };
    } catch {
      // (incomplete directory: recreate cleanly below)
    }
  }
  const base = path.basename(storePath);
  const dir = path.dirname(storePath);
  const totalBytes = fileSize(storePath) + fileSize(path.join(dir, `${base}-wal`));
  const disk = checkDiskSpace(dir, totalBytes * 2 + MIN_MIGRATION_OVERHEAD_BYTES, 'migration');
  if (!disk.ok) {
    log.warn('store.backup_skipped_low_disk', { fromVersion, toVersion, freeBytes: disk.freeBytes, minBytes: disk.minBytes });
    throw new Error(disk.message);
  }
  fs.mkdirSync(root, { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(temp, { recursive: true });
  try {
    const destDb = path.join(temp, base);
    const vacuumSql = `VACUUM INTO '${destDb.replace(/'/g, "''")}'`;
    if (openDb) {
      openDb.exec(vacuumSql);
    } else {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const sqlite = require('node:sqlite') as typeof import('node:sqlite');
      const ro = new sqlite.DatabaseSync(storePath, { readOnly: true });
      try {
        ro.exec(vacuumSql);
      } finally {
        ro.close();
      }
    }
    const at = clock.now();
    const files = [base];
    const record: StoreBackup = { id, dir: target, fromVersion, toVersion, at, files };
    fs.writeFileSync(path.join(temp, 'meta.json'), JSON.stringify({ fromVersion, toVersion, at, files }, null, 2));
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(temp, target);
    for (const old of listStoreBackups(storePath).slice(STORE_BACKUPS_KEPT)) {
      fs.rmSync(old.dir, { recursive: true, force: true });
    }
    log.info('store.backed_up', { fromVersion, toVersion, bytes: fileSize(path.join(target, base)) });
    return record;
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Restores `storePath` from a pre-migration backup directory. The caller must close any open `StoreCore`
 * on `storePath` first. Never copies or restores `-shm` files, and prunes old `before-restore-*` directories.
 */
export function restoreStoreBackup(storePath: string, backupDir: string): void {
  const base = path.basename(storePath);
  const sourceDb = path.join(backupDir, base);
  if (!fs.existsSync(sourceDb)) {
    throw new Error('That database backup is missing its store file.');
  }
  const storeDir = path.dirname(storePath);
  const root = backupsDirOf(storePath);
  const safety = path.join(root, `before-restore-${Date.now()}`);
  fs.mkdirSync(safety, { recursive: true });
  for (const name of [base, `${base}-wal`]) {
    const live = path.join(storeDir, name);
    if (fs.existsSync(live)) {
      fs.copyFileSync(live, path.join(safety, name));
    }
  }
  // Prune older `before-restore-*` snapshots (keep newest 2)
  try {
    const priorSafety = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('before-restore-'))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const stale of priorSafety.slice(2)) {
      fs.rmSync(path.join(root, stale), { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup failures
  }
  fs.copyFileSync(sourceDb, storePath);
  const backupWal = path.join(backupDir, `${base}-wal`);
  const liveWal = path.join(storeDir, `${base}-wal`);
  const liveShm = path.join(storeDir, `${base}-shm`);
  if (fs.existsSync(backupWal)) {
    fs.copyFileSync(backupWal, liveWal);
  } else {
    fs.rmSync(liveWal, { force: true });
  }
  // Never restore `-shm` (SQLite regenerates it cleanly on open)
  fs.rmSync(liveShm, { force: true });
}

/**
 * The one connection to the workspace's SQLite database, and the only writer. Opens it in WAL mode,
 * brings the schema forward, runs transactions, and hands committed changes to listeners.
 */
export class StoreCore {
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly log: RuntimeLog;
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<(event: ChangeEvent) => void>();
  private pending: ChangeEvent[] = [];
  private depth = 0;
  private closed = false;
  /** Each statement, made ready once and used again: the same SQL text is asked thousands of times while agents work. */
  private readonly statements = new Map<string, StatementSync>();
  /** How many statements were made ready, and how many times one already made was used again (for tests and timing). */
  readonly prepares = { made: 0, reused: 0 };

  constructor(options: StoreOptions) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.ids = options.ids ?? { next: () => randomUUID() };
    this.log = options.log ?? silentLog;
    // Loaded here, not at the top of the module: a host without node:sqlite must fail where the
    // caller can report it, and not while the extension is loading.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(options.path);
    try {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      // (macOS APFS / power-cut safety in WAL mode: ensure checkpoints issue F_FULLFSYNC and cap WAL growth at 64 MiB)
      this.db.exec('PRAGMA checkpoint_fullfsync = ON');
      this.db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.migrate(options.migrations ?? MIGRATIONS, options.path);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get schemaVersion(): number {
    return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  private migrate(migrations: readonly Migration[], storePath: string): void {
    const known = migrations.reduce((highest, migration) => Math.max(highest, migration.version), 0);
    const found = this.schemaVersion;
    if (found > known) {
      throw new StoreTooNewError(found, known);
    }
    if (found > 0 && found < known) {
      backupStoreBeforeMigration(storePath, found, known, this.clock, this.log, this.db);
    }
    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      if (migration.version <= found) {
        continue;
      }
      this.transaction(() => {
        this.db.exec(migration.sql);
        // (a column a version makes sure of is added only where it is missing; the names are from our own list)
        for (const column of migration.columns ?? []) {
          const has = (this.db.prepare(`PRAGMA table_info(${column.table})`).all() as { name: string }[]).some((row) => row.name === column.name);
          if (!has) {
            this.db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${column.name} ${column.type}`);
          }
        }
        // (PRAGMA takes no bound values; the version is a number from our own list)
        this.db.exec(`PRAGMA user_version = ${Math.trunc(migration.version)}`);
      });
      this.log.info('store.migrated', { version: migration.version });
    }
  }

  /**
   * Runs `work` in one transaction. Nested calls join the outer one. Change events raised inside are
   * handed to listeners only after the commit; a rollback drops them.
   */
  transaction<T>(work: () => T): T {
    if (this.depth > 0) {
      return work();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    let result: T;
    try {
      result = work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.pending = [];
      this.depth = 0;
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.depth = 0;
    this.announce();
    return result;
  }

  private announce(): void {
    const events = this.pending;
    this.pending = [];
    for (const event of events) {
      for (const listener of [...this.listeners]) {
        try {
          listener(event);
        } catch {
          this.log.warn('store.listener_failed', { table: event.table, op: event.op });
        }
      }
    }
  }

  /**
   * Records a change to announce when the current transaction commits. A change written outside
   * a transaction is already saved, so it is announced straight away: held back, nobody would
   * hear of it until some unrelated write happened to commit.
   */
  emit(event: ChangeEvent): void {
    this.pending.push(event);
    if (this.depth === 0) {
      this.announce();
    }
  }

  onChange(listener: (event: ChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The statement for this SQL, made ready the first time it is asked and kept (the oldest dropped past the limit). */
  private statement(sql: string): StatementSync {
    const kept = this.statements.get(sql);
    if (kept) {
      this.prepares.reused += 1;
      return kept;
    }
    const made = this.db.prepare(sql);
    this.prepares.made += 1;
    if (this.statements.size >= STATEMENTS_KEPT) {
      this.statements.delete(this.statements.keys().next().value as string);
    }
    this.statements.set(sql, made);
    return made;
  }

  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    // (node:sqlite rows have no prototype; callers get ordinary objects)
    const row = this.statement(sql).get(...params);
    return row && ({ ...row } as T);
  }

  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.statement(sql).all(...params).map((row) => ({ ...row }) as T);
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const result = this.statement(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  /**
   * The one way a row's state changes: reads the row, refuses a move the table's map does not list
   * (and logs the refusal), otherwise writes the new state and any columns that go with it, in a
   * transaction, and announces the change.
   */
  move<S extends string, R extends { state: S }>(spec: {
    table: ChangeEvent['table'];
    id: string;
    to: S;
    map: TransitionMap<S>;
    read: (id: string) => R | undefined;
    /** Extra columns to write with the state. */
    set?: Record<string, SQLInputValue>;
    /** A reason to refuse a move the map allows (for example, another turn is already running). */
    guard?: (before: R) => string | undefined;
    event: (after: R) => Omit<ChangeEvent, 'table' | 'op'>;
  }): Outcome<R> {
    return this.transaction(() => {
      const before = spec.read(spec.id);
      if (!before) {
        this.log.warn('store.transition_refused', { table: spec.table, id: spec.id, to: spec.to, reason: 'not_found' });
        return refuse('not_found', `${spec.table} ${spec.id} does not exist`);
      }
      if (!spec.map[before.state]?.includes(spec.to)) {
        this.log.warn('store.transition_refused', {
          table: spec.table,
          id: spec.id,
          from: before.state,
          to: spec.to,
          reason: 'illegal_transition',
        });
        return refuse('illegal_transition', `${spec.table} ${spec.id} cannot go from ${before.state} to ${spec.to}`);
      }
      const blocked = spec.guard?.(before);
      if (blocked) {
        this.log.warn('store.transition_refused', { table: spec.table, id: spec.id, from: before.state, to: spec.to, reason: 'conflict' });
        return refuse('conflict', blocked);
      }
      const extra = spec.set ?? {};
      const columns = ['state', ...Object.keys(extra)];
      this.run(
        `UPDATE ${spec.table} SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
        spec.to,
        ...Object.values(extra),
        spec.id,
      );
      const after = spec.read(spec.id) as R;
      this.emit({ table: spec.table, op: 'update', ...spec.event(after) });
      return ok(after);
    });
  }

  /** Runs SQL that takes no values and gives no rows (a PRAGMA, a VACUUM), never inside a transaction of Relay's own. */
  exec(sql: string): void {
    if (this.depth > 0) {
      throw new Error('not inside a transaction');
    }
    this.db.exec(sql);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.listeners.clear();
      this.statements.clear();
      this.db.close();
    }
  }
}
