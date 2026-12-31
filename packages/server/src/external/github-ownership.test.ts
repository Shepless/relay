import { expect, test, vi } from 'vitest';
import { controlStore } from '../control/fixture';
import { HostInbox } from '../control/host-inbox';
import { GithubOwnership } from './github-ownership';

const pull = (prNumber: number) => ({ prNumber, title: `PR ${prNumber}`, url: `https://github.com/O/R/pull/${prNumber}`, branch: `b${prNumber}` });

function setup() {
  const clock = { now: 1000 };
  const store = controlStore(clock);
  for (const [i, id] of ['p1', 'p2', 'p3'].entries()) store.projects.add({ id, name: id, path: `/w/${id}`, position: i + 2 });
  store.githubPulls.setProjectRepo('p1', 'o/r');
  clock.now = 2000;
  store.githubPulls.setProjectRepo('p2', 'o/r');
  const tick = vi.fn(() => Promise.resolve());
  return { store, tick, ownership: new GithubOwnership({ store, watcher: { tick } }) };
}

test('observing claims only the signed-in user\'s pull requests (forks too) for the earliest watcher, and reports host-wide owners', async () => {
  const { ownership } = setup();
  const page = [{ ...pull(1), mine: true }, { ...pull(2), mine: false }, { ...pull(3), mine: true }];
  // p3 does not watch the repository: nothing is claimed for it, and it learns only that
  expect(await ownership.handle('p3', { op: 'observe', repo: 'o/r', pulls: page })).toEqual({ op: 'observed', watching: false, owners: [] });
  // p2 watches it too, but storage hands claims to the earliest watcher, p1; the mine-only filter leaves #2 unclaimed
  expect(await ownership.handle('p2', { op: 'observe', repo: 'O/R', pulls: page })).toEqual({
    op: 'observed',
    watching: true,
    owners: [{ projectId: 'p1', prNumber: 1, linked: false, adopted: false }, { projectId: 'p1', prNumber: 3, linked: false, adopted: false }],
  });
});

test('owning records adoption for the calling project, looks at once, and is refused with alerts off or when another project watches it', async () => {
  const { ownership, tick, store } = setup();
  expect(await ownership.handle('p3', { op: 'own', repo: 'o/r', pull: pull(2) })).toEqual({ op: 'refused', block: 'alerts_off' });
  expect(tick).not.toHaveBeenCalled();

  expect(await ownership.handle('p1', { op: 'own', repo: 'o/r', pull: pull(2) })).toEqual({ op: 'owned' });
  expect(tick).toHaveBeenCalledTimes(1);
  expect(await ownership.handle('p2', { op: 'own', repo: 'o/r', pull: pull(2) })).toEqual({ op: 'refused', block: 'owned_elsewhere' });
  expect(tick).toHaveBeenCalledTimes(1);
  expect(await ownership.handle('p2', { op: 'observe', repo: 'o/r', pulls: [{ ...pull(2), mine: false }] })).toMatchObject({
    owners: [{ projectId: 'p1', prNumber: 2, adopted: true }],
  });

  const detail = {
    title: 'PR 2', failedChecks: [{ name: 'lint', annotations: [] }],
    groups: [{ kind: 'thread', threadId: 't' }],
    items: [{ id: 'm', g: 0, author: { login: 'dev', role: 'team' }, at: '2026-01-01T00:00:00Z', body: 'Please fix' }],
  };
  store.githubPulls.recordObservation('p1', 2, {
    headSha: 'abc', ci: 'red', review: null, conflict: 'merge', nextAt: 3000,
    summary: { v: 1, checks: 'FAILURE', review: 'CHANGES_REQUESTED', detail },
  });
  store.githubPulls.dismissAlert('p1', 2, 'conflict', 'merge');
  const read = { op: 'pull_status', repo: 'O/R', prNumber: 2 } as const;
  const before = store.githubPulls.ownersOf('o/r', [2]);
  expect(await ownership.handle('p1', read)).toMatchObject({
    op: 'pull_status', prNumber: 2, status: { headSha: 'abc', stale: false, checks: 'FAILURE', review: 'CHANGES_REQUESTED', detail },
  });
  const missing = { op: 'pull_status', prNumber: 2, status: null };
  expect(await ownership.handle('p2', read)).toEqual(missing);
  expect(await ownership.handle('p1', { ...read, repo: 'other/repo' })).toEqual(missing);
  expect(tick).toHaveBeenCalledTimes(1);
  expect(store.githubPulls.ownersOf('o/r', [2])).toEqual(before);
  const inbox = new HostInbox({ store, now: () => 2000 });
  expect(inbox.page('p1').items).toMatchObject([{
    projectId: 'p1', prNumber: 2, fingerprint: 'red', url: pull(2).url,
    item: { kind: 'github_ci', title: 'Checks failed on pull request #2', subtitle: 'lint · PR 2', occurredAt: 2000 },
  }]);
  expect(inbox.page('p2').items).toEqual([]);
});
