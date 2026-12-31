import { BlobStore, openProjectDatabase, sweepOrphanBlobs } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, expect, onTestFinished, test } from 'vitest';
import { drainStandardsBackups } from './standards-backup';

test('project-backup-drain retries interrupted swaps and protects archived prose across sweeps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'standards-'));
  const conn = openProjectDatabase(':memory:');
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const blobs = new BlobStore(dir);
  const insert = conn.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)');
  const rules = 'é'.repeat(1024) + '\0end\r\n';
  const note = JSON.stringify({ note: ' draft '.repeat(800) });
  insert.run('archive:house_rules', 'Rules', rules);
  insert.run('archive:setup:rules', 'Setup', 'small');
  insert.run('setup:checks', 'Checks', note);
  const rows = conn.prepare("SELECT key, value, blob_hash FROM standing_consents WHERE key <> 'archive:architecture:settings' ORDER BY key");

  conn.db.exec(`CREATE TEMP TRIGGER interrupt AFTER UPDATE ON standing_consents
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  expect(() => drainStandardsBackups(conn, blobs)).toThrow('interrupted');
  expect(sweepOrphanBlobs(conn, blobs)).toBe(1);
  conn.db.exec('DROP TRIGGER interrupt');
  drainStandardsBackups(conn, blobs);
  const [hash] = blobs.list();
  assert.isDefined(hash);
  expect(rows.all()).toEqual([
    { key: 'archive:house_rules', value: '', blob_hash: hash },
    { key: 'archive:setup:rules', value: 'small', blob_hash: null },
    { key: 'setup:checks', value: note, blob_hash: null },
  ]);

  conn.prepare("UPDATE standing_consents SET value = ? WHERE key = 'archive:setup:rules'").run(note);
  const existing = blobs.put(note);
  drainStandardsBackups(conn, blobs);
  const restarted = new BlobStore(dir);
  drainStandardsBackups(conn, restarted);
  expect(rows.all()[1]).toMatchObject({ value: '', blob_hash: existing.hash });
  expect(sweepOrphanBlobs(conn, restarted)).toBe(0);
  expect(restarted.read(hash)).toBe(rules);
  expect(restarted.read(existing.hash)).toBe(note);
});

test('architecture backups roll back a failed batch, release every blob and resume across pages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-backup-'));
  const conn = openProjectDatabase(':memory:');
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const blobs = new BlobStore(dir);
  const insert = conn.prepare("INSERT INTO standing_consents(key,label,value,created_at) VALUES (?,'note',?,1)");
  const value = 'é\0'.repeat(800);
  for (let i = 0; i < 70; i++) insert.run('archive:architecture:' + i, value + (i % 2));
  insert.run('archive:architectureX', value);
  conn.db.exec(`CREATE TEMP TRIGGER interrupt AFTER UPDATE ON standing_consents WHEN OLD.key='archive:architecture:10'
    BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  expect(() => drainStandardsBackups(conn, blobs)).toThrow('interrupted');
  expect(sweepOrphanBlobs(conn, blobs)).toBe(2);
  conn.db.exec('DROP TRIGGER interrupt');
  drainStandardsBackups(conn, blobs);
  const rows = conn.prepare("SELECT key,blob_hash FROM standing_consents WHERE blob_hash IS NOT NULL").all();
  expect(rows).toHaveLength(70);
  for (const row of rows) expect(blobs.read(String(row.blob_hash))).toBe(value + (Number(String(row.key).split(':').pop()) % 2));
});
