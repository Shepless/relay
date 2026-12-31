import { expect, test } from 'vitest';
import { ProjectIntegrationsStore } from '../integrations/registry';
import { addSlice, testProject } from '../pipeline/fixture';
import { writeMove } from '../pipeline/fsm';
import { syncTargetReady } from './milestones';

test('the last completion and its train roll back together, and manual completion leaves the slice available', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  const complete = () => {
    writeMove(conn, { sliceId: 's1', event: 'completed', to: 'completed', at: 2 });
    return syncTargetReady(conn, 's1', 2);
  };
  expect(() => conn.transaction(() => {
    conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone'").run();
    expect(complete()).toBeTruthy();
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(conn.prepare('SELECT state, release_id FROM slices').get()).toEqual({ state: 'active', release_id: null });
  expect(conn.transaction(complete)).toBeNull();
  expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
});

test('settling the final PR pins the saved deployment and every ready slice in one pending train', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  addSlice(conn, 's2', 'completed');
  conn.db.exec(`UPDATE project_settings SET release_policy = 'auto_on_milestone', target_branch = 'main';
    UPDATE slices SET pr_state = 'open' WHERE id = 's2'`);
  const target = { integrationKey: 'relay', mode: 'tag' } as const;
  const id = conn.transaction(() => {
    new ProjectIntegrationsStore(conn).saveDeployment(target, 2);
    expect(syncTargetReady(conn, 's1', 2)).toBeNull();
    conn.prepare("UPDATE slices SET pr_state = 'merged', landed_branch = 'main' WHERE id = 's2'").run();
    return syncTargetReady(conn, { milestoneId: 'm1' }, 3);
  });
  expect(conn.prepare('SELECT id, state, target FROM releases').all()).toEqual([{ id, state: 'pending', target: JSON.stringify(target) }]);
  expect(conn.prepare('SELECT DISTINCT release_id FROM slices').all()).toEqual([{ release_id: id }]);
});
