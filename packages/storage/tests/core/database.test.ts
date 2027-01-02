import { buildSliceFixture, withinBudget } from '@relay-v3/storage/testing';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { StatementCache } from '../../src/core/statement-cache';
import { openFromTemplate } from '../../src/core/test-template';
import { openGlobalStore } from '../../src/global/store';
import { lifecycleCheck, openConnection, openDatabase } from '../../src/index';
import { GLOBAL_MIGRATIONS } from '../../src/migrations/global';
import { PROJECT_MIGRATIONS } from '../../src/migrations/project';
import { migrate } from '../../src/migrations/runner';
import { openProjectDatabase } from '../../src/project/database';
import { migratedProjectDb, seedProject } from '../../src/project/fixture';

describe('Connections', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const tempDbPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-storage-'));
    dirs.push(dir);
    return join(dir, 'project.db');
  };

  test('only committed transactions announce their changes, in the order they were recorded', () => {
    const conn = openConnection(':memory:');
    conn.db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT');
    const seen: string[] = [];
    conn.onChange(({ table, entityId }) => seen.push(`${table}:${entityId}`));
    const insert = (id: string) => {
      conn.prepare('INSERT INTO slices (id) VALUES (?)').run(id);
      conn.changed('slices', id);
    };

    expect(() => conn.transaction(() => { insert('s1'); throw new Error('abort'); })).toThrow('abort');
    conn.transaction(() => {
      insert('s2');
      expect(seen).toEqual([]); // nothing is announced before COMMIT
      insert('s3');
    });

    expect(seen).toEqual(['slices:s2', 'slices:s3']);
    expect(conn.prepare('SELECT id FROM slices ORDER BY id').all()).toEqual([{ id: 's2' }, { id: 's3' }]);
  });

  test('a listener that throws is logged and neither fails the committed write nor starves later listeners', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const conn = openConnection(':memory:');
    conn.db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT');
    const seen: (string | number)[] = [];
    conn.onChange(() => { throw new Error('observer broke'); });
    conn.onChange(({ entityId }) => seen.push(entityId));

    const written = conn.transaction(() => {
      conn.prepare("INSERT INTO slices (id) VALUES ('s1'), ('s2')").run();
      conn.changed('slices', 's1');
      conn.changed('slices', 's2');
      return 'done';
    });

    expect([written, seen]).toEqual(['done', ['s1', 's2']]);
    expect(logged).toHaveBeenCalledTimes(2);
    expect(conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 2 });
    logged.mockRestore();
  });

  test('every opened handle carries the v3 pragmas and idle maintenance returns free pages', () => {
    const path = tempDbPath();
    const db = openDatabase(path);
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
    expect([pragma('journal_mode'), pragma('synchronous'), pragma('foreign_keys'), pragma('busy_timeout'), pragma('temp_store'), pragma('auto_vacuum'),
      pragma('cache_size'), pragma('mmap_size')]).toEqual(['wal', 1, 1, 5000, 2, 2, -16000, 67108864]);
    db.close();

    const conn = openConnection(path);
    conn.db.exec(`CREATE TABLE filler (id INTEGER PRIMARY KEY, tag INTEGER NOT NULL, body BLOB NOT NULL) STRICT;
    CREATE INDEX filler_tag ON filler (tag);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO filler (tag, body) SELECT i % 5, randomblob(4000) FROM n;
    DELETE FROM filler WHERE id > 1;`);
    conn.prepare('SELECT id FROM filler WHERE tag = ?').all(1); // gives PRAGMA optimize a reason to analyze the index
    const freePages = () => conn.prepare('PRAGMA freelist_count').get()?.freelist_count;
    const statTables = () => conn.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").all();
    expect(freePages()).toBeGreaterThan(0);
    expect(statTables()).toEqual([]);
    conn.maintain();
    expect(freePages()).toBe(0);
    expect(conn.prepare("SELECT tbl FROM sqlite_stat1 WHERE tbl = 'filler' LIMIT 1").all()).toHaveLength(1);
    conn.db.close();
  });
});

describe('Statement cache', () => {
  test('at capacity the least recently used statement is evicted while a recently hit one is retained', () => {
    const cache = new StatementCache(new DatabaseSync(':memory:'), 2);
    const hot = cache.get('SELECT 1');
    const cold = cache.get('SELECT 2');
    expect(cache.get('SELECT 1')).toBe(hot); // hit promotes SELECT 1; SELECT 2 is now the oldest
    cache.get('SELECT 3'); // evicts SELECT 2
    expect(cache.get('SELECT 1')).toBe(hot);
    expect(cache.get('SELECT 2')).not.toBe(cold);
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-template-test-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

type Db = ReturnType<typeof openConnection>['db'];
const schemaOf = (db: Db) => db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all();
const appliedAt = (db: Db) =>
  (db.prepare('SELECT applied_at FROM schema_migrations ORDER BY version').all() as { applied_at: number }[]).map((r) => r.applied_at);
/** The schema and every row, shadow tables included. */
const contentsOf = (db: Db) => ({
  schema: schemaOf(db),
  rows: (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
  pragmas: ['foreign_keys', 'journal_mode', 'auto_vacuum', 'user_version'].map((p) => db.prepare(`PRAGMA ${p}`).get()),
});
const versionsOf = (db: Db) => (db.prepare('SELECT count(*) AS n FROM schema_migrations').get() as { n: number }).n;

describe('test database template', () => {
  it('copies the template for fresh files, giving each the schema of a raw migration, isolated from the others', () => {
    const a = openFromTemplate(join(dir, 'a.db'), PROJECT_MIGRATIONS, Date.now);
    expect(a).not.toBeNull();
    if (!a) return;
    const b = openProjectDatabase(join(dir, 'b.db'));
    const raw = openConnection(join(dir, 'raw.db'));
    migrate(raw, PROJECT_MIGRATIONS);
    // Both carry the template's own timestamps, so openProjectDatabase took the template path too.
    expect(appliedAt(b.db)).toEqual(appliedAt(a.db));
    a.db.exec('CREATE TABLE scratch (x INTEGER) STRICT; INSERT INTO scratch VALUES (1)');
    expect(b.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'scratch'").all()).toEqual([]);
    a.db.exec('DROP TABLE scratch');
    expect(schemaOf(a.db)).toEqual(schemaOf(raw.db));
    expect(schemaOf(b.db)).toEqual(schemaOf(raw.db));
    expect(a.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(a.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    for (const c of [a, b, raw]) c.db.close();
  });

  it('records a custom clock as a real migration replay would', () => {
    let t = 0;
    const { conn } = openGlobalStore(join(dir, 'g.db'), () => ++t);
    expect(appliedAt(conn.db)).toEqual(GLOBAL_MIGRATIONS.map((_, i) => i + 1));
    conn.db.close();
  });

  it('migrates an existing older file for real instead of copying the template', () => {
    const path = join(dir, 'old.db');
    const old = openConnection(path);
    migrate(old, PROJECT_MIGRATIONS.slice(0, 3), () => 42);
    old.db.close();
    expect(openFromTemplate(path, PROJECT_MIGRATIONS, Date.now)).toBeNull();
    let calls = 0;
    const conn = openProjectDatabase(path, () => (calls++, 7));
    expect(calls).toBe(PROJECT_MIGRATIONS.length - 3);
    expect(appliedAt(conn.db)).toEqual(PROJECT_MIGRATIONS.map((_, i) => (i < 3 ? 42 : 7)));
    conn.db.close();
  });

  it.each([
    ['global', GLOBAL_MIGRATIONS],
    ['project', PROJECT_MIGRATIONS],
  ])('clones an isolated in-memory %s database identical to a fresh migration', (_name, migrations) => {
    const a = openFromTemplate(':memory:', migrations, () => 5);
    const b = openFromTemplate(':memory:', migrations, () => 5);
    const raw = openConnection(':memory:');
    migrate(raw, migrations, () => 5);
    if (!a || !b) throw new Error('expected a clone');
    expect(contentsOf(a.db)).toEqual(contentsOf(raw.db));
    a.db.exec('CREATE TABLE scratch (x INTEGER) STRICT');
    expect(schemaOf(b.db)).toEqual(schemaOf(raw.db));
    for (const c of [a, b, raw]) c.db.close();
  });

  it('enforces foreign keys and runs triggers and full-text search in a clone', () => {
    const db = migratedProjectDb();
    expect(() => db.exec("INSERT INTO slice_checklist (slice_id, position, text) VALUES ('missing', 1, 'x')")).toThrow(/FOREIGN KEY/);
    seedProject(db);
    db.exec(`UPDATE items SET updated_at = 2; INSERT INTO items_fts (items_fts) VALUES ('integrity-check')`);
    db.close();
  });

  it('lets processes sharing one run directory build the same template at once', async () => {
    const shared = join(dir, 'shared');
    mkdirSync(shared);
    const program = join(dir, 'open.mjs');
    await build({
      stdin: {
        contents: `import { openFromTemplate } from './test-template';
          import { PROJECT_MIGRATIONS } from '../migrations/project';
          openFromTemplate(':memory:', PROJECT_MIGRATIONS, Date.now).db.close();`,
        resolveDir: fileURLToPath(new URL('../../src/core', import.meta.url)),
        loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'esm', outfile: program,
    });
    const env = { ...process.env, VITEST: 'true', RELAY_DB_TEMPLATE_DIR: shared };
    await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, [program], { env })));
    expect(readdirSync(shared)).toEqual([expect.stringMatching(/^[0-9a-f]{64}\.db$/)]);
  });

  it.each([
    ['outside Vitest (production)', 'VITEST', undefined],
    ['when VITEST is not true', 'VITEST', 'false'],
    ['when opted out', 'RELAY_NO_DB_TEMPLATE', '1'],
  ])('replays migrations %s', (_name, key, value) => {
    vi.stubEnv(key, value);
    const path = join(dir, 'x.db');
    expect(openFromTemplate(path, PROJECT_MIGRATIONS, Date.now)).toBeNull();
    expect(existsSync(path)).toBe(false);
    const conn = openProjectDatabase(path);
    expect(versionsOf(conn.db)).toBe(PROJECT_MIGRATIONS.length);
    conn.db.close();
  });
});

describe('Schema checks', () => {
  test('a connection enforces foreign keys and the lifecycle check rejects states the contract does not name', () => {
    const db = openDatabase(':memory:');
    db.exec(`CREATE TABLE slices (id TEXT PRIMARY KEY, state TEXT NOT NULL ${lifecycleCheck('state')}) STRICT;
    CREATE TABLE steps (id INTEGER PRIMARY KEY, slice_id TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE) STRICT;`);
    db.prepare("INSERT INTO slices VALUES ('s1', 'active')").run();
    expect(() => db.prepare("INSERT INTO slices VALUES ('s2', 'awaiting_gate')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO slices VALUES ('s3', 'merged')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO steps (slice_id) VALUES ('missing')").run()).toThrow(/FOREIGN KEY/);
    db.close();
  });
});

// Imported the way engine and server tests will import it.
describe('Query budgets', () => {
  const SCHEMA = readFileSync(new URL('../../src/testing/standin-schema.sql', import.meta.url), 'utf8');

  /** Holds the event loop for `ms` with work, not a timer. */
  function blockFor(ms: number): void {
    const end = performance.now() + ms;
    while (performance.now() < end) { /* busy */ }
  }

  test('the 300-slice fixture builds and a budgeted read over it runs in well under 2 seconds', async () => {
    const started = performance.now();
    const db = buildSliceFixture(SCHEMA);
    const rows = await withinBudget(db, { maxQueries: 1, maxLagP99Ms: 1000 }, (counted) =>
      counted.prepare('SELECT id FROM slices WHERE milestone_id = ? ORDER BY position').all('m03'));
    expect(rows).toHaveLength(30);
    expect(db.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 300 });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('a read that scans a whole table fails until the table has its index', async () => {
    const db = buildSliceFixture(SCHEMA);
    const read = (counted: typeof db) => counted.prepare('SELECT id FROM slices WHERE title = ?').get('Slice 7');
    await expect(withinBudget(db, { maxQueries: 1 }, read)).rejects.toThrow(/full SCAN of slices/);
    await expect(withinBudget(db, { maxQueries: 1, allowScans: { slices: 'one-off report' } }, read)).resolves.toEqual({ id: 's007' });
    // A later statement of one exec, behind a comment, is checked as well.
    const batch = (counted: typeof db) => counted.exec("BEGIN; -- touch\nUPDATE slices SET position = position WHERE title = 'x'; COMMIT");
    await expect(withinBudget(db, { maxQueries: 1 }, batch)).rejects.toThrow(/full SCAN of slices in: -- touch/);
    db.exec('CREATE INDEX slices_title ON slices(title)');
    await expect(withinBudget(db, { maxQueries: 1 }, read)).resolves.toEqual({ id: 's007' });
  });

  test('work that runs more queries than its ceiling fails, naming the count and the ceiling', async () => {
    const db = buildSliceFixture(SCHEMA);
    const nPlusOne = (counted: typeof db) => {
      const milestones = counted.prepare('SELECT id FROM milestones WHERE id <= ? ORDER BY id').all('m03');
      const { all } = counted.prepare('SELECT id FROM slices WHERE milestone_id = ?'); // each call counts, not the read
      for (const { id } of milestones) all(id ?? null);
    };
    await expect(withinBudget(db, { maxQueries: 2 }, nPlusOne)).rejects.toThrow(/ran 4 queries, ceiling is 2/);
    await expect(withinBudget(db, { maxQueries: 4 }, nPlusOne)).resolves.toBeUndefined();
  });

  test('work that holds the event loop past its lag p99 limit fails, and work within it passes', async () => {
    const db = buildSliceFixture(SCHEMA);
    await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 20 }, () => blockFor(60))).rejects.toThrow(
      /event-loop lag p99 was \d+\.\d ms, limit is 20 ms/,
    );
    const yieldsThenBlock = async () => {
      for (let i = 0; i < 200; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      blockFor(60);
    };
    await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 20 }, yieldsThenBlock)).rejects.toThrow(/limit is 20 ms/);
    await expect(withinBudget(db, { maxQueries: 0, maxLagP99Ms: 1000 }, () => blockFor(5))).resolves.toBeUndefined();
  });
});
