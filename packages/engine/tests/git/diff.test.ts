import { DIFF_LIMITS, RPC_CATALOG, viewSub, viewPatch, type MilestoneId, type ViewPatch } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, readlink } from 'node:fs/promises';
import { platform } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { ViewHub } from '../../src/views/hub';
import { liveSource } from '../../src/views/source';
import { gitHandlers } from '../../src/views/git-handlers';
import { readReleaseDiff, readSliceDiff, readWorkingDiff, type DiffPlaces } from '../../src/git/diff';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';

vi.mock('node:child_process', { spy: true });
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), readlink: vi.fn(fs.readlink) };
});
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, platform: vi.fn(os.platform) };
});

const id = (name: string): string => `00000000-0000-4000-8000-${name.padStart(12, '0')}`;
const [M1, M2, S1, S2, S3, RUN] = [id('a1'), id('a2'), id('b1'), id('b2'), id('b3'), id('c1')] as [string, string, string, string, string, string];
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A repository with `shared.txt` (3 lines) on main, three slices (two in M1, one in M2) and the slice copies' bookkeeping. */
function project() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('${M1}', 'M1', 'Engine', 1, 1, 1), ('${M2}', 'M2', 'Web', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, state, created_at, updated_at) VALUES
      ('${S1}', '${M1}', 'One', 1, 'docs', 'docs', 'active', 1, 1), ('${S2}', '${M1}', 'Two', 2, 'docs', 'docs', 'completed', 1, 1), ('${S3}', '${M2}', 'Three', 1, 'docs', 'docs', 'completed', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${RUN}', '${S1}', 'One', '{}', 'running', 1, 1);`);
  const worktrees = testWorktrees(conn, root, repo);
  const places: DiffPlaces = { conn, repoDir: repo, worktrees, signal: new AbortController().signal };
  return { root, repo, conn, worktrees, places };
}

const landed = (conn: ReturnType<typeof project>['conn'], id: string, from: string, to: string, paths: string[]): void =>
  void conn.prepare('UPDATE slices SET landed_from = ?, landed_to = ?, landed_paths_json = ? WHERE id = ?').run(from, to, JSON.stringify(paths), id);

test('a slice in its copy shows committed, uncommitted and untracked work, files git cannot show as text only by name, and one file alone on request', async () => {
  const { repo, worktrees, places } = project();
  const copy = await worktrees.createBuild(RUN, 'relay/one');
  commit(copy.path, { 'a.txt': 'a1\na2\n' }, 'add a');
  writeFileSync(join(copy.path, 'shared.txt'), 'one\nTWO\nthree\n'); // unstaged edit
  writeFileSync(join(copy.path, 'new.txt'), 'x\ny\n');
  writeFileSync(join(copy.path, 'blob.bin'), Buffer.from([0, 1, 2]));
  symlinkSync(join(repo, 'shared.txt'), join(copy.path, 'link.txt')); // never followed
  writeFileSync(join(copy.path, 'big.log'), 'x'.repeat(DIFF_LIMITS.maxSingleFileBytes + 1));

  const diff = await readSliceDiff(places, S1);
  expect(diff).toMatchObject({ source: 'worktree', baseCommit: copy.baseCommit, worktree: { path: copy.path, branch: 'relay/one' }, slices: [], totalFiles: 5, totalAdditions: 6, totalDeletions: 1 });
  expect(diff.headCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(diff.files.map(({ path, status, binary, truncatedReason, additions }) => [path, status, binary, truncatedReason, additions])).toEqual([
    ['a.txt', 'added', false, null, 2], ['shared.txt', 'modified', false, null, 1],
    ['big.log', 'added', false, 'file_too_large', 1], ['blob.bin', 'added', true, null, 0], ['new.txt', 'added', false, null, 2],
  ]);
  expect(diff.files.find((file) => file.path === 'new.txt')?.hunks[0]?.lines.map((line) => line.text)).toEqual(['x', 'y']);

  const one = await readSliceDiff(places, S1, 'new.txt');
  expect([one.totalFiles, one.files.map((file) => file.path)]).toEqual([1, ['new.txt']]);
});

test('the working tree lists active copies and full-file reads preserve inline edits in the selected copy', async () => {
  const { places, worktrees, repo, conn } = project();
  const lines = Array.from({ length: 12 }, (_, i) => String(i + 1));
  commit(repo, { 'long.txt': lines.join('\n') });
  const copy = await worktrees.createBuild(RUN, 'relay/one');
  const diff = gitHandlers(places)['git.diff'];
  const tree = RPC_CATALOG['git.diff'].output.parse(await diff({ target: 'working', includeTree: true }));
  expect(tree.worktrees).toEqual([{ sliceId: S1, title: 'One', code: 'M1/01', branch: 'relay/one' }]);
  writeFileSync(join(copy.path, 'long.txt'), lines.join('\n').replace('6', 'six'));
  const input = RPC_CATALOG['git.diff'].input.parse({ target: 'slice', sliceId: S1, path: 'long.txt', fullFile: true });
  const result = await diff(input);
  expect(result.files[0]?.hunks[0]?.lines.map(({ kind, text }) => [kind, text])).toEqual(
    lines.flatMap(line => line === '6' ? [['del', line], ['add', 'six']] : [['context', line]]),
  );
  symlinkSync(repo, join(copy.path, 'outside'));
  await expect(diff({ ...input, path: 'outside/long.txt' })).rejects.toThrow('Invalid diff path');
  conn.prepare("UPDATE slices SET state = 'completed' WHERE id = ?").run(S1);
  expect((await readWorkingDiff(places, undefined, true)).worktrees).toEqual([]);
});

test('full-file reads isolate staged rename destinations and preserve edits or pure context', async () => {
  const { repo, places } = project();
  commit(repo, { 'original.txt': 'unchanged\n' });
  sh(repo, 'mv', 'original.txt', 'moved.txt');
  sh(repo, 'mv', 'shared.txt', 'edited.txt');
  writeFileSync(join(repo, 'edited.txt'), 'one\nTWO\nthree\n');
  sh(repo, 'add', 'edited.txt');

  const view = (path: string) => gitHandlers(places)['git.diff']({ target: 'working', fullFile: true, path });
  expect(await view('edited.txt')).toMatchObject({
    totalFiles: 1, totalAdditions: 1, totalDeletions: 1,
    files: [{ path: 'edited.txt', oldPath: 'shared.txt', status: 'renamed', hunks: [{ lines: [
      { kind: 'context', text: 'one' }, { kind: 'del', text: 'two' },
      { kind: 'add', text: 'TWO' }, { kind: 'context', text: 'three' },
    ] }] }],
  });
  expect(await view('moved.txt')).toMatchObject({
    totalFiles: 1, totalAdditions: 0, totalDeletions: 0,
    files: [{ path: 'moved.txt', oldPath: 'original.txt', status: 'renamed', additions: 0, deletions: 0,
      hunks: [{ lines: [{ kind: 'context', text: 'unchanged', oldLine: 1, newLine: 1 }] }] }],
  });
});

test('full-file context is restricted to tracked text and paged by bytes and lines', async () => {
  const { repo, places, conn } = project();
  const base = commit(repo, {
    'binary': 'a\0b', 'big': 'x'.repeat(DIFF_LIMITS.maxSingleFileBytes + 1),
    'many': 'x\n'.repeat(DIFF_LIMITS.maxSingleFileLines + 1), '.gitignore': 'private\n',
  });
  const head = commit(repo, { 'other': 'new' });
  landed(conn, S2, base, head, ['other']);
  writeFileSync(join(repo, 'private'), 'secret');
  const view = (path: string) => gitHandlers(places)['git.diff']({ target: 'working', fullFile: true, path });
  const context = { totalAdditions: 0, totalDeletions: 0, files: [{ hunks: [{ lines:
    ['one', 'two', 'three'].map((text, i) => ({ kind: 'context', text, oldLine: i + 1, newLine: i + 1 })),
  }] }] };
  expect(await view('shared.txt')).toMatchObject(context);
  expect(await view('private')).toMatchObject({ files: [] });
  expect(await view('binary')).toMatchObject({ files: [{ binary: true, hunks: [] }] });
  expect(await view('big')).toMatchObject({ files: [{ truncated: false, hunks: [{ lines: { length: 1 } }] }] });
  expect(await view('many')).toMatchObject({ files: [{ truncated: false, nextLine: DIFF_LIMITS.maxSingleFileLines + 1 }] });
  expect(await readSliceDiff(places, S2, 'shared.txt', true)).toMatchObject(context);
});

test('full-file selection preserves a landed empty file deletion', async () => {
  const { repo, places, conn } = project();
  const base = commit(repo, { placeholder: '' });
  unlinkSync(join(repo, 'placeholder'));
  landed(conn, S2, base, commit(repo, {}), ['placeholder']);
  expect(await readSliceDiff(places, S2, 'placeholder', true)).toMatchObject({
    files: [{ path: 'placeholder', status: 'deleted', hunks: [] }],
  });
});

test('full-file selection excludes an ignored replacement for a deleted empty file', async () => {
  const { repo, places } = project();
  commit(repo, { placeholder: '' });
  sh(repo, 'rm', '--cached', 'placeholder');
  writeFileSync(join(repo, '.gitignore'), 'placeholder\n');
  writeFileSync(join(repo, 'placeholder'), 'private contents');
  expect(await readWorkingDiff(places, 'placeholder', false, true)).toMatchObject({
    files: [{ path: 'placeholder', status: 'deleted', hunks: [] }],
  });
});

test('a path that is not a relative path inside the repository is refused before git runs', async () => {
  const { places } = project();
  for (const path of ['', '/etc/passwd', '../x', 'a/../../x', 'a/./b', 'a\\b', 'a\0b']) {
    await expect(readSliceDiff(places, S1, path), JSON.stringify(path)).rejects.toThrow('Invalid diff path: must be a relative path inside the repository');
  }
  await expect(readReleaseDiff(places, 'rel', '../x')).rejects.toThrow('Invalid diff path');
});

test('a file past the per-file bounds is listed without hunks, and asked for by path it is read in full under the larger single-file bounds', async () => {
  const { worktrees, places } = project();
  const copy = await worktrees.createBuild(RUN, 'relay/one');
  const lines = Array.from({ length: DIFF_LIMITS.maxFileLines + 10 }, (_, at) => `line ${at}`).join('\n');
  commit(copy.path, { 'long.txt': `${lines}\n` }, 'long');
  const all = await readSliceDiff(places, S1);
  const single = await readSliceDiff(places, S1, 'long.txt');
  expect(all.files[0]).toMatchObject({ path: 'long.txt', truncated: true, truncatedReason: 'file_too_large', additions: DIFF_LIMITS.maxFileLines + 10, hunks: [] });
  expect(single.files[0]).toMatchObject({ truncated: false, hunks: [{ lines: { length: DIFF_LIMITS.maxFileLines + 10 } }] });
});

test('a landed slice shows its recorded range, else its landing commit against its parent (a root commit against nothing), else nothing for a slice never built', async () => {
  const { repo, conn, places } = project();
  const first = commit(repo, { 'a.txt': 'a\n' }, 'a');
  const second = commit(repo, { 'b.txt': 'b\n' }, 'b');
  const root = sh(repo, 'rev-list', '--max-parents=0', 'HEAD');
  landed(conn, S1, first, second, ['b.txt']);
  conn.db.exec(`UPDATE runs SET state = 'completed' WHERE id = '${RUN}'`);
  expect(await readSliceDiff(places, S1)).toMatchObject({ source: 'merged', baseCommit: first, headCommit: second, totalFiles: 1, files: [{ path: 'b.txt' }] });

  landed(conn, S1, 'not-a-commit', second, []);
  expect(await readSliceDiff(places, S1)).toMatchObject({ baseCommit: first, headCommit: second, files: [{ path: 'b.txt' }] });
  landed(conn, S1, 'x', root, []);
  expect(await readSliceDiff(places, S1)).toMatchObject({ baseCommit: null, headCommit: root, files: [{ path: 'shared.txt', status: 'added' }] });

  conn.db.exec(`UPDATE slices SET state = 'queued', landed_from = NULL, landed_to = NULL WHERE id = '${S1}'`);
  expect(await readSliceDiff(places, S1)).toMatchObject({ source: 'none', files: [], totalFiles: 0 });
  conn.db.exec(`UPDATE slices SET state = 'completed' WHERE id = '${S1}'`);
  await expect(readSliceDiff(places, S1)).rejects.toThrow('Slice changes are no longer available');
  await expect(readSliceDiff(places, id('ff'))).rejects.toThrow('This slice no longer exists');
});

test('a release spans from the release before it to its own commit, tagging each file with the slices that landed it (coded by milestone when there are several)', async () => {
  const { repo, conn, places } = project();
  const base = commit(repo, { 'old.txt': 'old\n' }, 'shipped before');
  const one = commit(repo, { 'a.txt': 'a\n', 'old.txt': 'old\nnew\n' }, 'one');
  const two = commit(repo, { 'b.txt': 'b\n' }, 'two');
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, commit_id, created_at, updated_at, released_at) VALUES
      ('rel-0', NULL, 'k0', 'Before', 'git-tag', 'released', '${base}', 1, 1, 1), ('rel-1', NULL, 'k1', 'Train', 'git-tag', 'released', '${two}', 2, 2, 2),
      ('rel-2', '${M1}', 'k2', 'Open', 'git-tag', 'pending', NULL, 3, 3, NULL);
    UPDATE slices SET release_id = 'rel-1', state = 'released' WHERE id IN ('${S2}', '${S3}');`);
  landed(conn, S2, base, one, ['a.txt', 'old.txt']);
  landed(conn, S3, one, two, ['b.txt']);

  const diff = await readReleaseDiff(places, 'rel-1');
  expect(diff).toMatchObject({ source: 'release', baseCommit: base, headCommit: two, worktree: null, totalFiles: 3 });
  expect(diff.slices).toEqual([{ sliceId: S3, code: 'M2/01', title: 'Three' }, { sliceId: S2, code: 'M1/02', title: 'Two' }]);
  expect(diff.files.map((file) => [file.path, file.slices.map((tag) => tag.code)])).toEqual([['a.txt', ['M1/02']], ['b.txt', ['M2/01']], ['old.txt', ['M1/02']]]);
  expect((await readReleaseDiff(places, 'rel-1', 'b.txt')).files.map((file) => file.path)).toEqual(['b.txt']);

  // an open release of a milestone not yet stamped on its slices: the milestone's finished slices, from where they began to where they landed
  conn.db.exec(`UPDATE slices SET release_id = NULL, state = 'completed' WHERE id = '${S2}'`);
  expect(await readReleaseDiff(places, 'rel-2')).toMatchObject({ baseCommit: base, headCommit: one, slices: [{ sliceId: S2, code: '02' }] });
  await expect(readReleaseDiff(places, 'rel-9')).rejects.toThrow('Release not found');
});

test('a release full-file read returns unchanged context alongside inline edits and slice tags', async () => {
  const { repo, conn, places } = project();
  const lines = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const base = commit(repo, { 'long.txt': `${lines.join('\n')}\n` }, 'before');
  const head = commit(repo, { 'long.txt': `${lines.join('\n').replace('6', 'six')}\n` }, 'edit');
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, commit_id, created_at, updated_at, released_at)
    VALUES ('rel-1', NULL, 'k1', 'Train', 'git-tag', 'released', '${head}', 1, 1, 1);
    UPDATE slices SET release_id = 'rel-1', state = 'released' WHERE id = '${S2}';`);
  landed(conn, S2, base, head, ['long.txt']);

  const input = RPC_CATALOG['git.diff'].input.parse({ target: 'release', releaseId: 'rel-1', path: 'long.txt', fullFile: true });
  const result = await gitHandlers(places)['git.diff'](input);
  expect(result.files).toHaveLength(1);
  expect(result.files[0]?.slices).toEqual([{ sliceId: S2, code: '02', title: 'Two' }]);
  expect(result.files[0]?.hunks[0]?.lines.map(({ kind, text }) => [kind, text])).toEqual(
    lines.flatMap((line) => (line === '6' ? [['del', line], ['add', 'six']] : [['context', line]])),
  );
});

test('an open release ends at the latest slice landed by ancestry, even when that commit is dated before its parent', async () => {
  const { repo, conn, places } = project();
  const base = sh(repo, 'rev-parse', 'HEAD');
  const one = commit(repo, { 'a.txt': 'a\n' }, 'one');
  process.env.GIT_COMMITTER_DATE = '2000-01-01T00:00:00Z';
  const two = (() => { try { return commit(repo, { 'b.txt': 'b\n' }, 'two'); } finally { delete process.env.GIT_COMMITTER_DATE; } })();
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-1', NULL, 'k1', 'Open', 'git-tag', 'pending', 1, 1);
    UPDATE slices SET release_id = 'rel-1' WHERE id IN ('${S2}', '${S3}');`);
  landed(conn, S2, base, one, ['a.txt']);
  landed(conn, S3, one, two, ['b.txt']);
  expect(await readReleaseDiff(places, 'rel-1')).toMatchObject({ baseCommit: base, headCommit: two, files: [{ path: 'a.txt' }, { path: 'b.txt' }] });
});

test('a release with nothing landed has no diff, one at a root commit diffs against nothing, and one whose commits git has lost says so', async () => {
  const { repo, conn, places } = project();
  const root = sh(repo, 'rev-parse', 'HEAD');
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, commit_id, created_at, updated_at) VALUES
    ('rel-1', NULL, 'k1', 'Empty', 'git-tag', 'pending', NULL, 1, 1), ('rel-root', NULL, 'k2', 'Root', 'git-tag', 'pending', '${root}', 1, 1),
    ('rel-lost', NULL, 'k3', 'Lost', 'git-tag', 'pending', '${'c'.repeat(40)}', 1, 1)`);
  expect(await readReleaseDiff(places, 'rel-1')).toMatchObject({ source: 'none', files: [] });
  expect(await readReleaseDiff(places, 'rel-root')).toMatchObject({ source: 'release', baseCommit: null, headCommit: root, files: [{ path: 'shared.txt', status: 'added' }] });
  await expect(readReleaseDiff(places, 'rel-lost')).rejects.toThrow('Release changes are no longer available');
  landed(conn, S2, 'a'.repeat(40), 'b'.repeat(40), []);
  conn.db.exec(`UPDATE slices SET release_id = 'rel-1' WHERE id = '${S2}'`);
  await expect(readReleaseDiff(places, 'rel-1')).rejects.toThrow('Release changes are no longer available');
});

test('the project diff combines index, disk and non-ignored new files, with optional tree and literal path selection', async () => {
  const { places, repo } = project();
  const sha = commit(repo, { gone: 'removed\n', '.gitignore': 'ignored\n' }, 'test subject');
  const clean = await readWorkingDiff(places);
  expect(clean).toMatchObject({ worktree: { path: repo, branch: 'main' }, baseCommit: sha, headCommit: sha, files: [] });
  expect(clean.paths).toBeUndefined();
  expect(clean.commits?.[0]).toEqual({ sha, subject: 'test subject', committedAt: Number(sh(repo, 'log', '-1', '--format=%ct')) * 1000 });

  unlinkSync(join(repo, 'gone'));
  writeFileSync(join(repo, 'shared.txt'), 'changed\n');
  writeFileSync(join(repo, 'staged'), 'added\n');
  sh(repo, 'add', 'staged');
  writeFileSync(join(repo, 'ignored'), 'skip');
  writeFileSync(join(repo, '*'), 'literal\n');
  const dirty = RPC_CATALOG['git.diff'].output.parse(await readWorkingDiff(places, undefined, true));
  expect(dirty.paths?.slice().sort()).toEqual(['*', '.gitignore', 'gone', 'shared.txt', 'staged']);
  expect(dirty.files.map(({ path, status }) => [path, status])).toEqual([
    ['gone', 'deleted'], ['shared.txt', 'modified'], ['staged', 'added'], ['*', 'added'],
  ]);
  expect(await readWorkingDiff(places, '*')).toMatchObject({ totalFiles: 1, files: [{ path: '*', hunks: [{ lines: [{ text: 'literal' }] }] }] });
});

test('a removed directory selects no changes, but a deleted child keeps its own counts and patch', async () => {
  const { places, repo } = project();
  commit(repo, { 'dir/a': 'one\n', 'dir/b': 'two\nthree\n' });
  rmSync(join(repo, 'dir'), { recursive: true });
  expect(await readWorkingDiff(places, 'dir')).toMatchObject({ totalFiles: 0, totalDeletions: 0, files: [] });
  expect(await readWorkingDiff(places, 'dir/a')).toMatchObject({
    totalFiles: 1, totalDeletions: 1, files: [{ path: 'dir/a', status: 'deleted', hunks: [{ lines: [{ text: 'one' }] }] }],
  });
});

test.each([
  ['file', process.platform], ['parent', 'linux'], ['parent', 'darwin'],
] as const)('a symlink replacing an untracked %s between listing and open cannot disclose outside contents on %s', async (part, os) => {
  const { places, repo, root } = project();
  const dir = join(repo, 'dir');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a'), 'inside');
  writeFileSync(join(root, 'a'), 'outside');
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(platform).mockReturnValueOnce(os);
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const replaced = part === 'file' ? join(dir, 'a') : dir;
    renameSync(replaced, join(root, 'original'));
    symlinkSync(part === 'file' ? join(root, 'a') : root, replaced);
    // Use the native kernel where possible. Supply only the other OS's missing primitive.
    if (os === 'darwin' && process.platform !== os && (Number(args[1]) & 0x20000000)) {
      throw Object.assign(new Error('Symlink in path'), { code: 'ELOOP' });
    }
    if (os === 'linux' && process.platform !== os) {
      vi.mocked(readlink).mockResolvedValueOnce(await fs.realpath(args[0]));
    }
    return fs.open(...args);
  });
  expect(await readWorkingDiff(places, part === 'file' ? 'dir/a' : undefined)).toMatchObject({ totalFiles: 0, files: [] });
});

test('an unborn branch has no history and compares staged contents against the empty tree', async () => {
  const { places, repo } = project();
  sh(repo, 'switch', '--orphan', 'fresh');
  expect(await readWorkingDiff(places, undefined, true)).toMatchObject({ worktree: { branch: 'fresh' }, headCommit: null, commits: [], paths: [], files: [] });
  writeFileSync(join(repo, 'first'), 'content\n');
  sh(repo, 'add', 'first');
  expect((await readWorkingDiff(places)).files).toMatchObject([{ path: 'first', status: 'added', additions: 1 }]);
});

test('project paths cannot traverse or follow a link outside the repository', async () => {
  const { places, repo, root } = project();
  symlinkSync(root, join(repo, 'outside'));
  for (const path of ['../project.db', 'outside', 'outside/project.db']) {
    await expect(readWorkingDiff(places, path, false, true)).rejects.toThrow('Invalid diff path');
  }
});

test('every changed file and project path is listed past 200 and 2,000, with counts, and only the first 200 carry hunks', async () => {
  const { places, repo } = project();
  for (let i = 0; i < 15; i++) sh(repo, 'commit', '--allow-empty', '-qm', String(i));
  writeFileSync(join(repo, 'shared.txt'), 'changed\n');
  for (let i = 0; i < 2001; i++) writeFileSync(join(repo, `new-${i}`), 'added\n');
  const result = await readWorkingDiff(places, undefined, true);
  expect(result).toMatchObject({ totalFiles: 2002, totalAdditions: 2002, totalDeletions: 3 });
  expect(result.files).toHaveLength(2002);
  expect(result.paths).toHaveLength(2002);
  expect(result.commits?.map(({ subject }) => subject)).toEqual(Array.from({ length: 15 }, (_, i) => String(14 - i)));

  sh(repo, 'add', '-A');
  const staged = await readWorkingDiff(places);
  expect(staged.files).toHaveLength(2002);
  expect(staged.files.filter((file) => file.hunks.length > 0)).toHaveLength(DIFF_LIMITS.maxFiles);
  expect(staged.files.at(-1)).toMatchObject({ path: 'shared.txt', additions: 1, deletions: 3, truncated: true, truncatedReason: 'diff_budget_exceeded' });
  expect(await readWorkingDiff(places, 'shared.txt')).toMatchObject({ totalFiles: 1, files: [{ truncated: false, hunks: [{ lines: { length: 4 } }] }] });
});

test('a file past 512 KiB or 4,000 lines is read in pages, whether committed, untracked or unchanged', async () => {
  const { repo, places } = project();
  const total = DIFF_LIMITS.maxSingleFileLines + 5;
  const lines = (word: string) => Array.from({ length: total }, (_, at) => `${word} ${at + 1}`).join('\n');
  commit(repo, { 'kept.txt': `${lines('kept')}\n`, 'edited.txt': `${lines('old')}\n`, 'wide.txt': `${'x'.repeat(DIFF_LIMITS.maxSingleFileBytes)}\ny\n` });
  writeFileSync(join(repo, 'edited.txt'), `${lines('new')}\n`);
  writeFileSync(join(repo, 'fresh.txt'), `${lines('fresh')}\n`);
  const diff = gitHandlers(places)['git.diff'];
  const read = async (path: string, fullFile: boolean, startLine?: number) =>
    (await diff({ target: 'working', path, fullFile, ...(startLine === undefined ? {} : { startLine }) })).files[0]!;
  for (const [path, fullFile, rows] of [['edited.txt', false, total * 2], ['edited.txt', true, total * 2], ['fresh.txt', false, total], ['kept.txt', true, total]] as const) {
    const seen: string[] = [];
    let next: number | undefined = 1;
    while (next !== undefined) {
      const page: Awaited<ReturnType<typeof read>> = await read(path, fullFile, next);
      seen.push(...page.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text)));
      expect(page.truncated).toBe(false);
      next = page.nextLine;
    }
    expect([path, seen.length, new Set(seen).size]).toEqual([path, rows, rows]);
  }
  expect(await read('wide.txt', true)).toMatchObject({ nextLine: 2, hunks: [{ lines: { length: 1 } }] });
  expect(await read('wide.txt', true, 2)).toMatchObject({ hunks: [{ lines: [{ text: 'y', newLine: 2 }] }] });
});

test('Source shares reads per target, skips identical payloads and releases the last subscriber', async () => {
  const { conn, repo, worktrees } = project();
  const build = await worktrees.createBuild(RUN, 'relay/one');
  const drain = new AbortController();
  const reads: Promise<void>[] = [];
  const sent: ViewPatch[] = [];
  const source = liveSource(conn, worktrees, repo, drain.signal, call => {
    reads.push(call);
    return call;
  });
  const hub = new ViewHub(conn, { source }, patch => sent.push(viewPatch.parse(patch)));
  cleanups.unshift(() => hub.close());
  const target = (sliceId?: string) => viewSub.parse({ type: 'view.sub', subId: 'v', view: { name: 'source', projectId: 'p', sliceId } }).view;
  const edit = (path: string) => worktrees.events.emit({ type: 'working_tree.dirty', path });
  hub.subscribe('one', target());
  hub.subscribe('two', target());
  hub.subscribe('slice', target(S1));
  await Promise.all(reads);
  expect(reads).toHaveLength(2);
  expect(sent).toHaveLength(3);
  edit(repo);
  await Promise.all(reads);
  expect(sent).toHaveLength(3);
  hub.unsubscribe('one');
  for (const path of [repo, build.path]) {
    writeFileSync(join(path, 'live.txt'), 'edit');
    edit(path);
  }
  await Promise.all(reads);
  expect(sent.slice(3).map(patch => patch.subId).sort()).toEqual(['slice', 'two']);
  for (const patch of sent.slice(3)) expect(patch).toMatchObject({ rev: 2, view: { value: { totalFiles: 1 } } });
  hub.unsubscribe('two');
  edit(repo);
  drain.abort();
  edit(build.path);
  expect(reads).toHaveLength(5);
});

test('retrying a failed Source with another subscriber still attached refreshes both without a repo event', async () => {
  const { root, repo, conn, worktrees } = project();
  const base = sh(repo, 'rev-parse', 'HEAD');
  landed(conn, S2, base, commit(repo, { 'landed.txt': 'landed\n' }), ['landed.txt']);
  const parked = join(root, 'parked');
  renameSync(repo, parked);

  const reads: Promise<void>[] = [];
  const sent: ViewPatch[] = [];
  const source = liveSource(conn, worktrees, repo, new AbortController().signal, call => {
    reads.push(call);
    return call;
  });
  const hub = new ViewHub(conn, { source }, patch => sent.push(viewPatch.parse(patch)));
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.unshift(() => { hub.close(); log.mockRestore(); });
  const { view } = viewSub.parse({ type: 'view.sub', subId: 'one', view: { name: 'source', projectId: 'p', sliceId: S2 } });
  hub.subscribe('one', view);
  hub.subscribe('two', view);
  await Promise.all(reads);
  expect(reads).toHaveLength(1);
  expect(sent.map(patch => [patch.subId, patch.rev])).toEqual([['one', 1], ['two', 1]]);
  for (const patch of sent) expect(patch.view.value).toMatchObject({ source: 'none', readError: expect.any(String) });

  renameSync(parked, repo);
  const firstRetryCall = vi.mocked(spawn).mock.calls.length;
  hub.unsubscribe('one');
  hub.subscribe('retry', view);
  hub.unsubscribe('retry');
  hub.subscribe('retry', view);
  await Promise.all(reads);

  expect(reads).toHaveLength(2);
  const commitLookups = vi.mocked(spawn).mock.calls.slice(firstRetryCall).filter(([, args]) =>
    Array.isArray(args) && args.includes('--ignore-missing'));
  expect(commitLookups).toHaveLength(1);
  const recovered = sent.filter(patch => patch.rev === 2);
  expect(recovered.map(patch => patch.subId)).toEqual(['two', 'retry']);
  for (const patch of recovered) expect(patch.view.value).toMatchObject({ source: 'merged', files: [{ path: 'landed.txt' }] });
});

test('Source snapshots of a slice list the live builds, also when reading that slice fails', async () => {
  const { conn, repo, worktrees } = project();
  await worktrees.createBuild(RUN, 'relay/one');
  const reads: Promise<void>[] = [];
  const sent: ViewPatch[] = [];
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const hub = new ViewHub(conn, { source: liveSource(conn, worktrees, repo, new AbortController().signal, call => (reads.push(call), call)) }, patch => sent.push(viewPatch.parse(patch)));
  cleanups.unshift(() => { hub.close(); log.mockRestore(); });
  const { view: built } = viewSub.parse({ type: 'view.sub', subId: 'built', view: { name: 'source', projectId: 'p', sliceId: S1 } });
  const { view: unreadable } = viewSub.parse({ type: 'view.sub', subId: 'gone', view: { name: 'source', projectId: 'p', sliceId: S2 } });
  hub.subscribe('built', built);
  hub.subscribe('gone', unreadable);
  await Promise.all(reads);
  const builds = [{ sliceId: S1, title: 'One', code: 'M1/01', branch: 'relay/one' }];
  expect(sent.find(patch => patch.subId === 'built')?.view.value).toMatchObject({ source: 'worktree', worktrees: builds });
  expect(sent.find(patch => patch.subId === 'gone')?.view.value).toMatchObject({ source: 'none', worktrees: builds, readError: expect.stringContaining('no longer available') });
});

test('a milestone worktree is listed, read with its tree, cumulative changes and commits, served to the source view, and gone once removed', async () => {
  const { repo, conn, worktrees, places } = project();
  const copy = await worktrees.ensureMilestoneWorktree(M1, 'relay/milestone-M1', sh(repo, 'rev-parse', 'HEAD'));
  const head = commit(copy.path, { 'landed.txt': 'landed\n' }, 'land one');
  writeFileSync(join(copy.path, 'new.txt'), 'new\n');
  const listed = [{ milestoneId: M1, code: 'M1', title: 'Engine', branch: 'relay/milestone-M1' }];
  expect((await readWorkingDiff(places, undefined, true)).milestoneWorktrees).toEqual(listed);

  const diff = RPC_CATALOG['git.diff'].output.parse(await gitHandlers(places)['git.diff'](
    RPC_CATALOG['git.diff'].input.parse({ target: 'milestone', milestoneId: M1, includeTree: true })));
  expect(diff).toMatchObject({ source: 'worktree', baseCommit: copy.baseCommit, headCommit: head, milestoneWorktrees: listed, totalFiles: 2 });
  expect(diff.files.map((file) => file.path)).toEqual(['landed.txt', 'new.txt']);
  expect(diff.paths?.toSorted()).toEqual(['landed.txt', 'new.txt', 'shared.txt']);
  expect(diff.commits?.map((each) => each.subject)).toEqual(['land one', 'initial']);
  const full = await gitHandlers(places)['git.diff']({ target: 'milestone', milestoneId: M1 as MilestoneId, path: 'shared.txt', fullFile: true });
  expect(full.files[0]?.hunks[0]?.lines.map((line) => line.text)).toEqual(['one', 'two', 'three']);

  const reads: Promise<void>[] = [];
  const sent: ViewPatch[] = [];
  const hub = new ViewHub(conn, { source: liveSource(conn, worktrees, repo, new AbortController().signal, call => (reads.push(call), call)) }, patch => sent.push(viewPatch.parse(patch)));
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.unshift(() => { hub.close(); log.mockRestore(); });
  hub.subscribe('m', viewSub.parse({ type: 'view.sub', subId: 'm', view: { name: 'source', projectId: 'p', milestoneId: M1 } }).view);
  await Promise.all(reads);
  expect(sent.at(-1)?.view.value).toMatchObject({ source: 'worktree', headCommit: head, milestoneWorktrees: listed, worktrees: [] });
  await worktrees.removeMilestoneWorktree(M1);
  await Promise.all(reads);
  expect(sent.at(-1)?.view.value).toMatchObject({ source: 'none', milestoneWorktrees: [] });
});
