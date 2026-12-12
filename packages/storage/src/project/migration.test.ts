import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../index';
import { migratedProjectDb, seedProject } from './fixture';

test('026 carries a 025 project over: slices in flight start with no repairs spent in either lane, and the lane is checked', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 25));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 25);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare("SELECT check_repairs, review_repairs, repair_lane FROM pipeline_runtime WHERE slice_id = 's1'").get())
    .toEqual({ check_repairs: 0, review_repairs: 0, repair_lane: null });
  expect(() => db.exec("UPDATE pipeline_runtime SET check_repairs = -1 WHERE slice_id = 's1'")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE pipeline_runtime SET repair_lane = 'build' WHERE slice_id = 's1'")).toThrow(/CHECK/);
  db.exec("UPDATE pipeline_runtime SET review_repairs = 2, repair_lane = 'review' WHERE slice_id = 's1'");
  db.close();
});
