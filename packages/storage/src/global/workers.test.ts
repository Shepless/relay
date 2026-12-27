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
  store.workers.setAllowed(first, 'p1', true);
  store.workers.setAllowed(second, 'p1', true);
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

test('status, capabilities and a project’s routing read back as they were set', () => {
  const { store, clock } = paired();
  expect(store.workers.routing('p1')).toEqual({ mode: 'local', needs: [] });
  clock.now = 20;

  store.workers.setStatus(first, 'online');
  store.workers.setCapabilities(first, capabilities);
  store.workers.setRouting('p1', { mode: 'remote_only', needs: ['git', 'browser'] });

  expect(store.workers.list()[0]).toEqual({ id: first, name: 'box', status: 'online', capabilities, createdAt: 10, lastSeenAt: 20, projectIds: ['p1'] });
  expect(store.workers.routing('p1')).toEqual({ mode: 'remote_only', needs: ['git', 'browser'] });
});

test('revoking, deleting a worker or removing a project cleans up the links', () => {
  const { store, announced, links } = paired();
  announced.length = 0;

  expect(store.workers.revoke(first)).toBe(true);
  expect(announced).toEqual([['workers', first], ['worker_projects', 'p1']]);
  expect(links()).toEqual([{ id: second }]);
  expect(store.workers.authenticate(first, 'first-secret')).toBe(false);
  expect([store.workers.setStatus(first, 'online'), store.workers.setAllowed(first, 'p1', true), store.workers.revoke(first)]).toEqual([false, false, false]);

  store.projects.remove('p1');
  expect(links()).toEqual([]);

  store.projects.add({ id: 'p2', name: 'B', path: '/w/b', position: 0 });
  store.workers.setAllowed(second, 'p2', true);
  expect(store.workers.remove(second)).toBe(true);
  expect(links()).toEqual([]);
  expect(store.workers.list().map((worker) => worker.id)).toEqual([first]);
});
