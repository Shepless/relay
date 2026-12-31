import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('061 keeps one event per occurrence and independently scheduled receipts per destination', ({ onTestFinished }) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 60));
  onTestFinished(() => db.close());
  const conn = plainConnection(db);
  const through061 = PROJECT_MIGRATIONS.slice(0, 61);
  expect(migrate(conn, through061)).toBe(1);

  const event = db.prepare(`INSERT INTO domain_events
    (event_id, kind, schema_version, subject, occurrence, occurred_at, payload_json, blob_hash)
    VALUES (?, 'release.shipped', 1, 'release-1', ?, 10, ?, ?)`);
  const receipt = db.prepare(`INSERT INTO event_deliveries (event_id, listener, destination, config_revision, due_at)
    VALUES (?, 'trigger', ?, 1, 10)`);
  const payload = JSON.stringify({ x: 'é'.repeat(1020) }); // exactly 2048 UTF-8 bytes
  const hash = 'a'.repeat(64);
  expect(() => conn.transaction(() => {
    event.run('e', 'run-1', payload, hash);
    receipt.run('e', 'a');
    receipt.run('e', 'a');
  })).toThrow(/UNIQUE/);
  conn.transaction(() => {
    event.run('e', 'run-1', payload, hash);
    receipt.run('e', 'a');
    receipt.run('e', 'b');
  });
  expect(migrate(conn, through061)).toBe(0);
  expect(() => event.run('e', 'run-2', '{}', null)).toThrow(/UNIQUE/);
  expect(() => event.run('other', 'run-1', '{}', null)).toThrow(/UNIQUE/);
  for (const bad of ['[]', '{', payload + ' ']) expect(() => event.run('other', 'run-2', bad, null)).toThrow(/CHECK/);
  expect(() => event.run('other', 'run-2', '{}', 'z'.repeat(64))).toThrow(/CHECK/);
  expect(() => receipt.run('missing', 'a')).toThrow(/FOREIGN KEY/);

  const set = db.prepare("UPDATE event_deliveries SET state = ?, attempts = ?, due_at = ?, terminal_at = ? WHERE destination = 'a'");
  for (const invalid of [
    ['unknown', 1, null, 20], ['pending', 0, null, null], ['claimed', 0, 20, null],
    ['claimed', 1, 20, 20], ['delivered', 1, null, null], ['dead', 1, 20, 20],
  ] as const) expect(() => set.run(...invalid)).toThrow(/CHECK/);
  expect(() => db.prepare('UPDATE event_deliveries SET reason = ?').run('x'.repeat(513))).toThrow(/CHECK/);
  set.run('claimed', 1, 20, null);
  for (const state of ['delivered', 'skipped', 'dead']) set.run(state, 1, null, 20);
  expect(db.prepare('SELECT state FROM event_deliveries ORDER BY destination').all()).toEqual([{ state: 'dead' }, { state: 'pending' }]);

  const active = "state IN ('pending', 'claimed')";
  for (const [index, sql] of [
    ['event_deliveries_listener_due', `SELECT event_id, destination FROM event_deliveries WHERE listener = 'trigger' AND ${active} AND due_at <= 20 ORDER BY due_at, event_id, destination LIMIT 10`],
    ['event_deliveries_due', `SELECT min(due_at) FROM event_deliveries WHERE ${active}`],
    ['event_deliveries_terminal', 'SELECT event_id FROM event_deliveries WHERE terminal_at < 30 ORDER BY terminal_at, event_id LIMIT 100'],
    ['domain_events_age', 'SELECT event_id FROM domain_events WHERE occurred_at < 30 ORDER BY occurred_at, sequence LIMIT 100'],
    ['domain_events_blob_hash', 'SELECT 1 FROM domain_events WHERE blob_hash = ?'],
  ] as const) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n');
    expect(plan, sql).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    expect(plan, sql).not.toMatch(/SCAN|TEMP B-TREE|AUTOMATIC/);
  }
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.exec("DELETE FROM domain_events WHERE event_id = 'e'");
  expect(db.prepare('SELECT 1 FROM event_deliveries').get()).toBeUndefined();
});
