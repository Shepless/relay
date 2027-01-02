import { BlobStore, openProjectDatabase, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { settingsHandlers } from '../views/settings-handlers';
import { AutoCleanupScheduler, previewCleanup, runAutoCleanup, runCleanup } from './cleanup';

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

test('runCleanup deletes only the chosen buckets, detaches what they held, takes an upload\'s .relay-media with it, and answers what is left', async () => {
  const p = seeded();
  mkdirSync(join(p.dir, 'uploads', 'old.txt.relay-media'));
  writeFileSync(join(p.dir, 'uploads', 'old.txt.relay-media', 'frame.jpg'), 'jpg');

  const swept = await runCleanup(p.conn, p.recordsDir, ['unlinkedUploads14d', 'archivedMilestoneFiles', 'unlinkedUploads14d'], now);
  expect([[...swept.deleted].sort(), swept.freedBytes, swept.retentionDays]).toEqual([['designs/old.html', 'uploads/old.txt'], 80, 30]);
  expect(swept.buckets).toEqual({
    unlinkedScreenshots: { count: 2, bytes: 30 }, unlinkedUploads14d: { count: 0, bytes: 0 },
    unlinkedReportsDesigns: { count: 1, bytes: 40 }, archivedMilestoneFiles: { count: 0, bytes: 0 },
  });
  expect(existsSync(join(p.dir, 'uploads', 'old.txt.relay-media'))).toBe(false);
  expect(p.conn.prepare("SELECT count(*) AS n FROM record_attachments WHERE path = 'designs/old.html'").get()).toEqual({ n: 0 });
  // everything else, protected or in another bucket, stays
  for (const path of ['docs/rules.md', 'docs/archived-notes.md', 'qa/loose.png', 'qa/stale.png', 'qa/used.png', 'uploads/fresh.txt', 'reports/loose.md', 'reports/shared.md']) {
    expect(p.exists(path), path).toBe(true);
  }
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

test('runCleanup deletes more files than one files.delete takes, in batches', async () => {
  const p = project();
  for (let n = 0; n < 205; n++) p.write(`qa/shot-${n}.png`, 1, 1);
  expect((await runCleanup(p.conn, p.recordsDir, ['unlinkedScreenshots'], now)).deleted).toHaveLength(205);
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

test('files.settings keeps the window as null or a whole number of days of at least 1', async () => {
  const settings = settingsHandlers(project().conn, undefined)['files.settings'];
  expect(await settings({ op: 'get' })).toEqual({ retentionDays: 30 });
  expect(await settings({ op: 'set', retentionDays: 90 })).toEqual({ retentionDays: 90 });
  await expect(Promise.resolve().then(() => settings({ op: 'set', retentionDays: 0 }))).rejects.toThrow('at least 1');
  expect(await settings({ op: 'get' })).toEqual({ retentionDays: 90 });
  expect(await settings({ op: 'set', retentionDays: null })).toEqual({ retentionDays: null });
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

test('a failed sweep is logged, leaves no cooldown, and is tried again at the next check', async () => {
  const p = project();
  p.write('qa/a.png', 1, 40);
  const failure = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let broken = true;
  const failingClock = (): number => {
    if (broken) throw new Error('clock failed');
    return clock;
  };
  const scheduler = new AutoCleanupScheduler({ conn: p.conn, blobs: p.blobs, recordsDir: p.recordsDir, onDeleted: () => undefined, now: failingClock });
  await scheduler.check();
  expect([failure.mock.calls.length, p.exists('qa/a.png')]).toEqual([2, true]); // the file sweep and the record pruning
  broken = false;
  await scheduler.check();
  expect([failure.mock.calls.length, p.exists('qa/a.png')]).toEqual([2, false]);
  failure.mockRestore();
});

test('the scheduler checks 5 seconds after it starts and every 6 hours after, and close stops every timer and waits for a sweep under way', async () => {
  vi.useFakeTimers();
  const p = project();
  const scheduler = new AutoCleanupScheduler({ conn: p.conn, blobs: p.blobs, recordsDir: p.recordsDir, now, onDeleted: () => undefined });
  scheduler.start();
  expect(vi.getTimerCount()).toBe(2);
  p.write('qa/a.png', 1, 40);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(p.exists('qa/a.png')).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await scheduler.check(); // the boot check's sweep, which the call joins
  expect(p.exists('qa/a.png')).toBe(false);

  // 6 hours later is inside the cooldown; 24 hours later the interval's check sweeps
  p.write('qa/b.png', 1, 40);
  clock += 6 * HOUR;
  await vi.advanceTimersByTimeAsync(6 * HOUR);
  await scheduler.check();
  expect(p.exists('qa/b.png')).toBe(true);
  clock += 18 * HOUR;
  await vi.advanceTimersByTimeAsync(18 * HOUR);
  await scheduler.check();
  expect(p.exists('qa/b.png')).toBe(false);

  p.write('qa/c.png', 1, 40);
  clock += 48 * HOUR;
  await scheduler.close();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(24 * HOUR);
  await scheduler.check();
  expect(p.exists('qa/c.png')).toBe(true);
});

test('each scheduler check prunes aged worker transcripts and delivered events in batches, with their blobs, even with the file window off', async () => {
  const p = project();
  await settingsHandlers(p.conn, undefined)['files.settings']({ op: 'set', retentionDays: null });
  // 120 worker sessions of a run that ended long ago: more than two batches.
  p.conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES ('r1', 'o', '{}', 'completed', 0, 0, 0);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at, ended_at)
      SELECT 'd' || i, 'r1', 's' || i, 'agent', 1, 'completed', 0, 0, 0 FROM n;
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) SELECT 'w' || substr(id, 2), 'Coder', 'codex', id, 'ended', 0, 0 FROM step_dispatches;
    INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) SELECT id, 'i', 1, 'message', '{}', 0, 0 FROM sessions WHERE dispatch_id IS NOT NULL`);
  const { hash } = p.blobs.put('only an old event uses this');
  p.conn.prepare(`INSERT INTO domain_events (event_id, kind, subject, occurrence, occurred_at, schema_version, payload_json, blob_hash)
    VALUES ('e1', 'k', 's', 'o', 0, 1, '{}', ?)`).run(hash);
  const count = (table: string): unknown => p.conn.prepare(`SELECT count(*) AS n FROM ${table}`).get();

  await new AutoCleanupScheduler({ conn: p.conn, blobs: p.blobs, recordsDir: p.recordsDir, now, onDeleted: () => undefined }).check();
  expect([count('items'), count('domain_events'), p.blobs.list()]).toEqual([{ n: 0 }, { n: 0 }, []]);
});
