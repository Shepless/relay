import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { lifecycleCheck, openDatabase, openProjectDatabase, RoadmapExporter, RoadmapStore } from './index';
import { seedRoadmap } from './roadmap/fixture';

test('a connection enforces foreign keys and the lifecycle check rejects states the contract does not name', () => {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE slices (id TEXT PRIMARY KEY, state TEXT NOT NULL ${lifecycleCheck('state')}) STRICT;
    CREATE TABLE steps (id INTEGER PRIMARY KEY, slice_id TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE) STRICT;`);
  db.prepare("INSERT INTO slices VALUES ('s1', 'active')").run();
  expect(() => db.prepare("INSERT INTO slices VALUES ('s2', 'awaiting_gate')").run()).toThrow(/CHECK/);
  expect(() => db.prepare("INSERT INTO slices VALUES ('s3', 'merged')").run()).toThrow(/CHECK/);
  expect(() => db.prepare("INSERT INTO steps (slice_id) VALUES ('missing')").run()).toThrow(/FOREIGN KEY/);
  db.close();
});

test('the roadmap exporter leaves a file it last wrote alone when it renders the same, and replaces it when it differs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-records-'));
  const conn = openProjectDatabase(':memory:');
  seedRoadmap(conn.db);
  const exporter = new RoadmapExporter(conn, dir, (error) => { throw error; });
  const file = join(dir, 'slices/s001.md');
  const exported = async (): Promise<number> => {
    exporter.noteChange({ table: 'slices', entityId: 's001' });
    await exporter.flush();
    return statSync(file).ino; // a rewrite renames a new file over it, so its inode changes
  };
  try {
    const first = await exported();
    expect(await exported()).toBe(first);
    new RoadmapStore(conn).updateSlice('s001', 1, { specMarkdown: 'Changed' });
    expect(await exported()).not.toBe(first);
    expect(readFileSync(file, 'utf8')).toContain('Changed');
  } finally {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
