import { expect, test } from 'vitest';
import { addWorker, controlStore, routeProjects } from './fixture';
import { loadScore, WorkerPool } from './worker-pool';

const PROJECTS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e'];

function pool() {
  const store = controlStore({ now: 1_000 });
  for (const id of PROJECTS.slice(2)) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
  routeProjects(store, PROJECTS);
  return { store, pool: new WorkerPool(store.workers) };
}

test('unified-worker-pool: five projects spread over workers by load, honouring each project\'s needs, whoever may use them', () => {
  const { store, pool: workers } = pool();
  addWorker(store, 'big', [], { cores: 16, gb: 64 }); // 4 slots
  addWorker(store, 'small', [], { cores: 8, gb: 8, tools: ['openscad'] }); // 2 slots: memory bound
  routeProjects(store, ['p-d'], 'prefer_remote', ['openscad']);

  const survey = workers.survey();
  const placed = PROJECTS.map((projectId) => {
    const { worker } = survey(projectId);
    if (worker) workers.occupy(`lease-${projectId}`, worker.id, projectId);
    return worker?.id;
  });
  // no project lists its workers: p-d needs a tool only `small` has, and the rest go to whichever is least full
  expect(placed).toEqual(['big', 'small', 'big', 'small', 'big']);
  expect(survey('p-d')).toEqual({ mode: 'prefer_remote', qualified: true, worker: undefined }); // busy, still able to
  expect(survey('p-a').worker?.id).toBe('big');

  routeProjects(store, ['p-a'], 'prefer_remote', ['webgl']);
  routeProjects(store, ['p-b'], 'local');
  const next = workers.survey();
  expect(next('p-a')).toEqual({ mode: 'prefer_remote', qualified: false, worker: undefined });
  expect(next('p-b')).toMatchObject({ mode: 'local', qualified: true }); // a project's mode does not close the pool
});

test('a placement is lost when its worker goes offline or is revoked', () => {
  const { store, pool: workers } = pool();
  const [one, two] = ['one', 'two'].map((name) => addWorker(store, name, []));
  workers.occupy('l1', one!, 'p-a');
  workers.occupy('l2', two!, 'p-a');
  expect(workers.lost()).toEqual([]);

  store.workers.setStatus(one!, 'offline');
  store.workers.revoke(two!);
  expect(workers.lost()).toEqual(['l1', 'l2']);
  workers.vacate('l1');
  expect(workers.lost()).toEqual(['l2']);
});

test('headroom-balanced-placement: live processor and memory steer jobs to the least busy worker and skip a saturated one', () => {
  const telemetry = new Map<string, { cpuPercent: number; memUsedMb: number; memTotalMb: number; load1m: number }>();
  const store = controlStore({ now: 1_000 });
  routeProjects(store, ['p-a']);
  const workers = new WorkerPool(store.workers, () => telemetry);
  addWorker(store, 'one', []);
  addWorker(store, 'two', []);
  addWorker(store, 'three', []);
  const reading = (cpuPercent: number, memUsedMb: number) => ({ cpuPercent, memUsedMb, memTotalMb: 1000, load1m: 0 });

  expect(workers.survey()('p-a').worker?.id).toBe('one'); // nothing reported: oldest first
  telemetry.set('one', reading(60, 100));
  telemetry.set('two', reading(10, 500));
  telemetry.set('three', reading(95, 100)); // processor saturated
  expect(workers.survey()('p-a').worker).toMatchObject({ id: 'two', load: 0.5 });
  telemetry.set('two', reading(10, 950)); // now memory saturated
  expect(workers.survey()('p-a').worker?.id).toBe('one');
  telemetry.set('one', reading(90, 100));
  expect(workers.survey()('p-a')).toEqual({ mode: 'prefer_remote', qualified: true, worker: undefined });
});

test('a full or saturated machine scores as no room, otherwise by its tightest of slots, processor and memory', () => {
  expect(loadScore({ jobs: 1, slots: 4, cpuPercent: 20, memUsedRatio: 0.3 })).toBe(0.3);
  expect(loadScore({ jobs: 3, slots: 4 })).toBe(0.75);
  expect([loadScore({ jobs: 4, slots: 4 }), loadScore({ jobs: 0, slots: 4, cpuPercent: 90 }), loadScore({ jobs: 0, slots: 4, memUsedRatio: 0.9 })]).toEqual([Infinity, Infinity, Infinity]);
});
