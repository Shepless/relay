import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, type TestContext } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { BlobStore, DomainEventsStore, openProjectDatabase, sweepOrphanBlobs } from '../../src/index';
import { count } from '../../src/project/fixture';
import { withinBudget } from '../../src/testing/budget';

describe('Domain events', () => {
  const DAY = 86_400_000;
  const fact = { kind: 'release.shipped', subject: 'r', occurrence: 'ship', occurredAt: 0, schemaVersion: 1, payload: {} } as const;
  const target = { listener: 'trigger:release_shipped', destination: 't', configRevision: 1 } as const;

  function setup({ onTestFinished }: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), 'events-'));
    const conn = openProjectDatabase(join(dir, 'project.db'));
    onTestFinished(() => {
      conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const blobs = new BlobStore(join(dir, 'blobs'));
    const store = new DomainEventsStore(conn, blobs);
    return { conn, blobs, store, db: conn.db, write: conn.transaction.bind(conn) };
  }

  test('capture follows the committing write, freezes membership and keeps overflow until the last receipt expires', ctx => {
    const { conn, blobs, store, db, write } = setup(ctx);
    const payload = { x: 'é'.repeat(1021) };
    const event = { ...fact, payload };
    expect(() => store.record(event, [target])).toThrow(/transaction/);
    expect(() => write(() => store.record(event, []))).toThrow(/Prepare overflow/);
    db.exec('CREATE TEMP TABLE source(revision INTEGER) STRICT; INSERT INTO source VALUES (1)');
    const source = { expected: 1, current: () => Number(db.prepare('SELECT revision FROM source').get()!.revision) };
    expect(() => write(() => store.withPrepared(event, source, () => {}))).toThrow(/before opening/);
    let hash = '';
    expect(() => store.withPrepared(event, source, (record, staged) => {
      hash = staged!;
      expect(sweepOrphanBlobs(conn, blobs, [hash])).toBe(0);
      expect(() => write(() => {
        db.exec('UPDATE source SET revision = 2');
        record([target]);
      })).toThrow(/Stale event source/);
      return write(() => {
        record([target]);
        expect(blobs.remove(hash)).toBe(false);
        store.record({ ...fact, occurrence: 'invalid' }, [target, target]);
      });
    })).toThrow(/UNIQUE/);
    expect(count(db, 'domain_events') + count(db, 'event_deliveries')).toBe(0);
    expect(sweepOrphanBlobs(conn, blobs, [hash])).toBe(1);

    const scoped = { ...fact, kind: 'slice.completed', scope: 'milestone', payload: { scope: 'work' } } as const;
    expect(() => write(() => store.record(scoped, [{ ...target, listener: 'lead' }]))).toThrow(/subscriber/);
    expect(store.read(write(() => store.record(scoped, [])))).toEqual(scoped);
    const shared = store.withPrepared({ ...event, occurrence: 'shared' }, source, record => write(() => record([])));
    const original = { ...payload };
    const id = store.withPrepared(event, source, record => {
      payload.x = payload.x.slice(1);
      const captured = write(() => record([target]));
      expect(write(() => record([{ ...target, destination: 'new' }]))).toBe(captured);
      return captured;
    });
    expect(store.due(target.listener, 0).map(d => d.destination)).toEqual(['t']);
    expect(() => write(() => store.record(event, []))).toThrow(/Conflicting/);
    const inline = write(() => store.record({ ...event, occurrence: 'another' }, []));
    expect(store.read(inline)?.payload).toEqual(payload);
    const prune = (now: number, expected: string[]) => {
      const page = write(() => store.prune(now));
      expect(page).toEqual({ cursor: null, candidates: expected });
      return sweepOrphanBlobs(conn, blobs, page.candidates);
    };
    expect(prune(31 * DAY, [hash])).toBe(0);
    expect(store.read(shared)).toBeNull();
    expect(store.read(inline)).toBeNull();
    expect(store.read(id)?.payload).toEqual(original);
    const claim = write(() => store.claim(store.due(target.listener, 31 * DAY)[0]!, 31 * DAY, 1))!;
    write(() => store.settle(claim, 31 * DAY, 'delivered'));
    expect(prune(38 * DAY - 1, [])).toBe(0);
    expect(prune(38 * DAY, [hash])).toBe(1);
  });

  test('one changed destination skips, expired attempts back off and stale acceptance rolls back', ctx => {
    const { store, db, write } = setup(ctx);
    const id = write(() => store.record(fact, [target, { ...target, destination: 'other' }]));
    const [changed, due] = store.due(target.listener, 0);
    expect(write(() => store.claim(changed!, 0, 2))).toBeNull();
    const first = write(() => store.claim(due!, 0, 1))!;
    expect(write(() => store.claim(due!, 0, 1))).toBeNull();
    expect(store.nextDue()).toBe(first.dueAt);
    const take = (now: number) => write(() => store.claim(store.due(target.listener, now)[0]!, now, 1));
    expect(() => write(() => store.settle(first, first.dueAt, 'delivered'))).toThrow(/Stale/);
    expect(take(first.dueAt)).toBeNull();
    let now = first.dueAt + 5000;
    for (let attempt = 2; attempt <= 8; attempt++) {
      expect(store.nextDue()).toBe(now);
      const claim = take(now)!;
      if (attempt === 2) {
        expect(() => write(() => {
          store.record({ ...fact, occurrence: 'effect' }, []);
          store.settle(first, first.dueAt - 1, 'delivered'); // Even a lagging clock cannot revive an earlier attempt.
        })).toThrow(/Stale/);
        expect(count(db, 'domain_events')).toBe(1);
      }
      write(() => store.settle(claim, now, 'retry'));
      if (attempt < 8) now += 5000 * 2 ** (attempt - 1);
    }
    expect(store.nextDue()).toBeNull();
    expect(db.prepare('SELECT state, attempts FROM event_deliveries ORDER BY destination').all())
      .toEqual([{ state: 'skipped', attempts: 0 }, { state: 'dead', attempts: 8 }]);
    write(() => store.prune(now + 30 * DAY - 1));
    expect(store.read(id)).toEqual(fact);
    write(() => store.prune(now + 30 * DAY));
    expect(store.read(id)).toBeNull();
  });
});

describe('Domain events at scale', () => {
  test('capture, claim, settlement and cleanup seek bounded pages across 100 pages of expired events', async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'event-scale-'));
    const { db } = openProjectDatabase(join(dir, 'project.db'));
    onTestFinished(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const blobs = new BlobStore(join(dir, 'blobs'));
    const now = 40 * 86_400_000;
    db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 10100)
    INSERT INTO domain_events(event_id, kind, schema_version, subject, occurrence, occurred_at, payload_json)
      SELECT i, 'release.shipped', 1, 'release', i, 1, '{}' FROM n;
    INSERT INTO event_deliveries(event_id, listener, destination, config_revision, state, terminal_at, due_at)
      SELECT event_id, 'trigger:release_shipped', 't', 1,
        CASE WHEN sequence <= 100 THEN 'pending' ELSE 'delivered' END,
        CASE WHEN sequence > 100 THEN 1 END, CASE WHEN sequence <= 100 THEN ${now + 1} END FROM domain_events;
    BEGIN IMMEDIATE;
  `);
    const plans = new Set<string>();
    const budget = <T>(maxQueries: number, work: (store: DomainEventsStore) => T) =>
      withinBudget(db, { maxQueries, allowScans: { json_each: 'Only supplied destinations or one cleanup page' } },
        handle => work(new DomainEventsStore({
          ...plainConnection(handle),
          prepare(sql) {
            const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
            if (plan.includes('TEMP B-TREE')) throw new Error(plan);
            plans.add(plan);
            return handle.prepare(sql);
          },
        }, blobs)));
    const listener = 'trigger:release_shipped';
    await budget(3, store => store.record({
      kind: 'release.shipped', subject: 'r', occurrence: 'new', occurredAt: now, schemaVersion: 1, payload: {},
    }, Array.from({ length: 200 }, (_, i) => ({ listener, destination: String(i), configRevision: 1 }))));
    expect(await budget(1, store => store.nextDue())).toBe(now);
    const claim = await budget(2, store => {
      const due = store.due(listener, now);
      expect(due).toHaveLength(100);
      return store.claim(due[0]!, now, 1);
    });
    await budget(1, store => store.settle(claim!, now, 'delivered'));
    const { cursor, candidates } = await budget(2, store => store.prune(now));
    expect(candidates).toEqual([]);
    expect(cursor?.sequence).toBe(100);
    expect((await budget(2, store => store.prune(now, cursor))).cursor?.sequence).toBe(200);
    // A resume near the end of a shared timestamp must seek past the earlier pages.
    const tail = await budget(2, store => store.prune(now, { occurredAt: 1, sequence: 10000 }));
    expect(tail.cursor?.sequence).toBe(10100);
    expect(count(db, 'domain_events')).toBe(9901);
    expect(count(db, 'event_deliveries')).toBe(10100);
    const plan = [...plans].join('\n');
    expect(plan).toMatch(/SEARCH domain_events USING (COVERING )?INDEX domain_events_age .*sequence>/);
    for (const index of ['event_deliveries_listener_due', 'event_deliveries_due']) {
      expect(plan).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    }
    await expect(budget(1, store => store.due(listener, now).map(row => store.read(row.eventId))))
      .rejects.toThrow(/ceiling/);
    db.exec('DROP INDEX event_deliveries_due');
    await expect(budget(1, store => store.nextDue())).rejects.toThrow(/SCAN|TEMP B-TREE/);
    db.exec('ROLLBACK');
  });
});
