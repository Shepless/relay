import { openProjectDatabase } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { keepRecord } from '../tools/records';
import { runCleanup } from './cleanup';
import { changingRecords, ensureRecordIndex, recentRecords } from './record-index';
import { deleteProjectFiles } from './store';

const now = (): number => 42;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-index-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), now);
  const recordsDir = join(dir, 'records');
  for (const folder of ['reports', 'designs']) mkdirSync(join(recordsDir, folder), { recursive: true });
  /** Writes `path` behind Relay's back, last changed at `seconds`. */
  const write = (path: string, seconds: number): void => {
    writeFileSync(join(recordsDir, path), path);
    utimesSync(join(recordsDir, path), seconds, seconds);
  };
  const recent = async (kind: 'report' | 'design' = 'report') => (await recentRecords(conn, recordsDir, kind, 3)).map((record) => record.path);
  const dirty = () => (conn.prepare('SELECT dirty FROM record_index_state').get() as { dirty: number }).dirty;
  const indexed = () => conn.prepare('SELECT path FROM saved_record ORDER BY path').all().map((row) => row.path);
  return { dir, conn, recordsDir, write, recent, dirty, indexed };
}

test('files already there are indexed once, and each kind answers its newest three with ties by path', async () => {
  const p = project();
  p.write('reports/old.md', 1000);
  p.write('reports/b.md', 3000);
  p.write('reports/a.md', 3000);
  p.write('reports/mid.md', 2000);
  p.write('reports/not-a-report.txt', 9000);
  p.write('designs/page.html', 1000);

  expect(await p.recent()).toEqual(['reports/a.md', 'reports/b.md', 'reports/mid.md']);
  expect(await p.recent('design')).toEqual(['designs/page.html']);
  expect(p.indexed()).toEqual(['designs/page.html', 'reports/a.md', 'reports/b.md', 'reports/mid.md', 'reports/old.md']);
  expect(p.dirty()).toBe(0);
});

test('saving, overwriting, deleting and cleaning up keep a clean index current without rescanning', async () => {
  const p = project();
  await ensureRecordIndex(p.conn, p.recordsDir);
  // never saved through Relay: it would show up if a change below caused a rescan
  p.write('reports/unseen.md', 9_000_000_000);
  await Promise.all(['One', 'Two', 'Two'].map((title, at) => keepRecord(p.conn, p.recordsDir, 'report', title, `${title} ${at}`)));
  await keepRecord(p.conn, p.recordsDir, 'design', 'Page', '<main/>');
  expect(p.indexed()).toEqual(['designs/page.html', 'reports/one.md', 'reports/two.md']);
  expect(readFileSync(join(p.recordsDir, 'reports', 'two.md'), 'utf8')).toBe('Two 2');

  await deleteProjectFiles(p.conn, p.recordsDir, ['reports/one.md'], now);
  expect([p.indexed(), p.dirty()]).toEqual([['designs/page.html', 'reports/two.md'], 0]);

  await runCleanup(p.conn, p.recordsDir, ['unlinkedReportsDesigns'], now);
  expect([p.indexed(), p.dirty()]).toEqual([[], 0]);
});

test('a change that did not finish leaves the index dirty, and the next read repairs it from disk', async () => {
  const p = project();
  await ensureRecordIndex(p.conn, p.recordsDir);
  const cut = changingRecords(p.conn, async () => {
    p.write('reports/half.md', 1000);
    throw new Error('interrupted');
  });
  const after = keepRecord(p.conn, p.recordsDir, 'report', 'After', 'x');
  await expect(cut).rejects.toThrow('interrupted');
  await after;
  expect([p.indexed(), p.dirty()]).toEqual([['reports/after.md'], 1]);

  expect(await p.recent()).toEqual(['reports/after.md', 'reports/half.md']);
  expect(p.dirty()).toBe(0);
});

test('links are never indexed, saved through or answered, and a file gone behind Relay is dropped', async () => {
  const p = project();
  const outside = join(p.dir, 'outside.md');
  writeFileSync(outside, 'secret');
  symlinkSync(outside, join(p.recordsDir, 'reports', 'link.md'));
  p.write('reports/real.md', 2000);
  p.write('reports/older.md', 1000);
  expect(await p.recent()).toEqual(['reports/real.md', 'reports/older.md']);
  await expect(keepRecord(p.conn, p.recordsDir, 'report', 'Link', 'x')).rejects.toThrow();
  expect(readFileSync(outside, 'utf8')).toBe('secret');

  rmSync(join(p.recordsDir, 'reports', 'real.md'));
  symlinkSync(outside, join(p.recordsDir, 'reports', 'real.md'));
  expect(await p.recent()).toEqual(['reports/older.md']);

  rmSync(join(p.recordsDir, 'reports'), { recursive: true });
  mkdirSync(join(p.dir, 'elsewhere'));
  writeFileSync(join(p.dir, 'elsewhere', 'older.md'), 'x');
  symlinkSync(join(p.dir, 'elsewhere'), join(p.recordsDir, 'reports'));
  expect(await p.recent()).toEqual([]);
  await expect(keepRecord(p.conn, p.recordsDir, 'report', 'Out', 'x')).rejects.toThrow('not a folder');
});
