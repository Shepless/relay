import { expect, test } from 'vitest';
import { addSlice, testProject, workflow } from '../pipeline/fixture';
import { PUBLISH_ADAPTER, ReleaseStore } from './store';

test('a retry after the publish step succeeded keeps the published commit and recipe, though no publish phase was recorded', () => {
  const conn = testProject();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  const store = new ReleaseStore(conn);
  const release = workflow('release');
  const publish = release.steps.find((step) => step.adapter === PUBLISH_ADAPTER)!;
  const id = conn.transaction(() => {
    const releaseId = store.sync('s1', 'git-tag', 1)!;
    const runId = store.openRun(store.load(releaseId)!, release, 1);
    store.pin(releaseId, { commitId: 'abc123' }, 1);
    store.finishDispatch(releaseId, store.openDispatch(releaseId, runId, publish, 1, 1), 'succeeded', null, 1);
    store.setState(releaseId, 'held', 1);
    return releaseId;
  });
  const pinned = () => conn.prepare('SELECT commit_id AS commitId, target FROM releases WHERE id = ?').get(id);
  const before = pinned();

  conn.transaction(() => store.unpinForRetry(id, 2));

  expect(pinned()).toEqual(before);
  expect(before).toMatchObject({ commitId: 'abc123' });
});
