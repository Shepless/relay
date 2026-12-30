import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('dropping setup_pending keeps every worktree row intact', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 59));
  db.exec(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at, setup_pending) VALUES ('w', NULL, 'build', '/w', 'b', 'c', 'ready', 1, 1)`);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const columns = db.prepare('PRAGMA table_info(worktrees)').all().map((c) => c.name);
  expect(columns).not.toContain('setup_pending');
  expect(db.prepare('SELECT id, kind, path, branch, base_commit AS base, state, created_at AS at FROM worktrees').all())
    .toEqual([{ id: 'w', kind: 'build', path: '/w', branch: 'b', base: 'c', state: 'ready', at: 1 }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
