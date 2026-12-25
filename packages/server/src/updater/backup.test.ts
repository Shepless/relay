import { rename } from 'node:fs/promises';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { backupRelay, drillBackup, restoreDatabases } from './backup';
import { relayHome, scratch } from './fixture';

test('a backup holds global.db, project icons and each project database, blobs, records and uploads, and its drill restores and checks clean', async () => {
  const home = relayHome();
  mkdirSync(join(home, 'projects', 'p-a', 'uploads', '.relay-media'), { recursive: true });
  writeFileSync(join(home, 'projects', 'p-a', 'uploads', '.relay-media', 'thumb.webp'), 'sidecar');
  rmSync(join(home, 'projects', 'p-b', 'uploads'), { recursive: true, force: true });
  mkdirSync(join(home, 'project-icons'));
  writeFileSync(join(home, 'project-icons', 'p-a'), 'icon');
  writeFileSync(join(home, 'project-icons', 'p-a.1.tmp'), 'half');
  // a write still in the WAL must be in the backup too
  const live = new DatabaseSync(join(home, 'projects', 'p-a', 'project.db'));
  live.exec('INSERT INTO parent (id) VALUES (2)');
  const backupDir = scratch();

  const backup = await backupRelay(home, backupDir, 10, new Date('2026-12-07T10:00:00.000Z'));
  live.close();

  expect(backup).toEqual({ path: join(backupDir, '20261207-100000-000'), projects: 2 });
  expect(readdirSync(backupDir)).toEqual(['20261207-100000-000']);
  expect(readFileSync(join(backup.path, 'projects', 'p-b', 'blobs', 'ab', 'abcdef'), 'utf8')).toBe('blob of p-b');
  expect(readFileSync(join(backup.path, 'projects', 'p-a', 'records', 'roadmap.md'), 'utf8')).toBe('# p-a');
  expect(readFileSync(join(backup.path, 'projects', 'p-a', 'uploads', 'big.bin'), 'utf8')).toBe('not backed up');
  expect(readFileSync(join(backup.path, 'projects', 'p-a', 'uploads', '.relay-media', 'thumb.webp'), 'utf8')).toBe('sidecar');
  expect(existsSync(join(backup.path, 'projects', 'p-b', 'uploads'))).toBe(false);
  expect(readdirSync(join(backup.path, 'project-icons'))).toEqual(['p-a']);
  const copy = new DatabaseSync(join(backup.path, 'projects', 'p-a', 'project.db'), { readOnly: true });
  expect(copy.prepare('SELECT count(*) AS n FROM parent').get()).toEqual({ n: 2 });
  copy.close();

  expect(await drillBackup(backup.path, scratch())).toEqual({ backup: backup.path, databases: 3, faults: [] });

  // the next backup costs what was added: a blob already backed up is the same file, a new one is copied
  writeFileSync(join(home, 'projects', 'p-a', 'blobs', 'ab', 'abc999'), 'new blob');
  const next = await backupRelay(home, backupDir, 10, new Date('2026-12-08T10:00:00.000Z'));
  const blob = (dir: string, name: string) => statSync(join(dir, 'projects', 'p-a', 'blobs', 'ab', name));
  expect(blob(next.path, 'abcdef').ino).toBe(blob(backup.path, 'abcdef').ino);
  expect(readFileSync(join(next.path, 'projects', 'p-a', 'blobs', 'ab', 'abc999'), 'utf8')).toBe('new blob');
});

test("the drill reports a backed-up database whose foreign keys do not hold", async () => {
  const home = relayHome();
  const db = new DatabaseSync(join(home, 'projects', 'p-b', 'project.db'));
  db.exec('PRAGMA foreign_keys = OFF; INSERT INTO child (id, parent_id) VALUES (9, 404)');
  db.close();

  const backup = await backupRelay(home, scratch(), 10);

  expect((await drillBackup(backup.path, scratch())).faults).toEqual([{ db: join('projects', 'p-b', 'project.db'), problem: 'foreign_key_check: 1 rows' }]);
});

test('a home or backup without global.db is refused, leaving earlier backups alone', async () => {
  const home = relayHome();
  const backupDir = scratch();
  const backup = await backupRelay(home, backupDir, 1);
  rmSync(join(home, 'global.db'));

  await expect(backupRelay(home, backupDir, 1)).rejects.toThrow('No global.db');
  expect(readdirSync(backupDir)).toEqual([basename(backup.path)]);

  rmSync(join(backup.path, 'global.db'));
  await expect(drillBackup(backup.path, scratch())).rejects.toThrow('No global.db');
  // the backup still holds project databases, none of which may reach the live home
  const live = join(home, 'projects', 'p-a', 'project.db');
  writeFileSync(live, 'live');
  await expect(restoreDatabases(backup.path, home)).rejects.toThrow('No global.db');
  expect(readFileSync(live, 'utf8')).toBe('live');
});

test('a projects folder or project database that cannot be read fails the backup instead of leaving projects out', async () => {
  const home = relayHome();
  const backupDir = scratch();
  // a link to itself: stat fails with ELOOP whoever runs the test, where a chmod would not stop root
  rmSync(join(home, 'projects', 'p-b', 'project.db'));
  symlinkSync('project.db', join(home, 'projects', 'p-b', 'project.db'));
  await expect(backupRelay(home, backupDir, 10)).rejects.toThrow('ELOOP');

  rmSync(join(home, 'projects'), { recursive: true });
  writeFileSync(join(home, 'projects'), 'not a folder');
  await expect(backupRelay(home, backupDir, 10)).rejects.toThrow('ENOTDIR');
  expect(readdirSync(backupDir)).toEqual([]);

  rmSync(join(home, 'projects'));
  expect((await backupRelay(home, backupDir, 10)).projects).toBe(0);
});

test('a restore whose copy fails part-way leaves the live databases and their logs as they were', async () => {
  const home = relayHome();
  const backup = await backupRelay(home, scratch(), 10);
  // the last database cannot be copied: a folder stands where the file was
  const broken = join(backup.path, 'projects', 'p-b', 'project.db');
  rmSync(broken);
  mkdirSync(broken);
  const live = ['global.db', join('projects', 'p-a', 'project.db')].flatMap((db) => [join(home, db), join(home, `${db}-wal`)]);
  for (const path of live) writeFileSync(path, 'live');

  await expect(restoreDatabases(backup.path, home)).rejects.toThrow();

  expect(live.map((path) => readFileSync(path, 'utf8'))).toEqual(live.map(() => 'live'));
  expect(existsSync(join(home, '.restore-staging'))).toBe(false);
});

test('a restore whose swap fails part-way puts every replaced database and its logs back', async () => {
  const home = relayHome();
  const backup = await backupRelay(home, scratch(), 10);
  const live = ['global.db', join('projects', 'p-a', 'project.db'), join('projects', 'p-b', 'project.db')].flatMap((db) => [join(home, db), join(home, `${db}-wal`)]);
  for (const path of live) writeFileSync(path, `live ${path}`);
  // the last database's staged copy cannot be moved into place
  const failing: typeof rename = async (from, to) => {
    if (String(from).endsWith(join('.restore-staging', 'projects', 'p-b', 'project.db'))) throw new Error('disk failed');
    await rename(from, to);
  };

  await expect(restoreDatabases(backup.path, home, failing)).rejects.toThrow('disk failed');

  expect(live.map((path) => readFileSync(path, 'utf8'))).toEqual(live.map((path) => `live ${path}`));
  expect(readdirSync(home).filter((name) => name.startsWith('.restore-'))).toEqual([]);
});

test('a custom database file is the one backed up, drilled and restored, and an older global.db beside it is left alone', async () => {
  const home = relayHome();
  const custom = join(home, 'custom.db');
  copyFileSync(join(home, 'global.db'), custom);
  writeFileSync(join(home, 'global.db'), 'stale');
  const active = readFileSync(custom);

  const backup = await backupRelay(home, scratch(), 10, undefined, 'custom.db');

  expect(existsSync(join(backup.path, 'global.db'))).toBe(false);
  expect(await drillBackup(backup.path, scratch(), 'custom.db')).toEqual({ backup: backup.path, databases: 3, faults: [] });
  const snapshot = readFileSync(join(backup.path, 'custom.db'));
  writeFileSync(custom, active.subarray(0, 10));
  expect(await restoreDatabases(backup.path, home, undefined, 'custom.db')).toBe(3);
  expect(readFileSync(custom)).toEqual(snapshot);
  expect(readFileSync(join(home, 'global.db'), 'utf8')).toBe('stale');
  await expect(backupRelay(home, scratch(), 10, undefined, join('..', 'custom.db'))).rejects.toThrow('Not a database file name');
});
