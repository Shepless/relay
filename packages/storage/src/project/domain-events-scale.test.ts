import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { BlobStore, DomainEventsStore, openProjectDatabase } from '../index';
import { withinBudget } from '../testing/budget';
import { count } from './fixture';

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
