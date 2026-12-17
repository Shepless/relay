import { DIFF_LIMITS, RPC_CATALOG } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { readReleaseDiff, readSliceDiff, readWorkingDiff, type DiffPlaces } from './diff';
import { commit, sh, tempRepo, testWorktrees } from './fixture';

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
  expect(diff).toMatchObject({ source: 'worktree', baseCommit: copy.baseCommit, worktree: { path: copy.path, branch: 'relay/one' }, slices: [], totalFiles: 5, truncatedFiles: false, totalAdditions: 5, totalDeletions: 1 });
  expect(diff.headCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(diff.files.map(({ path, status, binary, truncatedReason, additions }) => [path, status, binary, truncatedReason, additions])).toEqual([
    ['a.txt', 'added', false, null, 2], ['shared.txt', 'modified', false, null, 1],
    ['big.log', 'added', false, 'file_too_large', 0], ['blob.bin', 'added', true, null, 0], ['new.txt', 'added', false, null, 2],
  ]);
  expect(diff.files.find((file) => file.path === 'new.txt')?.hunks[0]?.lines.map((line) => line.text)).toEqual(['x', 'y']);

  const one = await readSliceDiff(places, S1, 'new.txt');
  expect([one.totalFiles, one.files.map((file) => file.path)]).toEqual([1, ['new.txt']]);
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
  await expect(readSliceDiff(places, S1)).rejects.toThrow('no longer available in git');
  await expect(readSliceDiff(places, id('ff'))).rejects.toThrow('No slice');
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
  await expect(readReleaseDiff(places, 'rel-9')).rejects.toThrow('No release rel-9');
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
  await expect(readReleaseDiff(places, 'rel-lost')).rejects.toThrow('Release commits are no longer available in git.');
  landed(conn, S2, 'a'.repeat(40), 'b'.repeat(40), []);
  conn.db.exec(`UPDATE slices SET release_id = 'rel-1' WHERE id = '${S2}'`);
  await expect(readReleaseDiff(places, 'rel-1')).rejects.toThrow('Release commits are no longer available in git.');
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
  expect(dirty.truncatedPaths).toBe(false);
  expect(dirty.paths?.slice().sort()).toEqual(['*', '.gitignore', 'gone', 'shared.txt', 'staged']);
  expect(dirty.files.map(({ path, status }) => [path, status])).toEqual([
    ['gone', 'deleted'], ['shared.txt', 'modified'], ['staged', 'added'], ['*', 'added'],
  ]);
  expect(await readWorkingDiff(places, '*')).toMatchObject({ totalFiles: 1, files: [{ path: '*', hunks: [{ lines: [{ text: 'literal' }] }] }] });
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
    await expect(readWorkingDiff(places, path)).rejects.toThrow('Invalid diff path');
  }
});

test('project paths and recent history are capped independently of the file filter', async () => {
  const { places, repo } = project();
  for (let i = 0; i < 15; i++) sh(repo, 'commit', '--allow-empty', '-qm', String(i));
  for (let i = 0; i < 2000; i++) writeFileSync(join(repo, String(i)), '');
  const diff = await readWorkingDiff(places, 'shared.txt', true);
  expect(diff.paths).toHaveLength(2000);
  expect(diff.truncatedPaths).toBe(true);
  expect(diff.commits?.map(({ subject }) => subject)).toEqual(Array.from({ length: 15 }, (_, i) => String(14 - i)));
});
