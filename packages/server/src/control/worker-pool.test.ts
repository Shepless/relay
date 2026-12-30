import { expect, test } from 'vitest';
import { addWorker, controlStore } from './fixture';
import { loadScore, WorkerPool, workerSlots } from './worker-pool';

const PROJECTS = ['p-a', 'p-b', 'p-c', 'p-d', 'p-e'];

function pool() {
  const store = controlStore({ now: 1_000 });
  for (const id of PROJECTS.slice(2)) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
  return { store, pool: new WorkerPool(store.workers) };
}

test('unified-worker-pool: five projects spread over every online worker by load', () => {
  const { store, pool: workers } = pool();
  addWorker(store, 'big', { cores: 16, gb: 64 }); // 8 slots
  addWorker(store, 'small', { cores: 8, gb: 4 }); // 2 slots: memory bound

  const survey = workers.survey();
  const placed = PROJECTS.map((projectId) => {
    const { worker } = survey();
    if (worker) workers.occupy(`lease-${projectId}`, worker.id, projectId);
    return worker?.id;
  });
  // no project lists its workers: each job goes to whichever is least full
  expect(placed).toEqual(['big', 'small', 'big', 'big', 'big']);
  expect(survey().worker?.id).toBe('small'); // both half full: the one with fewer jobs
});

test('scheduler-matches-worker-ai-tool: only a worker with the tool installed and signed in takes its turn', () => {
  const { store, pool: workers } = pool();
  addWorker(store, 'none', { tools: [] });
  addWorker(store, 'missing', { tools: [{ name: 'codex', ready: false }] });
  addWorker(store, 'lapsed', { tools: [{ name: 'codex', ready: true, signedIn: false }] });
  addWorker(store, 'other', { tools: [{ name: 'claude', ready: true, signedIn: true }] });

  expect(workers.survey('agent', 'codex')()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
  expect(workers.survey('agent', 'claude')().worker?.id).toBe('other');
  addWorker(store, 'older', { tools: [{ name: 'codex', ready: true }] }); // says nothing of sign-in
  expect(workers.survey('agent', 'codex')().worker?.id).toBe('older');
});

test('a placement is lost when its worker goes offline or is revoked', () => {
  const { store, pool: workers } = pool();
  const [one, two] = ['one', 'two'].map((name) => addWorker(store, name));
  workers.occupy('l1', one!, 'p-a');
  workers.occupy('l2', two!, 'p-a');
  expect(workers.lost()).toEqual([]);

  store.workers.setStatus(one!, 'offline');
  store.workers.revoke(two!);
  expect(workers.lost()).toEqual(['l1', 'l2']);
  workers.vacate('l1');
  expect(workers.lost()).toEqual(['l2']);
});

test('a paused worker takes no new job but keeps the ones it is running, until resumed', () => {
  const { store, pool: workers } = pool();
  const one = addWorker(store, 'one');
  workers.occupy('l1', one, 'p-a');

  store.workers.setPaused(one, true);
  expect(workers.survey()()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
  expect(workers.lost()).toEqual([]);
  expect(workers.running()).toEqual(new Map([[one, 1]]));

  workers.vacate('l1');
  expect(workers.survey()().worker).toBeUndefined(); // still paused, though now idle
  store.workers.setPaused(one, false);
  expect(workers.survey()().worker?.id).toBe(one);
});

test('pool-excludes-provisioning-workers: a worker takes no job while provisioning and is eligible as soon as it finishes', () => {
  let installing = true;
  const store = controlStore({ now: 1_000 });
  const one = addWorker(store, 'one');
  const survey = () => new WorkerPool(store.workers, undefined, (id) => installing && id === one).survey()();

  expect(survey()).toMatchObject({ qualified: false, worker: undefined, roomy: [] });
  installing = false;
  expect(survey().worker?.id).toBe(one);
});

test('headroom-balanced-placement: live processor and memory steer jobs to the least busy worker and skip a saturated one', () => {
  const telemetry = new Map<string, { cpuPercent: number; memUsedMb: number; memTotalMb: number; load1m: number }>();
  const store = controlStore({ now: 1_000 });
  const workers = new WorkerPool(store.workers, () => telemetry);
  addWorker(store, 'one');
  addWorker(store, 'two');
  addWorker(store, 'three');
  const reading = (cpuPercent: number, memUsedMb: number) => ({ cpuPercent, memUsedMb, memTotalMb: 1000, load1m: 0 });

  expect(workers.survey()().worker?.id).toBe('one'); // nothing reported: oldest first
  telemetry.set('one', reading(60, 100));
  telemetry.set('two', reading(10, 500));
  telemetry.set('three', reading(95, 100)); // processor saturated
  expect(workers.survey()().worker).toMatchObject({ id: 'two', load: 0.1 });
  telemetry.set('two', reading(10, 950)); // now memory saturated
  expect(workers.survey()().worker?.id).toBe('one');
  telemetry.set('one', reading(90, 100));
  expect(workers.survey()()).toMatchObject({ qualified: true, worker: undefined, roomy: [] });
});

test('fastest-check-placement: a survey lists every worker with room for the kind, least loaded first choice', () => {
  const { store, pool: workers } = pool();
  const big = addWorker(store, 'big', { cores: 16, gb: 64 }); // 4 test slots
  const small = addWorker(store, 'small', { cores: 4, gb: 4 }); // 1 test slot
  workers.occupy('l1', small, 'p-a', 'test');
  expect(workers.survey('test')().roomy.map(({ id }) => id)).toEqual([big]);
  workers.vacate('l1');
  const choice = workers.survey('test')();
  expect(choice.roomy.map(({ id }) => id)).toEqual([big, small]);
  expect(choice.worker?.id).toBe(big);
});

test('a full or saturated machine scores as no room, otherwise by its tighter of slots and processor (memory only saturates)', () => {
  expect(loadScore({ jobs: 1, slots: 4, cpuPercent: 20, memUsedRatio: 0.65 })).toBe(0.25);
  expect(loadScore({ jobs: 0, slots: 4, cpuPercent: 40, memUsedRatio: 0.65 })).toBe(0.4);
  expect(loadScore({ jobs: 3, slots: 4 })).toBe(0.75);
  expect([loadScore({ jobs: 4, slots: 4 }), loadScore({ jobs: 0, slots: 4, cpuPercent: 90 }), loadScore({ jobs: 0, slots: 4, memUsedRatio: 0.9 })]).toEqual([Infinity, Infinity, Infinity]);
});

test('worker-split-agent-test-slots: agents get one slot per 2 cores / 2 GB, tests one per 4 cores / 4 GB, and together never pass the agent total', () => {
  const caps = (cpuCores: number, gb: number) => ({ cpuCores, memoryMb: gb * 1024 }) as Parameters<typeof workerSlots>[0];
  expect([workerSlots(caps(8, 16)), workerSlots(caps(8, 16), 'test')]).toEqual([4, 2]);
  expect([workerSlots(caps(11, 18)), workerSlots(caps(11, 18), 'test')]).toEqual([5, 2]);
  expect([workerSlots(caps(1, 1)), workerSlots(caps(1, 1), 'test')]).toEqual([1, 1]);

  const { store, pool: workers } = pool();
  const id = addWorker(store, 'box', { cores: 8, gb: 16 });
  workers.occupy('t1', id, 'p-a', 'test');
  expect(workers.survey('test')().worker?.id).toBe(id);
  workers.occupy('t2', id, 'p-b', 'test');
  expect(workers.survey('test')().worker).toBeUndefined(); // test cap of 2 reached
  expect(workers.survey('agent')().worker?.id).toBe(id); // agents still have 2 of 4
  workers.occupy('a1', id, 'p-a');
  workers.occupy('a2', id, 'p-b');
  expect(workers.survey()().worker).toBeUndefined(); // total cap of 4 reached
  expect(workers.running('test')).toEqual(new Map([[id, 2]]));
});

test('governor-matches-custom-machine-labels: a job needing labels goes only to a worker carrying every one, and names what is missing otherwise', () => {
  const { store, pool: workers } = pool();
  addWorker(store, 'plain'); // no labels: never a candidate
  const gpu = addWorker(store, 'gpu');
  const both = addWorker(store, 'both');
  store.workers.setLabels(gpu, ['gpu']);
  store.workers.setLabels(both, ['gpu', 'xcode-16']);

  expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu'] })().worker?.id).toBe('both');
  workers.occupy('l1', both, 'p-a');
  expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu', 'xcode-16'] })().worker?.id).toBe('both');
  expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu', 'xcode-16'] })().unmet).toBeUndefined();
  store.workers.setLabels(both, []);
  expect(workers.survey('agent', undefined, { os: ['linux'], labels: ['gpu', 'xcode-16'] })().unmet).toEqual({ cause: 'missing_label', missing: ['gpu', 'xcode-16'] });
});

test('worker-capability-gate: a worker without project setup is never chosen, with or without a machine need, and is reported as outdated', () => {
  const { store, pool: workers } = pool();
  addWorker(store, 'old', { projectSetup: false });
  expect(workers.survey()()).toMatchObject({ qualified: false, worker: undefined, unmet: { cause: 'worker_outdated' } });
  expect(workers.survey('agent', undefined, { os: ['linux'] })().unmet).toEqual({ cause: 'worker_outdated' });
  addWorker(store, 'new');
  expect(workers.survey()().worker?.id).toBe('new');
});
