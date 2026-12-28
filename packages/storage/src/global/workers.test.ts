import type { WorkerCapabilities, WorkerId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const first = '00000000-0000-4000-8000-000000000001' as WorkerId;
const second = '00000000-0000-4000-8000-000000000002' as WorkerId;
const ready = { ready: true };
const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16000, tools: [], browser: ready, webgl: ready };

function paired() {
  const db = migratedGlobalDb();
  const announced: (readonly [string, string | number])[] = [];
  const clock = { now: 10 };
  const store = storeAt(db, clock, announced);
  store.projects.add({ id: 'p1', name: 'A', path: '/w/a', position: 0 });
  store.workers.create({ id: first, name: 'box', credential: 'first-secret' });
  store.workers.create({ id: second, name: 'other', credential: 'second-secret' });
  // links from before every worker served every project; nothing writes them now
  const link = db.prepare('INSERT INTO worker_projects (worker_id, project_id) VALUES (?, ?)');
  link.run(first, 'p1');
  link.run(second, 'p1');
  const links = () => db.prepare('SELECT worker_id AS id FROM worker_projects ORDER BY id').all();
  return { db, store, clock, announced, links };
}

test('a credential is held only as its hash and signs in only its own worker', () => {
  const { db, store } = paired();

  const stored = JSON.stringify(db.prepare('SELECT * FROM workers').all());
  expect(stored).not.toContain('secret');
  expect(JSON.stringify(store.workers.list())).not.toMatch(/secret|hash/i);
  expect(store.workers.authenticate(first, 'first-secret')).toBe(true);
  expect(store.workers.authenticate(first, 'second-secret')).toBe(false);
  expect(() => db.prepare('UPDATE workers SET credential_hash = ?').run('first-secret')).toThrow(/CHECK/);
});

test('status and capabilities read back as they were set', () => {
  const { store, clock } = paired();
  clock.now = 20;

  store.workers.setStatus(first, 'online');
  store.workers.setCapabilities(first, capabilities);

  expect(store.workers.list()[0]).toEqual({ id: first, name: 'box', status: 'online', paused: false, labels: [], ignoredTools: [], capabilities, createdAt: 10, lastSeenAt: 20 });
});

test('a pause outlasts a restart and reconnection until resumed, and a revoked worker takes none', () => {
  const { db, store, clock, announced } = paired();
  announced.length = 0;

  expect(store.workers.setPaused(first, true)).toBe(true);
  expect(announced).toEqual([['workers', first]]);

  const reopened = storeAt(db, clock, announced);
  reopened.workers.setStatus(first, 'online');
  expect(reopened.workers.list().map((worker) => worker.paused)).toEqual([true, false]);
  expect(reopened.workers.setPaused(first, false)).toBe(true);
  expect(reopened.workers.list()[0]!.paused).toBe(false);

  reopened.workers.revoke(first);
  expect(reopened.workers.setPaused(first, true)).toBe(false);
});

test('signed-out AI tools are kept per machine and only valid ones are stored', () => {
  const { store } = paired();
  expect(store.workers.setIgnoredTools(first, ['claude', 'agy'])).toBe(true);
  store.workers.setLocalIgnoredTools(['codex']);
  expect(store.workers.list()[0]!.ignoredTools).toEqual(['claude', 'agy']);
  expect(store.workers.localIgnoredTools()).toEqual(['codex']);
  expect(() => store.workers.setIgnoredTools(first, ['claude', 'claude'])).toThrow();
  expect(() => store.workers.setLocalIgnoredTools(['copilot' as 'claude'])).toThrow();
});

test('labels are kept per machine and only valid ones are stored', () => {
  const { store, announced } = paired();
  announced.length = 0;

  expect(store.workers.setLabels(first, ['xcode-16', 'gpu'])).toBe(true);
  store.workers.setLocalLabels(['solidworks']);
  expect(announced).toEqual([['workers', first], ['workers', 'local']]);
  expect(store.workers.list().map((worker) => worker.labels)).toEqual([['xcode-16', 'gpu'], []]);
  expect(store.workers.localLabels()).toEqual(['solidworks']);

  for (const bad of [['Has Space'], ['gpu', 'gpu'], Array.from({ length: 17 }, (_, n) => `l${n}`)]) {
    expect(() => store.workers.setLabels(first, bad), bad.join()).toThrow();
    expect(() => store.workers.setLocalLabels(bad), bad.join()).toThrow();
  }
  store.workers.revoke(first);
  expect(store.workers.setLabels(first, [])).toBe(false);
});

test('revoking, deleting a worker or removing a project cleans up the links', () => {
  const { db, store, announced, links } = paired();
  announced.length = 0;

  expect(store.workers.revoke(first)).toBe(true);
  expect(announced).toEqual([['workers', first], ['worker_projects', 'p1']]);
  expect(links()).toEqual([{ id: second }]);
  expect(store.workers.authenticate(first, 'first-secret')).toBe(false);
  expect([store.workers.setStatus(first, 'online'), store.workers.revoke(first)]).toEqual([false, false]);

  store.projects.remove('p1');
  expect(links()).toEqual([]);

  store.projects.add({ id: 'p2', name: 'B', path: '/w/b', position: 0 });
  db.prepare('INSERT INTO worker_projects (worker_id, project_id) VALUES (?, ?)').run(second, 'p2');
  expect(store.workers.remove(second)).toBe(true);
  expect(links()).toEqual([]);
  expect(store.workers.list().map((worker) => worker.id)).toEqual([first]);
});
