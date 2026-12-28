import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { discardWorktreeSession, isWorktreeSessionDiscarded, migrate, PROJECT_MIGRATIONS, registerWorktreeSession } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('a pairing workspace is added by upgrading, tied to its chat, one per slice, kept when its slice goes, and discarded only on purpose', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 50));
  seedProject(db);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const conn = plainConnection(db);
  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('c1', 'Pair', 'claude', 'open', 1, 1), ('c2', 'Pair', 'claude', 'open', 1, 1)");

  registerWorktreeSession(conn, { sessionId: 'c1', milestoneId: 'm1', sliceId: 's2' }, 5);
  expect(() => registerWorktreeSession(conn, { sessionId: 'c2', sliceId: 's2' }, 6)).toThrow(/UNIQUE/);
  expect(() => registerWorktreeSession(conn, { sessionId: 'missing' }, 6)).toThrow(/FOREIGN KEY/);

  expect(isWorktreeSessionDiscarded(conn, 'c1')).toBe(false);
  discardWorktreeSession(conn, 'c1', 9);
  expect(isWorktreeSessionDiscarded(conn, 'c1')).toBe(true);

  db.exec("UPDATE slices SET state = 'planned' WHERE id = 's2'; DELETE FROM slice_dependencies; DELETE FROM slices WHERE id = 's2'");
  expect(db.prepare('SELECT slice_id, discarded_at FROM worktree_sessions').all()).toEqual([{ slice_id: null, discarded_at: 9 }]);
  db.exec("DELETE FROM sessions WHERE id = 'c1'");
  expect(db.prepare('SELECT count(*) AS n FROM worktree_sessions').get()).toEqual({ n: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM worktree_sessions WHERE milestone_id = 'm1'").all())).toContain('worktree_sessions_milestone');
  db.close();
});
