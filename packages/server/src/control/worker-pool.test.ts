import { expect, test } from 'vitest';
import { addWorker, controlStore, routeProjects } from './fixture';
import { WorkerPool } from './worker-pool';

const PROJECTS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e'];

function pool() {
  const store = controlStore({ now: 1_000 });
  for (const id of PROJECTS.slice(2)) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
  routeProjects(store, PROJECTS);
  return { store, pool: new WorkerPool(store.workers) };
}

test('unified-worker-pool: five projects spread over workers by load, honouring each project\'s needs and allowed list', () => {
  const { store, pool: workers } = pool();
  addWorker(store, 'big', PROJECTS, { cores: 16, gb: 64 }); // 4 slots
  addWorker(store, 'small', ['p-a', 'p-b', 'p-c', 'p-d'], { cores: 8, gb: 8, tools: ['openscad'] }); // 2 slots: memory bound
  routeProjects(store, ['p-d'], 'prefer_remote', ['openscad']);

  const survey = workers.survey();
  const placed = PROJECTS.map((projectId) => {
    const { worker } = survey(projectId);
    if (worker) workers.occupy(`lease-${projectId}`, worker.id, projectId);
    return worker?.id;
  });
  // p-d needs a tool only `small` has; p-e may not use `small` at all
  expect(placed).toEqual(['big', 'small', 'big', 'small', 'big']);
  expect(survey('p-d')).toEqual({ mode: 'prefer_remote', qualified: true, worker: undefined }); // busy, still able to
  expect(survey('p-a').worker?.id).toBe('big');

  routeProjects(store, ['p-a'], 'prefer_remote', ['webgl']);
  routeProjects(store, ['p-b'], 'local');
  const next = workers.survey();
  expect(next('p-a')).toEqual({ mode: 'prefer_remote', qualified: false, worker: undefined });
  expect(next('p-b')).toEqual({ mode: 'local', qualified: false });
});

test('a placement is lost when its worker goes offline, is revoked, or stops being allowed for the project', () => {
  const { store, pool: workers } = pool();
  const [one, two, three] = ['one', 'two', 'three'].map((name) => addWorker(store, name, PROJECTS));
  workers.occupy('l1', one!, 'p-a');
  workers.occupy('l2', two!, 'p-a');
  workers.occupy('l3', three!, 'p-a');
  expect(workers.lost()).toEqual([]);

  store.workers.setStatus(one!, 'offline');
  store.workers.revoke(two!);
  store.workers.setAllowed(three!, 'p-a', false);
  expect(workers.lost()).toEqual(['l1', 'l2', 'l3']);
  workers.vacate('l1');
  expect(workers.lost()).toEqual(['l2', 'l3']);
});
