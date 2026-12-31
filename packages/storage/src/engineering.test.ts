import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { plainConnection } from './global/fixture';
import { EngineeringStandardsStore, openGlobalStore, openProjectDatabase } from './index';
import { withinBudget } from './testing';

function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), 'standards-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.db');
}

test('host standards reject stale saves and keep an intentional clear across reopen', () => {
  const path = databasePath();
  const { conn, store: { standards } } = openGlobalStore(path);
  try {
    const initial = standards.read();
    expect(standards.save(initial.rev, [])).toEqual({ rev: 1, rows: [] });
    expect(() => standards.save(initial.rev, initial.rows)).toThrow(/changed/);
    expect(() => standards.save(initial.rev, [])).toThrow(/changed/);
  } finally {
    conn.db.close();
  }
  const reopened = openGlobalStore(path);
  onTestFinished(() => reopened.conn.db.close());
  expect(reopened.store.standards.read()).toEqual({ rev: 1, rows: [] });
});

test('project standards preserve order, skip unchanged writes and roll back failed replacements', async () => {
  const conn = openProjectDatabase(databasePath());
  onTestFinished(() => conn.db.close());
  const standards = new EngineeringStandardsStore(conn, 'project');
  expect(standards.read()).toEqual({ rev: 0, rows: [] });
  const rows = [{ do: 'Review', dont: 'Guess' }, { do: 'Test', dont: 'Skip' }];
  const saved = standards.save(0, rows);
  const snapshot = await withinBudget(conn.db, { maxQueries: 1 }, (db) =>
    new EngineeringStandardsStore(plainConnection(db), 'project').read());
  expect(snapshot).toEqual({ rev: 1, rows });
  const changes = conn.prepare('SELECT total_changes() AS writes');
  const before = changes.get();
  expect(standards.save(1, rows)).toEqual(saved);
  expect(changes.get()).toEqual(before);

  const reordered = rows.toReversed();
  conn.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON engineering_standards
    WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
  expect(() => standards.save(1, reordered)).toThrow('insert failed');
  expect(standards.read()).toEqual(saved);
  conn.db.exec('DROP TRIGGER fail_second');
  standards.save(1, reordered);
  expect(standards.read()).toEqual({ rev: 2, rows: reordered });
});
