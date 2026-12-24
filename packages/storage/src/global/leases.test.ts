import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

test('leases cap a scope, renew only while live, free on release, and lapse when their time is up', async () => {
  const db = migratedGlobalDb();
  const clock = { now: 0 };

  await withinBudget(db, { maxQueries: 70 }, (counted) => {
    const store = storeAt(counted, clock);
    store.projects.add({ id: 'p1', name: 'Alpha', path: '/w/alpha', position: 1 });
    const lease = (holder: string): boolean => store.leases.acquire({ scope: 'agents', holder, projectId: 'p1', capacity: 2, ttlMs: 100 });

    expect(lease('a')).toBe(true);
    expect(lease('b')).toBe(true);
    expect(lease('c')).toBe(false); // at capacity

    expect(store.leases.release('agents', 'a')).toBe(true);
    expect(store.leases.release('agents', 'a')).toBe(false);
    expect(lease('c')).toBe(true); // a's slot
    expect(() => store.leases.acquire({ scope: 'agents', holder: 'z', projectId: 'p1', capacity: 9, ttlMs: 0 })).toThrow(RangeError);

    clock.now = 90;
    expect(lease('b')).toBe(true); // renewed: now lives to 190

    clock.now = 100;
    expect(lease('d')).toBe(true); // c lapsed at 100, b still holds
    expect(lease('e')).toBe(false);

    expect(store.leases.renew('agents', 'd', 50)).toBe(true); // d now lives to 150
    expect(store.leases.liveByProject('agents')).toEqual(new Map([['p1', 2]]));

    clock.now = 190;
    expect(store.leases.liveByProject('agents')).toEqual(new Map()); // b and d lapsed, though their rows remain
    expect(store.leases.renew('agents', 'b', 100)).toBe(false); // lapsed at 190: renewal is refused, never a fresh take
    expect(store.leases.renew('agents', 'nobody', 100)).toBe(false);
    expect(store.leases.release('agents', 'b')).toBe(false); // lapsed: it held nothing to give back
    expect(lease('e')).toBe(true);
  });

  expect(db.prepare("SELECT holder FROM concurrency_leases WHERE scope = 'agents' ORDER BY holder").all()).toEqual([{ holder: 'e' }]);
  storeAt(db, clock).leases.acquire({ scope: 'tests', holder: 'f', projectId: 'p1', capacity: 1, ttlMs: 100 });
  const rows = db.prepare('SELECT id FROM concurrency_leases ORDER BY id').all() as { id: number }[];
  expect(rows).toHaveLength(2);
  const announced: (readonly [string, string | number])[] = [];
  storeAt(db, clock, announced).leases.purgeAll();
  expect(db.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 0 });
  expect(announced.toSorted(([, a], [, b]) => Number(a) - Number(b))).toEqual(rows.map(({ id }) => ['concurrency_leases', id]));
});
