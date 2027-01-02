import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openGlobalStore } from '../global/store';
import { migratedProjectDb, seedProject } from '../project/fixture';
import { GLOBAL_MIGRATIONS } from '../migrations/global';
import { PROJECT_MIGRATIONS } from '../migrations/project';
import { migrate } from '../migrations/runner';
import { openProjectDatabase } from '../project/database';
import { openConnection } from './connection';
import { openFromTemplate } from './test-template';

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
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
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
