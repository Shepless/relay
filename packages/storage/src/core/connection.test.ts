import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { openConnection, openDatabase } from '../index';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tempDbPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-storage-'));
  dirs.push(dir);
  return join(dir, 'project.db');
};

test('only committed transactions announce their changes, in the order they were recorded', () => {
  const conn = openConnection(':memory:');
  conn.db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT');
  const seen: string[] = [];
  conn.onChange(({ table, entityId }) => seen.push(`${table}:${entityId}`));
  const insert = (id: string) => {
    conn.prepare('INSERT INTO slices (id) VALUES (?)').run(id);
    conn.changed('slices', id);
  };

  expect(() => conn.transaction(() => { insert('s1'); throw new Error('abort'); })).toThrow('abort');
  conn.transaction(() => {
    insert('s2');
    expect(seen).toEqual([]); // nothing is announced before COMMIT
    insert('s3');
  });

  expect(seen).toEqual(['slices:s2', 'slices:s3']);
  expect(conn.prepare('SELECT id FROM slices ORDER BY id').all()).toEqual([{ id: 's2' }, { id: 's3' }]);
});

test('a listener that throws is logged and neither fails the committed write nor starves later listeners', () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const conn = openConnection(':memory:');
  conn.db.exec('CREATE TABLE slices (id TEXT PRIMARY KEY) STRICT');
  const seen: (string | number)[] = [];
  conn.onChange(() => { throw new Error('observer broke'); });
  conn.onChange(({ entityId }) => seen.push(entityId));

  const written = conn.transaction(() => {
    conn.prepare("INSERT INTO slices (id) VALUES ('s1'), ('s2')").run();
    conn.changed('slices', 's1');
    conn.changed('slices', 's2');
    return 'done';
  });

  expect([written, seen]).toEqual(['done', ['s1', 's2']]);
  expect(logged).toHaveBeenCalledTimes(2);
  expect(conn.prepare('SELECT count(*) AS n FROM slices').get()).toEqual({ n: 2 });
  logged.mockRestore();
});

test('every opened handle carries the v3 pragmas and idle maintenance returns free pages', () => {
  const path = tempDbPath();
  const db = openDatabase(path);
  const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
  expect([pragma('journal_mode'), pragma('synchronous'), pragma('foreign_keys'), pragma('busy_timeout'), pragma('temp_store'), pragma('auto_vacuum'),
    pragma('cache_size'), pragma('mmap_size')]).toEqual(['wal', 1, 1, 5000, 2, 2, -16000, 67108864]);
  db.close();

  const conn = openConnection(path);
  conn.db.exec(`CREATE TABLE filler (id INTEGER PRIMARY KEY, tag INTEGER NOT NULL, body BLOB NOT NULL) STRICT;
    CREATE INDEX filler_tag ON filler (tag);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO filler (tag, body) SELECT i % 5, randomblob(4000) FROM n;
    DELETE FROM filler WHERE id > 1;`);
  conn.prepare('SELECT id FROM filler WHERE tag = ?').all(1); // gives PRAGMA optimize a reason to analyze the index
  const freePages = () => conn.prepare('PRAGMA freelist_count').get()?.freelist_count;
  const statTables = () => conn.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").all();
  expect(freePages()).toBeGreaterThan(0);
  expect(statTables()).toEqual([]);
  conn.maintain();
  expect(freePages()).toBe(0);
  expect(conn.prepare("SELECT tbl FROM sqlite_stat1 WHERE tbl = 'filler' LIMIT 1").all()).toHaveLength(1);
  conn.db.close();
});
