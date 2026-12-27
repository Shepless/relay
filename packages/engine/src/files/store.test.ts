import { openProjectDatabase, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readLivingDoc, saveLivingDoc } from './docs';
import { runAutoCleanup, previewCleanup } from './cleanup';
import { checkedPaths, deleteProjectFiles, listProjectFiles } from './store';

const M1 = '00000000-0000-4000-8000-0000000000a1';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2, S3] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
const [TRIGGER, TRIGGER_RUN, HAND_RUN] = ['00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e2'];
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

test('listProjectFiles lists all five kinds newest first with a doc\'s own title, summary and always-include, skipping what is no file', async () => {
  const p = project();
  p.write({
    'docs/house-rules.md': '---\ntitle: House rules\nsummary: How we work\nalwaysInclude: true\n---\n\nBe plain.',
    'docs/loose-notes.md': '# Loose\n\nNo frontmatter here.',
    'reports/audit.md': '# Audit', 'designs/home-page.html': '<main/>', 'qa/home-mobile.png': 'png', 'uploads/photo.jpg': 'jpg',
    'uploads/notes.txt': 'text', 'uploads/.hidden': 'x',
  });
  mkdirSync(join(p.dir, 'uploads', 'photo.jpg.relay-media'));
  symlinkSync(join(p.dir, 'uploads', 'notes.txt'), join(p.recordsDir, 'docs', 'linked.md'));

  const { files, retentionDays } = await listProjectFiles(p.conn, p.recordsDir);
  expect(retentionDays).toBe(30);
  // each file is a second newer than the one written before it
  expect(files.map(({ path, kind, title, summary, alwaysInclude, bytes }) => ({ path, kind, title, summary, alwaysInclude, bytes }))).toEqual([
    { path: 'uploads/notes.txt', kind: 'upload', title: 'Notes', summary: null, alwaysInclude: false, bytes: 4 },
    { path: 'uploads/photo.jpg', kind: 'upload', title: 'Photo', summary: null, alwaysInclude: false, bytes: 3 },
    { path: 'qa/home-mobile.png', kind: 'screenshot', title: 'Home mobile', summary: null, alwaysInclude: false, bytes: 3 },
    { path: 'designs/home-page.html', kind: 'design', title: 'Home page', summary: null, alwaysInclude: false, bytes: 7 },
    { path: 'reports/audit.md', kind: 'report', title: 'Audit', summary: null, alwaysInclude: false, bytes: 7 },
    { path: 'docs/loose-notes.md', kind: 'doc', title: 'Loose', summary: 'No frontmatter here.', alwaysInclude: false, bytes: 29 },
    { path: 'docs/house-rules.md', kind: 'doc', title: 'House rules', summary: 'How we work', alwaysInclude: true, bytes: 78 },
  ]);
  expect((await listProjectFiles(p.conn, p.recordsDir, 'report')).files.map((file) => file.path)).toEqual(['reports/audit.md']);
  expect((await listProjectFiles(project().conn, 'missing-folder')).files).toEqual([]);
});

test('each file carries the milestones and slices it is attached to, and what made it: a trigger, a hand-started playbook, or Visual QA', async () => {
  const p = project();
  p.write({ 'reports/audit.md': '# Audit', 'reports/plan.md': '# Plan', 'qa/shot.png': 'png', 'qa/tinted.png': 'png', 'docs/rules.md': 'Rules' });
  // a slice sharing S2's position is numbered after it by id, as the plan view numbers it
  const S4 = '00000000-0000-4000-8000-000000000004';
  new RoadmapStore(p.conn, now).addSlice({ id: S4, milestoneId: M1, title: 'Tie', position: 2 });
  attach(p.conn, 'slice_id', S4, 'reports/audit.md');
  attach(p.conn, 'slice_id', S2, 'reports/audit.md');
  attach(p.conn, 'milestone_id', M1, 'reports/audit.md');
  attach(p.conn, 'milestone_id', M2, 'reports/audit.md');
  attach(p.conn, 'slice_id', S3, 'docs/rules.md');
  p.conn.db.exec(`
    INSERT INTO workflow_triggers (id, workflow_slug, objective, cron_expr, name, created_at, updated_at) VALUES ('${TRIGGER}', 'research', 'Why?', '0 6 * * 1', 'Weekly', 1, 1);
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_slug, workflow_kind, trigger_id, created_at, updated_at, ended_at)
      VALUES ('${TRIGGER_RUN}', 'Why?', '{"title":"Research"}', 'completed', 'research', 'thinking', '${TRIGGER}', 5, 5, 6),
             ('${HAND_RUN}', 'Plan', '{"title":"Architecture"}', 'completed', 'architecture', 'thinking', NULL, 3, 3, 4);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, summary, created_at, updated_at) VALUES
      ('d1', '${TRIGGER_RUN}', 'investigate', 'agent', 'done', 'Kept report "Audit": reports/audit.md\nKept screenshot "Tinted": qa/tinted.png\nDone.', 5, 5),
      ('d2', '${HAND_RUN}', 'design', 'agent', 'done', 'Kept report "Plan": reports/plan.md\nKept report "Old audit": reports/audit.md', 3, 3)`);

  const { files } = await listProjectFiles(p.conn, p.recordsDir);
  const byPath = Object.fromEntries(files.map((file) => [file.path, file]));
  expect(byPath['reports/audit.md']?.attachments.map(({ target, code, title, milestoneCode, milestoneStatus, milestoneArchived }) => ({ target, code, title, milestoneCode, milestoneStatus, milestoneArchived }))).toEqual([
    { target: 'milestone', code: 'M1', title: 'Documents', milestoneCode: 'M1', milestoneStatus: 'scoped', milestoneArchived: false },
    { target: 'slice', code: 'M1/02', title: 'Tools', milestoneCode: 'M1', milestoneStatus: 'scoped', milestoneArchived: false },
    { target: 'slice', code: 'M1/03', title: 'Tie', milestoneCode: 'M1', milestoneStatus: 'scoped', milestoneArchived: false },
    { target: 'milestone', code: 'M2', title: 'Old work', milestoneCode: 'M2', milestoneStatus: 'shipped', milestoneArchived: true },
  ]);
  expect(byPath['reports/audit.md']?.attachments[0]).toMatchObject({ id: M1, milestoneId: M1, milestonePosition: 1, note: 'Read first' });
  expect(byPath['docs/rules.md']?.attachments).toMatchObject([{ target: 'slice', code: 'M2/01', milestoneStatus: 'shipped' }]);
  // the newest run that kept a file made it
  expect(byPath['reports/audit.md']?.origin).toEqual({ kind: 'trigger', triggerId: TRIGGER, triggerName: 'Weekly', schedule: '0 6 * * 1', runId: TRIGGER_RUN });
  expect(byPath['reports/plan.md']?.origin).toEqual({ kind: 'playbook', runId: HAND_RUN, workflowTitle: 'Architecture' });
  expect(byPath['qa/tinted.png']?.origin).toMatchObject({ kind: 'trigger' });
  expect([byPath['qa/shot.png']?.origin, byPath['docs/rules.md']?.origin]).toEqual([{ kind: 'visual_qa' }, null]);
  p.conn.db.exec('UPDATE slices SET state = \'active\' WHERE id = \'' + S1 + '\'');
  expect((await listProjectFiles(p.conn, p.recordsDir)).files.find((file) => file.path === 'reports/audit.md')?.attachments[0]?.milestoneStatus).toBe('active');
});

test('a standalone quick task\'s files are listed with no milestone and survive every clean-up', async () => {
  const p = project();
  p.write({ 'qa/kept.png': 'png', 'uploads/kept.txt': 'text', 'qa/loose.png': 'png' });
  new RoadmapStore(p.conn, now).createQuickTask({ id: 'q', title: 'Fix the button', intent: 'Fix it' });
  attach(p.conn, 'slice_id', 'q', 'qa/kept.png');
  attach(p.conn, 'slice_id', 'q', 'uploads/kept.txt');

  const { files } = await listProjectFiles(p.conn, p.recordsDir);
  expect(files.find((file) => file.path === 'qa/kept.png')?.attachments).toEqual([{
    target: 'slice', id: 'q', code: null, title: 'Fix the button', note: 'Read first',
    milestoneId: null, milestoneCode: null, milestoneTitle: null, milestoneStatus: null, milestoneArchived: false, milestonePosition: null,
  }]);
  // every file here is years past the window
  const later = (): number => Date.now();
  expect((await previewCleanup(p.conn, p.recordsDir, later)).buckets).toMatchObject({ unlinkedScreenshots: { count: 1 }, unlinkedUploads14d: { count: 0 } });
  expect((await runAutoCleanup(p.conn, p.recordsDir, later))?.deleted).toEqual(['qa/loose.png']);
});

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

test('Living Docs are saved from a title without ever replacing another, changed by path, bounded, and read back whole', async () => {
  const p = project();
  const saved = await Promise.all([1, 2, 3].map(() => saveLivingDoc(p.recordsDir, { title: 'House rules', summary: 'How we work', alwaysInclude: true, body: '# Rules\n' })));
  expect(saved.map((doc) => doc.path).sort()).toEqual(['docs/house-rules-2.md', 'docs/house-rules-3.md', 'docs/house-rules.md']);
  expect(await readLivingDoc(p.recordsDir, 'docs/house-rules.md')).toMatchObject({ title: 'House rules', summary: 'How we work', alwaysInclude: true, body: '# Rules\n', bytes: saved[0]?.bytes });

  const changed = await saveLivingDoc(p.recordsDir, { path: 'docs/house-rules.md', title: 'Rules', summary: '', alwaysInclude: false, body: 'Changed' });
  expect(changed).toMatchObject({ path: 'docs/house-rules.md', title: 'Rules', alwaysInclude: false });
  expect(await readLivingDoc(p.recordsDir, 'docs/house-rules.md')).toMatchObject({ title: 'Rules', body: 'Changed' });
  // a path of a doc not there yet adds it there
  expect((await saveLivingDoc(p.recordsDir, { path: 'docs/new.md', title: 'New', summary: '', alwaysInclude: false, body: '' })).path).toBe('docs/new.md');

  const doc = { title: 'T', summary: '', alwaysInclude: false, body: '' };
  await expect(saveLivingDoc(p.recordsDir, { ...doc, title: ' \n ' })).rejects.toThrow('needs a title');
  await expect(saveLivingDoc(p.recordsDir, { ...doc, title: 'x'.repeat(201) })).rejects.toThrow('at most 200');
  await expect(saveLivingDoc(p.recordsDir, { ...doc, summary: 'x'.repeat(281) })).rejects.toThrow('at most 280');
  await expect(saveLivingDoc(p.recordsDir, { ...doc, body: 'x'.repeat(512 * 1024 + 1) })).rejects.toThrow('at most 512 KB');
  await expect(saveLivingDoc(p.recordsDir, { ...doc, path: 'reports/x.md' })).rejects.toThrow('not a Living Doc');
  await expect(readLivingDoc(p.recordsDir, 'reports/x.md')).rejects.toThrow('not a Living Doc');
  await expect(readLivingDoc(p.recordsDir, 'docs/missing.md')).rejects.toThrow('no saved record at docs/missing.md');
});

test('a records folder that cannot be opened is a plain "couldn\'t read this project\'s files" with the system text only in the details', async () => {
  const p = project();
  p.write({ 'reports/a.md': '# A' });
  writeFileSync(join(p.recordsDir, 'docs'), 'not a folder');
  const failure = await listProjectFiles(p.conn, p.recordsDir).catch((error: unknown) => error);
  expect(failure).toMatchObject({ name: 'ProblemError', payload: { reason: 'files_unreadable' } });
  expect((failure as Error).message).toBe('Relay couldn’t read this project’s files. The folder that holds them couldn’t be opened.');
});
