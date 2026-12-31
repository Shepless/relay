import { afterEach, expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { releaseNotes } from '../pipeline/adapters';
import { addSlice, testProject, workflow } from '../pipeline/fixture';
import { PUBLISH_ADAPTER, ReleaseStore } from './store';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

test('a retry after the publish step succeeded keeps the published commit and recipe, though no publish phase was recorded', () => {
  const conn = testProject();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  const store = new ReleaseStore(conn);
  const release = workflow('release');
  const publish = release.steps.find((step) => step.adapter === PUBLISH_ADAPTER)!;
  const id = conn.transaction(() => {
    const releaseId = store.sync('s1', 'git-tag', 1)!;
    store.setVersion(releaseId, 'v1.2.3', 1);
    const runId = store.openRun(store.load(releaseId)!, release, 1);
    store.pin(releaseId, { commitId: 'abc123' }, 1);
    store.finishDispatch(releaseId, store.openDispatch(releaseId, runId, publish, 1, 1), 'succeeded', null, 1);
    store.setState(releaseId, 'held', 1);
    return releaseId;
  });
  const pinned = () => conn.prepare('SELECT commit_id AS commitId, target, version FROM releases WHERE id = ?').get(id);
  const before = pinned();

  addSlice(conn, 'late', 'completed');
  conn.transaction(() => {
    expect(store.sync({ milestoneId: 'm1' }, 'another-target', 2)).toBeNull();
    store.unpinForRetry(id, 2);
  });
  expect(conn.prepare("SELECT release_id FROM slices WHERE id = 'late'").get()).toEqual({ release_id: null });

  expect(pinned()).toEqual(before);
  expect(before).toMatchObject({ commitId: 'abc123', version: 'v1.2.3' });
});

test('a slice completed after a release pinned its slices stays out of its notes, its version and the release itself', async () => {
  const { repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  commit(repo, { 'a.txt': 'a' });
  sh(repo, 'tag', 'v1.0.0');
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.prepare("UPDATE slices SET slice_kind = 'bugfix'").run();
  const store = new ReleaseStore(conn);
  const id = conn.transaction(() => store.cutTrain('git-tag', 'Train', 1))!;
  conn.prepare('UPDATE releases SET milestone_id = ? WHERE id = ?').run('m1', id);
  addSlice(conn, 's2', 'completed');
  conn.prepare("UPDATE slices SET slice_kind = 'feature' WHERE id = 's2'").run();

  const { notes, version } = await releaseNotes(conn, repo, id, new AbortController().signal);
  conn.transaction(() => store.release(store.load(id)!, store.openRun(store.load(id)!, workflow('release'), 2), 3));

  expect(notes).toContain('- Slice s1');
  expect(notes).not.toContain('Slice s2');
  expect(version).toBe('v1.0.1');
  expect(conn.prepare('SELECT id, state FROM slices ORDER BY id').all()).toEqual([{ id: 's1', state: 'released' }, { id: 's2', state: 'completed' }]);
});
