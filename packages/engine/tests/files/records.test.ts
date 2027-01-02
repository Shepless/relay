import { OWNER_VOICE_RULE } from '@relay-v3/contract';
import { BlobStore, EngineeringStandardsStore, ExternalLinksStore, openProjectDatabase, OwnersStore, RoadmapStore, type SqlConnection, sweepOrphanBlobs } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { testProject } from '../_helpers/pipeline';
import { AutoCleanupScheduler, previewCleanup, runAutoCleanup, runCleanup } from '../../src/files/cleanup';
import { readCompactContext, readProjectContext } from '../../src/files/context';
import { formatLivingDoc, parseLivingDoc, saveLivingDoc } from '../../src/files/docs';
import { saveExternalSnapshot } from '../../src/files/external-record';
import { assemblePrompt } from '../../src/files/prompt';
import { changingRecords, ensureRecordIndex, recentRecords } from '../../src/files/record-index';
import { drainStandardsBackups } from '../../src/files/standards-backup';
import { checkedPaths, deleteProjectFiles, listProjectFiles } from '../../src/files/store';
import { keepRecord } from '../../src/tools/records';
import { settingsHandlers } from '../../src/views/settings-handlers';

describe('store', () => {
const M1 = '00000000-0000-4000-8000-0000000000a1';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2, S3] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
const now = (): number => 42;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A project folder (`project.db`, `records/`, `uploads/` beside it) with a roadmap of two milestones and three slices. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-files-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), now);
  const roadmap = new RoadmapStore(conn, now);
  roadmap.addMilestone({ id: M1, code: 'M1', title: 'Documents', position: 1 });
  roadmap.addMilestone({ id: M2, code: 'M2', title: 'Old work', position: 2 });
  roadmap.addSlice({ id: S1, milestoneId: M1, title: 'Store', position: 1 });
  roadmap.addSlice({ id: S2, milestoneId: M1, title: 'Tools', position: 2 });
  roadmap.addSlice({ id: S3, milestoneId: M2, title: 'Done', position: 1 });
  conn.db.exec(`UPDATE slices SET state = 'released' WHERE id = '${S3}'; UPDATE milestones SET archived_at = 9 WHERE id = '${M2}'`);
  const recordsDir = join(dir, 'records');
  /** Writes `files` (a path in `records/`, or in `uploads/` beside it), each a second newer than the one before it. */
  const write = (files: Readonly<Record<string, string>>): void => {
    Object.keys(files).forEach((path, at) => {
      const file = path.startsWith('uploads/') ? join(dir, path) : join(recordsDir, path);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, files[path] ?? '');
      utimesSync(file, 1000 + at, 1000 + at);
    });
  };
  return { dir, conn, recordsDir, write };
}

const attach = (conn: SqlConnection, owner: 'milestone_id' | 'slice_id', id: string, path: string): void =>
  void conn.prepare(`INSERT INTO record_attachments (${owner}, path, note, created_at) VALUES (?, ?, 'Read first', 1)`).run(id, path);

test('a listing is a handful of indexed statements: no table scan, whatever the history', async () => {
  const p = project();
  p.write({ 'reports/audit.md': '# Audit', 'qa/shot.png': 'png', 'docs/rules.md': 'Rules' });
  attach(p.conn, 'milestone_id', M1, 'reports/audit.md');
  const prepared: string[] = [];
  const counted = new Proxy(p.conn, {
    get: (target, key) => (key === 'prepare' ? (sql: string) => (prepared.push(sql), target.prepare(sql)) : (Reflect.get(target, key) as unknown)),
  });
  await listProjectFiles(counted, p.recordsDir);
  expect(prepared.length).toBeLessThanOrEqual(4);
  const plans = prepared.map((sql) => (p.conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes('?') ? ['[]'] : [])) as { detail: string }[]).map((row) => row.detail));
  // a scan is only ever an ordered walk of an index (the 200 newest runs) or of the json list of paths
  expect(plans.flat().filter((detail) => /\bSCAN\b/.test(detail) && !/USING (COVERING )?INDEX|json_each/.test(detail))).toEqual([]);
  expect(plans.flat().join('\n')).toMatch(/record_attachments_path/);
  expect(plans.flat().join('\n')).toMatch(/runs_playbook_recent/);
});

test('deleting files detaches them from every milestone and slice in one go, removes an upload\'s media with it, and tolerates a file already gone', async () => {
  const p = project();
  p.write({ 'qa/shot.png': 'png!', 'uploads/clip.mp4': 'video', 'reports/keep.md': 'keep' });
  mkdirSync(join(p.dir, 'uploads', 'clip.mp4.relay-media'));
  writeFileSync(join(p.dir, 'uploads', 'clip.mp4.relay-media', 'frame-01.jpg'), 'frame');
  attach(p.conn, 'milestone_id', M1, 'qa/shot.png');
  attach(p.conn, 'slice_id', S2, 'qa/shot.png');
  attach(p.conn, 'slice_id', S2, 'uploads/clip.mp4');
  attach(p.conn, 'slice_id', S1, 'reports/keep.md');
  attach(p.conn, 'slice_id', S1, 'docs/gone.md');
  const changed: string[] = [];
  p.conn.onChange(({ table }) => void changed.push(table));
  const revision = (table: string, id: string): number => (p.conn.prepare(`SELECT revision FROM ${table} WHERE id = ?`).get(id) as { revision: number }).revision;
  const before = [revision('milestones', M1), revision('slices', S2), revision('slices', S1)];

  const result = await deleteProjectFiles(p.conn, p.recordsDir, ['qa/shot.png', 'uploads/clip.mp4', 'docs/gone.md'], now);
  expect(result).toEqual({ deleted: ['qa/shot.png', 'uploads/clip.mp4'], detached: 4, freedBytes: 4 + 5 });
  expect([existsSync(join(p.recordsDir, 'qa', 'shot.png')), existsSync(join(p.dir, 'uploads', 'clip.mp4')), existsSync(join(p.dir, 'uploads', 'clip.mp4.relay-media')), existsSync(join(p.recordsDir, 'reports', 'keep.md'))])
    .toEqual([false, false, false, true]);
  expect(p.conn.prepare('SELECT path FROM record_attachments').all()).toEqual([{ path: 'reports/keep.md' }]);
  // each owner moved on as a detach by hand moves it, and the views that read them were told
  expect([revision('milestones', M1), revision('slices', S2), revision('slices', S1)]).toEqual(before.map((n) => n + 1));
  expect(new Set(changed)).toEqual(new Set(['record_attachments', 'milestones', 'slices']));

  // two deletions racing on one file: only the one whose unlink removed it reports it and counts its bytes
  p.write({ 'qa/race.png': 'race' });
  const raced = await Promise.all([1, 2].map(() => deleteProjectFiles(p.conn, p.recordsDir, ['qa/race.png'], now)));
  expect([raced.flatMap((r) => r.deleted), raced.reduce((sum, r) => sum + r.freedBytes, 0)]).toEqual([['qa/race.png'], 4]);
});

test('a deletion that is no project file, none, too many, twice named or a folder touches nothing', async () => {
  const p = project();
  p.write({ 'qa/shot.png': 'png' });
  mkdirSync(join(p.recordsDir, 'reports', 'folder.md'), { recursive: true });
  attach(p.conn, 'milestone_id', M1, 'qa/shot.png');
  const refused = (paths: string[]) => deleteProjectFiles(p.conn, p.recordsDir, paths, now);
  await expect(refused([])).rejects.toThrow('at least one');
  await expect(refused(Array.from({ length: 201 }, (_, i) => `qa/${i}.png`))).rejects.toThrow('at most 200');
  await expect(refused(['qa/shot.png', 'qa/shot.png'])).rejects.toThrow('once');
  await expect(refused(['qa/shot.png', '../project.db'])).rejects.toThrow('../project.db is not a project file');
  await expect(refused(['qa/shot.png', 'reports/folder.md'])).rejects.toThrow('reports/folder.md is a folder');
  expect(() => checkedPaths(['uploads/x.relay-media'])).toThrow('not a project file');
  expect([existsSync(join(p.recordsDir, 'qa', 'shot.png')), p.conn.prepare('SELECT count(*) AS n FROM record_attachments').get()]).toEqual([true, { n: 1 }]);
});

});

describe('record-index', () => {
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
});

describe('external-record', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const MILESTONE = '00000000-0000-4000-8000-0000000000a1';
const link = { provider: 'github', scopeId: 'o/r', kind: 'issue', remoteId: '7', externalKey: 'o/r#7', url: 'https://github.com/o/r/issues/7', titleCache: 'Bug', milestoneId: MILESTONE } as const;

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-external-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  new RoadmapStore(conn, () => 1).addMilestone({ id: MILESTONE, code: 'M1', title: 'Live', position: 1 });
  return { conn, recordsDir: join(dir, 'records'), links: new ExternalLinksStore(conn, () => 1) };
}

test('a snapshot is written sanitized under a collision-proof name, linked, and survives bulk clean-up', async () => {
  const p = project();
  const path = await saveExternalSnapshot(p.conn, p.recordsDir, p.links, link, '# Bug\r\nbody\u0000\u001b[31m red');
  expect(path).toMatch(/^reports\/external_[0-9a-f-]{36}\.md$/);
  expect(readFileSync(join(p.recordsDir, path), 'utf8')).toBe('# Bug\nbody[31m red');
  expect(p.links.byRecordPath(path)).toMatchObject({ remoteId: '7', milestoneId: MILESTONE });
  const second = await saveExternalSnapshot(p.conn, p.recordsDir, p.links, link, 'again');
  const long = await saveExternalSnapshot(p.conn, p.recordsDir, p.links, link, 'x'.repeat(250_000));
  expect(readFileSync(join(p.recordsDir, long), 'utf8')).toHaveLength(250_000);
  expect(second).not.toBe(path);

  // an unlinked report beside them is cleaned; the linked snapshots are neither counted nor deleted
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(p.recordsDir, 'reports', 'loose.md'), 'x');
  expect((await previewCleanup(p.conn, p.recordsDir, () => 1)).buckets.unlinkedReportsDesigns.count).toBe(1);
  await runCleanup(p.conn, p.recordsDir, ['unlinkedReportsDesigns'], () => 1);
  expect(readdirSync(join(p.recordsDir, 'reports')).sort()).toEqual([path, second, long].map((each) => each.slice('reports/'.length)).sort());
  p.links.remove(p.links.byRecordPath(path)!.id);
  await runCleanup(p.conn, p.recordsDir, ['unlinkedReportsDesigns'], () => 1);
  expect(existsSync(join(p.recordsDir, path))).toBe(false);
});

});

describe('standards-backup', () => {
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
});

describe('cleanup', () => {
const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = 100 * DAY;
const [ACTIVE, ARCHIVED] = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2'];
const [LIVE_SLICE, OLD_SLICE] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];

/** The project's clock: tests move it, and every `now` of the code under test reads it. */
let clock = START;
const now = (): number => clock;

const dirs: string[] = [];
beforeEach(() => void (clock = START));
afterEach(() => {
  vi.useRealTimers();
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A project folder (`project.db`, `records/`, `uploads/` beside it) with an active milestone with a slice and an archived one with a slice. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-cleanup-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), now);
  const roadmap = new RoadmapStore(conn, now);
  roadmap.addMilestone({ id: ACTIVE, code: 'M1', title: 'Live', position: 1 });
  roadmap.addMilestone({ id: ARCHIVED, code: 'M2', title: 'Old', position: 2 });
  roadmap.addSlice({ id: LIVE_SLICE, milestoneId: ACTIVE, title: 'Live slice', position: 1 });
  roadmap.addSlice({ id: OLD_SLICE, milestoneId: ARCHIVED, title: 'Old slice', position: 1 });
  conn.db.exec(`UPDATE milestones SET archived_at = 9 WHERE id = '${ARCHIVED}'`);
  const recordsDir = join(dir, 'records');
  /** Writes `path` (in `records/`, or in `uploads/` beside it) with `bytes` bytes, last changed `ageDays` before the clock started. */
  const write = (path: string, bytes: number, ageDays: number): void => {
    const file = path.startsWith('uploads/') ? join(dir, path) : join(recordsDir, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'x'.repeat(bytes));
    utimesSync(file, (START - ageDays * DAY) / 1000, (START - ageDays * DAY) / 1000);
  };
  const exists = (path: string): boolean => existsSync(path.startsWith('uploads/') ? join(dir, path) : join(recordsDir, path));
  return { dir, conn, blobs: new BlobStore(join(dir, 'blobs')), recordsDir, write, exists };
}

const attach = (conn: SqlConnection, owner: 'milestone_id' | 'slice_id', id: string, path: string): void =>
  void conn.prepare(`INSERT INTO record_attachments (${owner}, path, note, created_at) VALUES (?, ?, '', 1)`).run(id, path);

/** One file for each way a file can be placed, 1 byte each unless said. */
function seeded() {
  const p = project();
  p.write('docs/rules.md', 1, 400); // a Living Doc, however old
  p.write('docs/archived-notes.md', 1, 400);
  attach(p.conn, 'slice_id', OLD_SLICE, 'docs/archived-notes.md');
  p.write('qa/loose.png', 10, 1); // unlinked, however new
  p.write('qa/stale.png', 20, 60);
  p.write('qa/used.png', 1, 60);
  attach(p.conn, 'slice_id', LIVE_SLICE, 'qa/used.png');
  p.write('uploads/fresh.txt', 1, 13);
  p.write('uploads/old.txt', 30, 15);
  p.write('reports/loose.md', 40, 90);
  p.write('designs/old.html', 50, 90);
  attach(p.conn, 'milestone_id', ARCHIVED, 'designs/old.html');
  p.write('reports/shared.md', 1, 90); // attached to an archived milestone and a live one
  attach(p.conn, 'milestone_id', ARCHIVED, 'reports/shared.md');
  attach(p.conn, 'slice_id', LIVE_SLICE, 'reports/shared.md');
  return p;
}

test('previewCleanup puts each file in at most one bucket and never offers a Living Doc, a file a live milestone or slice uses, or an upload under 14 days old', async () => {
  const p = seeded();
  expect(await previewCleanup(p.conn, p.recordsDir, now)).toEqual({
    buckets: {
      unlinkedScreenshots: { count: 2, bytes: 30 }, unlinkedUploads14d: { count: 1, bytes: 30 },
      unlinkedReportsDesigns: { count: 1, bytes: 40 }, archivedMilestoneFiles: { count: 1, bytes: 50 },
    },
    retentionDays: 30,
  });
});

test('runCleanup judges the project as it is when it runs: a file attached since the preview is kept, and a sweep of no bucket or an unknown one is refused', async () => {
  const p = seeded();
  await previewCleanup(p.conn, p.recordsDir, now);
  attach(p.conn, 'slice_id', LIVE_SLICE, 'qa/stale.png');
  const swept = await runCleanup(p.conn, p.recordsDir, ['unlinkedScreenshots'], now);
  expect(swept.deleted).toEqual(['qa/loose.png']);
  expect(p.exists('qa/stale.png')).toBe(true);
  await expect(runCleanup(p.conn, p.recordsDir, [], now)).rejects.toThrow('Name at least one bucket');
  await expect(runCleanup(p.conn, p.recordsDir, ['docs'], now)).rejects.toThrow('docs is not a bucket');
});

test('runAutoCleanup deletes only unlinked screenshots and uploads older than the window, and does nothing at all while the window is off', async () => {
  const p = seeded();
  p.write('uploads/just-over.txt', 7, 31);
  const swept = await runAutoCleanup(p.conn, p.recordsDir, now);
  expect([[...swept?.deleted ?? []].sort(), swept?.freedBytes]).toEqual([['qa/stale.png', 'uploads/just-over.txt'], 27]);
  // reports, designs, docs, anything attached and anything inside the window stay, however old
  for (const path of ['qa/loose.png', 'qa/used.png', 'uploads/fresh.txt', 'uploads/old.txt', 'reports/loose.md', 'designs/old.html', 'reports/shared.md', 'docs/rules.md', 'docs/archived-notes.md']) {
    expect(p.exists(path), path).toBe(true);
  }
  expect(await settingsHandlers(p.conn, undefined)['files.settings']({ op: 'set', retentionDays: 14 })).toEqual({ retentionDays: 14 });
  expect((await runAutoCleanup(p.conn, p.recordsDir, now))?.deleted).toEqual(['uploads/old.txt']);

  await settingsHandlers(p.conn, undefined)['files.settings']({ op: 'set', retentionDays: null });
  expect(await runAutoCleanup(p.conn, p.recordsDir, () => START + 1000 * DAY)).toBeNull();
  expect(p.exists('qa/loose.png')).toBe(true);
});

test('the scheduler sweeps at most once in 24 hours across restarts, only after a sweep finishes, never while the window is off, and tells which files went', async () => {
  const p = project();
  const told: (readonly string[])[] = [];
  const scheduler = () => new AutoCleanupScheduler({ conn: p.conn, blobs: p.blobs, recordsDir: p.recordsDir, now, onDeleted: (paths) => told.push(paths) });
  const consent = () => p.conn.prepare("SELECT value FROM standing_consents WHERE key = 'files:lastAutoCleanupAt'").get();
  p.write('qa/a.png', 1, 40);

  await scheduler().check();
  expect([p.exists('qa/a.png'), consent(), told]).toEqual([false, { value: String(START) }, [['qa/a.png']]]);

  // a new engine (the project woke again) an hour later is inside the cooldown, a day later is not
  p.write('qa/b.png', 1, 40);
  clock = START + HOUR;
  await scheduler().check();
  expect(p.exists('qa/b.png')).toBe(true);
  clock = START + 25 * HOUR;
  await scheduler().check();
  expect([p.exists('qa/b.png'), consent(), told]).toEqual([false, { value: String(clock) }, [['qa/a.png'], ['qa/b.png']]]);

  // window off: nothing happens and nothing is recorded as done
  await settingsHandlers(p.conn, undefined)['files.settings']({ op: 'set', retentionDays: null });
  p.write('qa/c.png', 1, 40);
  clock = START + 60 * HOUR;
  await scheduler().check();
  expect([p.exists('qa/c.png'), consent()]).toEqual([true, { value: String(START + 25 * HOUR) }]);
});

});

describe('context', () => {

test('a project snapshot reads both scopes, the saved owner baseline and on-demand docs without writes', async ({ onTestFinished }) => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-context-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  await saveLivingDoc(dir, { title: 'Guide', summary: '', alwaysInclude: false, body: 'Use the shared reader.' });
  const project = new EngineeringStandardsStore(conn, 'project').save(0, [{ do: 'Reuse', dont: 'Copy' }]);
  const store = new OwnersStore(conn);
  const counts = (n: number) => new Map([['io', new Map([['read(', n]])]]);
  const approved = store.saveApproved(0, 'first', [{
    id: 'io', job: 'Read files', paths: ['src/io/'], protectedPatterns: ['read('], pureRoots: [],
  }], counts(2));
  const host = { rev: 5, rows: [{ do: 'Test', dont: 'Guess' }] };
  const readHost = async () => ({ ...host, onSnapshot: () => { throw new Error('Unexpected chat callback'); } });
  const changes = () => conn.prepare('SELECT total_changes() AS n').get()?.['n'];
  const before = changes();
  const bodies: string[] = [];
  const first = await readProjectContext(conn, readHost, dir, batch => {
    for (const doc of batch) bodies.push(doc.body);
  });
  expect(first).toMatchObject({ host, project, owners: approved, docs: { entries: [{ path: 'docs/guide.md' }] } });
  expect(bodies).toEqual(['Use the shared reader.']);
  expect(changes()).toBe(before);

  const advanced = store.advance(approved.rev, 'first', 'second', counts(3));
  const next = await readProjectContext(conn, readHost, dir);
  expect(next.owners).toEqual(advanced);
  expect(next.owners.rev).toBe(first.owners.rev);
  expect(first.owners.base).toBe('first');
  expect(next.owners.rows[0]?.counts).toEqual([{ pattern: 'read(', current: 3, ceiling: 2 }]);
});

});

describe('prompt', () => {
const doc = (name: string, alwaysInclude: boolean, body: string) =>
  parseLivingDoc(`docs/${name}.md`, formatLivingDoc({ title: name.toUpperCase(), summary: `${name} summary`, alwaysInclude, body }));
const promptContext = () => readCompactContext(testProject(), async () => ({ rev: 1, rows: [{ do: 'Reuse', dont: 'Duplicate' }] }));

test('the prompt includes compact context, then always-included docs alphabetically, then a one-line index of the rest, then the task, with a head that never changes between tasks', async () => {
  const context = await promptContext();
  const sources = { instructions: ' You are the Coder. ', context, recordsDir: '/r' };
  const docs = [doc('zeta', true, 'Zeta body.'), doc('alpha', true, 'Alpha body.'), doc('beta', false, 'Beta body.')];
  const first = assemblePrompt({ ...sources, docs, task: 'Build one' });
  const order = ['You are the Coder.', context.text, '## Doc: ALPHA (docs/alpha.md)\n\nAlpha body.',
    '## Doc: ZETA (docs/zeta.md)', '# Project docs (read from `/r/` when relevant)\n\n- docs/beta.md — beta summary', OWNER_VOICE_RULE, '# Task\n\nBuild one'].map((part) => first.text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  expect(first.text).not.toContain('Beta body.');
  expect(first.text.split(OWNER_VOICE_RULE)).toHaveLength(2);
  expect(first.text).toContain(`${OWNER_VOICE_RULE}\n\n# Task`);

  const second = assemblePrompt({ ...sources, docs: [...docs].reverse(), task: 'Build two' });
  const head = (text: string) => text.slice(0, text.indexOf('# Task'));
  expect(head(second.text)).toBe(head(first.text));
  expect(assemblePrompt({ ...sources, docs: [], task: 'T' }).text).toBe(`You are the Coder.\n\n${context.text}\n\n${OWNER_VOICE_RULE}\n\n# Task\n\nT`);
});

});
