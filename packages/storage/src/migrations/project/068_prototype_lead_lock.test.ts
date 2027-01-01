import { expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';
import sql from './068_prototype_lead_lock';

const previous = PROJECT_MIGRATIONS.slice(0, 67);
const through068 = [...previous, { version: 68, name: 'prototype_lead_lock', sql }];

test('fresh and existing databases gain an empty Lead lock on prototypes, once', () => {
  for (const fresh of [true, false]) {
    const db = migratedProjectDb(fresh ? [] : previous);
    onTestFinished(() => db.close());
    const conn = plainConnection(db);
    if (!fresh) {
      seedProject(db);
      db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('s1', 'Pair', 'claude', 'open', 1, 1)");
      db.exec("INSERT INTO worktree_sessions (session_id, created_at) VALUES ('s1', 1)");
    }
    expect(migrate(conn, through068)).toBe(fresh ? 68 : 1);
    expect(migrate(conn, through068)).toBe(0);
    expect(conn.prepare('SELECT locked_for_lead_at FROM worktree_sessions').all())
      .toEqual(fresh ? [] : [{ locked_for_lead_at: null }]);
    expect(conn.prepare("SELECT type FROM pragma_table_info('worktree_sessions') WHERE name = 'locked_for_lead_at'").get()).toEqual({ type: 'INTEGER' });
  }
});
