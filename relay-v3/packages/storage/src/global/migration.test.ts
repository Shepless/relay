import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { GLOBAL_MIGRATIONS, migrate, openGlobalStore } from '../index';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('global.db migrates once, idempotently, into strict tables that pass the integrity and foreign-key checks', () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-global-'));
  const path = join(dir, 'global.db');

  openGlobalStore(path).conn.db.close();
  const { conn } = openGlobalStore(path); // reopening applies nothing and keeps the one settings row
  expect(migrate(conn, GLOBAL_MIGRATIONS)).toBe(0);

  const { db } = conn;
  expect(db.prepare('SELECT version, name FROM schema_migrations').all()).toEqual([{ version: 1, name: 'initial' }]);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  expect(tables).toEqual(
    ['agents', 'concurrency_leases', 'model_pools', 'previews', 'projects', 'push_subscriptions', 'schema_migrations', 'settings', 'usage_limits'].map(
      (name) => ({ name, strict: 1 }),
    ),
  );
  expect(db.prepare('SELECT count(*) AS rows FROM settings').get()).toEqual({ rows: 1 });

  // Forward-only: a history this code does not hold (a renamed migration, or a gap) is refused, not overwritten,
  // and opening such a file closes it again.
  db.prepare("UPDATE schema_migrations SET name = 'renamed' WHERE version = 1").run();
  expect(() => migrate(conn, GLOBAL_MIGRATIONS)).toThrow(/001_renamed/);
  db.prepare("UPDATE schema_migrations SET version = 2, name = 'initial'").run();
  const next = [...GLOBAL_MIGRATIONS, { version: 2, name: 'initial', sql: 'SELECT 1' }];
  expect(() => migrate(conn, next)).toThrow(/has migration 002_initial where this program expects 001_initial/);
  db.close();
  expect(() => openGlobalStore(path)).toThrow(/002_initial/);
});
