import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openGlobalStore } from '../global/store';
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

  it('never uses the template for in-memory databases', () => {
    expect(openFromTemplate(':memory:', PROJECT_MIGRATIONS, Date.now)).toBeNull();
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
