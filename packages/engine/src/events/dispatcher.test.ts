import { BlobStore, DomainEventsStore, openProjectDatabase } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { EventDispatcher } from './dispatcher';
import type { Subscription } from './subscription';

const fact = { kind: 'release.shipped', subject: 'r', occurrence: 'ship', occurredAt: 0, schemaVersion: 1, payload: {} } as const;
const reached = { ...fact, kind: 'milestone.target_reached' } as const;
const trigger = { listener: 'trigger:release_shipped', destination: 't', configRevision: 1 } as const;
const audit = { ...trigger, listener: 'audit:milestone_completed', destination: 'a' } as const;
const revision = () => 1;
const deliver = () => 'delivered' as const;

function setup({ onTestFinished }: TestContext) {
  vi.useFakeTimers({ now: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-'));
  const path = join(dir, 'project.db');
  const blobs = new BlobStore(join(dir, 'blobs'));
  const conn = openProjectDatabase(path);
  const store = new DomainEventsStore(conn, blobs);
  let live = conn;
  onTestFinished(() => {
    vi.useRealTimers();
    live.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    conn, store,
    restart() {
      live.db.close();
      live = openProjectDatabase(path);
      return new DomainEventsStore(live, blobs);
    },
    start(listeners: [typeof trigger.listener | typeof audit.listener, Subscription][]) {
      const dispatcher = new EventDispatcher(live, blobs, new Map(listeners));
      dispatcher.start();
      return dispatcher;
    },
    count: () => live.prepare('SELECT COUNT(*) AS n FROM domain_events').get()?.n,
    receipt: (target = 't') => live.prepare('SELECT state, attempts, due_at AS due FROM event_deliveries WHERE destination = ?').get(target),
  };
}

test('a blocked listener leaves the writer and sibling free, then loses acceptance to the next attempt', async ctx => {
  const { conn, store, start, receipt, count } = setup(ctx);
  const signals: AbortSignal[] = [];
  const releases: (() => void)[] = [];
  const dispatcher = start([
    [trigger.listener, { revision, prepare: ({ signal }) => {
      signals.push(signal);
      return new Promise(resolve => releases.push(() => resolve(() => {
        store.record({ ...fact, occurrence: 'accepted' }, []);
        return 'delivered';
      })));
    } }],
    [audit.listener, { revision, prepare: async () => deliver }],
  ]);
  await vi.advanceTimersByTimeAsync(0);
  conn.transaction(() => {
    store.record(fact, [trigger]);
    store.record(reached, [audit]);
  });
  expect(signals).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(receipt('a')?.state).toBe('delivered');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(signals[0]?.aborted).toBe(true);
  expect(receipt()).toEqual({ state: 'pending', attempts: 1, due: 35_000 });
  await vi.advanceTimersByTimeAsync(5000);
  releases[0]!();
  await Promise.resolve();
  expect(receipt()).toMatchObject({ state: 'claimed', attempts: 2 });
  expect(count()).toBe(2);
  const drained = dispatcher.drain();
  releases[1]!();
  await drained;
  expect(receipt()?.state).toBe('delivered');
  expect(count()).toBe(3);
  expect(vi.getTimerCount()).toBe(0);
});

test('restart recovers a lost claim, backs off failed local writes and stops at eight or permanent invalid input', async ctx => {
  const { conn, store, start, restart, receipt, count } = setup(ctx);
  conn.transaction(() => {
    store.record(fact, [trigger]);
    store.record({ ...reached, occurrence: 'unknown', schemaVersion: 2 }, [audit]);
    store.claim(store.due(trigger.listener, 0)[0]!, 0, 1);
  });
  const recovered = restart();
  const dispatcher = start([
    [trigger.listener, { revision, prepare: async () => () => {
      recovered.record({ ...fact, occurrence: 'partial' }, []);
      throw new Error('unavailable');
    } }],
    [audit.listener, { revision, prepare: async () => deliver }],
  ]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(receipt('a')).toEqual({ state: 'dead', attempts: 1, due: null });
  for (const delay of [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
    expect(receipt()?.due).toBe(Date.now() + delay);
    await vi.advanceTimersByTimeAsync(delay);
  }
  expect(receipt()).toEqual({ state: 'dead', attempts: 8, due: null });
  expect(count()).toBe(2);
  await dispatcher.drain();
});

test('drain cancels uncooperative work within its budget and leaves queued receipts for restart', async ctx => {
  const { conn, store, start, restart, receipt } = setup(ctx);
  const signals: AbortSignal[] = [];
  const dispatcher = start([[trigger.listener, { revision, prepare: ({ signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  } }]]);
  conn.transaction(() => store.record(fact, [trigger, { ...trigger, destination: 'u' }]));
  await vi.advanceTimersByTimeAsync(0);
  const drained = dispatcher.drain();
  await vi.advanceTimersByTimeAsync(2000);
  await drained;
  expect(signals[0]?.aborted).toBe(true);
  expect(receipt()).toEqual({ state: 'pending', attempts: 1, due: 7000 });
  expect(receipt('u')?.attempts).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  restart();
  const resumed = start([[trigger.listener, { revision, prepare: async () => deliver }]]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(receipt('u')?.state).toBe('delivered');
  expect(receipt()?.state).toBe('delivered');
  await resumed.drain();
});
