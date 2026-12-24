import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { StatementCache } from './statement-cache';

/** One row a committed transaction wrote: the table and the id of the entity in it. */
interface Change {
  readonly table: string;
  readonly entityId: string | number;
}

type ChangeListener = (change: Change) => void;

const STATEMENT_CACHE_CAPACITY = 200;
/** Pages one idle pass may return to the file system, so maintenance stays short and never blocks like `VACUUM`. */
const VACUUM_PAGES_PER_PASS = 500;

/**
 * Opens a SQLite database with the pragmas every v3 connection must carry.
 * `auto_vacuum` comes first: it only takes effect on a database that has no tables yet.
 * In-memory databases ignore WAL and stay in `memory` journal mode. The page cache holds 16 MB (`cache_size` is in
 * KiB when negative) and reads map up to 64 MB of the file, so hot views are served from memory.
 */
export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
      PRAGMA mmap_size = 67108864;`);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * A v3 connection: cached prepared statements, `BEGIN IMMEDIATE` transactions, idle maintenance,
 * and `(table, entityId)` change events delivered only after a transaction commits.
 */
class Connection {
  private readonly statements: StatementCache;
  private readonly listeners = new Set<ChangeListener>();
  private pending: Change[] | null = null;

  constructor(readonly db: DatabaseSync) {
    this.statements = new StatementCache(db, STATEMENT_CACHE_CAPACITY);
  }

  /** The cached prepared statement for `sql`. */
  prepare(sql: string): StatementSync {
    return this.statements.get(sql);
  }

  /** Listens for committed changes, in the order they were recorded; returns the call that stops listening. */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Records that the running transaction wrote `entityId` in `table`; it is announced only if the transaction commits. */
  changed(table: string, entityId: string | number): void {
    if (!this.pending) throw new Error('changed() records a write inside transaction() only');
    this.pending.push({ table, entityId });
  }

  /**
   * Runs `work` inside `BEGIN IMMEDIATE`, committing if it returns and rolling back if it throws.
   * Changes it recorded reach listeners after the commit; a rollback discards them.
   */
  transaction<T>(work: () => T): T {
    if (this.pending) throw new Error('transaction() does not nest');
    this.db.exec('BEGIN IMMEDIATE');
    const changes: Change[] = [];
    this.pending = changes;
    let result: T;
    try {
      result = work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.rollback();
      throw error;
    } finally {
      this.pending = null;
    }
    for (const change of changes) this.announce(change);
    return result;
  }

  /** Idle maintenance: returns a bounded number of free pages and refreshes planner statistics. */
  maintain(): void {
    if (this.pending) throw new Error('maintain() runs between transactions only');
    this.db.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES_PER_PASS}); PRAGMA optimize;`);
  }

  /** The write is already committed, so a listener that throws is logged: it neither fails the write nor starves the rest. */
  private announce(change: Change): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (error) {
        console.error(`relay-storage: a change listener failed on ${change.table} ${change.entityId}:`, error);
      }
    }
  }

  private rollback(): void {
    // SQLite may already have rolled back on its own (for example after SQLITE_FULL); only then is there nothing to undo.
    try {
      this.db.exec('ROLLBACK');
    } catch (error) {
      if (!/no transaction is active/.test(String(error))) throw error;
    }
  }
}

/** Opens `path` with the v3 pragmas and wraps it in a {@link Connection}. */
export function openConnection(path: string): Connection {
  return new Connection(openDatabase(path));
}
