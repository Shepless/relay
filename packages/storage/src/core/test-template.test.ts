import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openGlobalStore } from '../global/store';
import { GLOBAL_MIGRATIONS } from '../migrations/global';
import { PROJECT_MIGRATIONS } from '../migrations/project';
import { migrate } from '../migrations/runner';
import { openProjectDatabase } from '../project/database';
import { openConnection } from './connection';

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
const versionsOf = (db: Db) => (db.prepare('SELECT count(*) AS n FROM schema_migrations').get() as { n: number }).n;

describe('test database template', () => {
  it('gives each fresh database the schema of a raw migration, isolated from the others', () => {
    const a = openProjectDatabase(join(dir, 'a.db'));
    const b = openProjectDatabase(join(dir, 'b.db'));
    const raw = openConnection(join(dir, 'raw.db'));
    migrate(raw, PROJECT_MIGRATIONS);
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
    const rows = conn.db.prepare('SELECT applied_at FROM schema_migrations ORDER BY version').all() as { applied_at: number }[];
    expect(rows.map((r) => r.applied_at)).toEqual(GLOBAL_MIGRATIONS.map((_, i) => i + 1));
    conn.db.close();
  });

  it('migrates an existing older file for real instead of copying the template', () => {
    const path = join(dir, 'old.db');
    const old = openConnection(path);
    migrate(old, PROJECT_MIGRATIONS.slice(0, 3));
    old.db.close();
    const conn = openProjectDatabase(path);
    expect(versionsOf(conn.db)).toBe(PROJECT_MIGRATIONS.length);
    conn.db.close();
  });

  it.each([
    ['outside Vitest', 'VITEST', 'false'],
    ['when opted out', 'RELAY_NO_DB_TEMPLATE', '1'],
  ])('replays migrations %s', (_name, key, value) => {
    vi.stubEnv(key, value);
    let calls = 0;
    const conn = openProjectDatabase(join(dir, 'x.db'), () => (calls++, 1));
    expect(calls).toBe(PROJECT_MIGRATIONS.length);
    conn.db.close();
  });
});
