import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('open runs keep their two-reviewer setting under the new name; finished runs are left alone', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 53));
  seedProject(db);
  const snapshot = JSON.stringify({ steps: [{ step_name: 'review', parallelReviewers: 2 }] });
  const insert = db.prepare("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES (?, 'o', ?, 'running', 1, 1, ?)");
  insert.run('open-run', snapshot, null);
  insert.run('done-run', snapshot, 2);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const json = (id: string): string => (db.prepare('SELECT pipeline_json AS j FROM runs WHERE id = ?').get(id) as { j: string }).j;
  expect(JSON.parse(json('open-run')).steps[0]).toEqual({ step_name: 'review', parallelModels: 2 });
  expect(json('done-run')).toBe(snapshot);
  db.close();
});
