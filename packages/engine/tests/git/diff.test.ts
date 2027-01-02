import { DIFF_LIMITS, viewSub, viewPatch, type ViewPatch } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { open, readlink } from 'node:fs/promises';
import { platform } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ViewHub } from '../../src/views/hub';
import { liveSource } from '../../src/views/source';
import { gitHandlers } from '../../src/views/git-handlers';
import { readReleaseDiff, readSliceDiff, readWorkingDiff, type DiffPlaces } from '../../src/git/diff';
import { BudgetSpender, type DiffBudget, listChanges, parseDiff } from '../../src/git/diff-parser';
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

test('a path that is not a relative path inside the repository is refused before git runs', async () => {
  const { places } = project();
  for (const path of ['', '/etc/passwd', '../x', 'a/../../x', 'a/./b', 'a\\b', 'a\0b']) {
    await expect(readSliceDiff(places, S1, path), JSON.stringify(path)).rejects.toThrow('Invalid diff path: must be a relative path inside the repository');
  }
  await expect(readReleaseDiff(places, 'rel', '../x')).rejects.toThrow('Invalid diff path');
  // nor may a path follow a link out of the repository
  const inside = project();
  symlinkSync(inside.root, join(inside.repo, 'outside'));
  for (const path of ['outside', 'outside/project.db']) {
    await expect(readWorkingDiff(inside.places, path, false, true)).rejects.toThrow('Invalid diff path');
  }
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

test.each([
  ['parent', 'linux'], ['parent', 'darwin'],
] as const)('a symlink replacing an untracked %s between listing and open cannot disclose outside contents on %s', async (part, os) => {
  const { places, repo, root } = project();
  const dir = join(repo, 'dir');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a'), 'inside');
  writeFileSync(join(root, 'a'), 'outside');
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(platform).mockReturnValueOnce(os);
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    renameSync(dir, join(root, 'original'));
    symlinkSync(root, dir);
    // Use the native kernel where possible. Supply only the other OS's missing primitive.
    if (os === 'darwin' && process.platform !== os && (Number(args[1]) & 0x20000000)) {
      throw Object.assign(new Error('Symlink in path'), { code: 'ELOOP' });
    }
    if (os === 'linux' && process.platform !== os) {
      vi.mocked(readlink).mockResolvedValueOnce(await fs.realpath(args[0]));
    }
    return fs.open(...args);
  });
  expect(await readWorkingDiff(places)).toMatchObject({ totalFiles: 0, files: [] });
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

describe('diff-parser', () => {
// Verbatim `git diff --no-ext-diff --no-color -M --unified=3` output (and its `-z` numstat / name-status) of one commit that
// modifies, deletes, adds (also empty and non-ASCII), renames, edits without a trailing newline, and changes a binary file.
const NUMSTAT = '2\t1\ta.txt\0' + '0\t0\tempty.txt\0' + '0\t1\tgone.txt\0' + '-\t-\timg.bin\0' + '0\t0\t\0old.txt\0new.txt\0' + '2\t1\tnoeol.txt\0' + '1\t0\tsp ace.txt\0' + '1\t0\tuni.txt\0';
const NAME_STATUS = 'M\0a.txt\0A\0empty.txt\0D\0gone.txt\0M\0img.bin\0R100\0old.txt\0new.txt\0M\0noeol.txt\0M\0sp ace.txt\0A\0uni.txt\0';
const PATCH = `diff --git a/a.txt b/a.txt
index 4cb29ea..6addb9b 100644
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,4 @@
 one
-two
+TWO
 three
+four
diff --git a/empty.txt b/empty.txt
new file mode 100644
index 0000000..e69de29
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 2fa992c..0000000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-keep
diff --git a/img.bin b/img.bin
index 88768ef..f68ed80 100644
Binary files a/img.bin and b/img.bin differ
diff --git a/old.txt b/new.txt
similarity index 100%
rename from old.txt
rename to new.txt
diff --git a/noeol.txt b/noeol.txt
index f8be7bb..e64015c 100644
--- a/noeol.txt
+++ b/noeol.txt
@@ -1,2 +1,3 @@
 line1
-line2
\\ No newline at end of file
+line2
+line3
\\ No newline at end of file
diff --git a/sp ace.txt b/sp ace.txt
index a470291..442f4e2 100644
--- a/sp ace.txt\t
+++ b/sp ace.txt\t
@@ -2,3 +2,4 @@ x
 y
 z
 w
+v
diff --git a/uni.txt b/uni.txt
new file mode 100644
index 0000000..5fb50d3
--- /dev/null
+++ b/uni.txt
@@ -0,0 +1 @@
+héllo
`;
const ROOMY: DiffBudget = { maxFileBytes: 10_000, maxFileLines: 100, maxTotalBytes: 100_000 };
const parsed = (budget: DiffBudget) => {
  const { changes, additions, deletions } = listChanges({ numstat: NUMSTAT, nameStatus: NAME_STATUS });
  return { files: parseDiff(changes, PATCH, new BudgetSpender(budget)), additions, deletions, total: changes.length };
};

test('every kind of change keeps its status, paths, counts and numbered lines, the totals counting every file', () => {
  const { files, additions, deletions, total } = parsed(ROOMY);
  expect({ additions, deletions, total }).toEqual({ additions: 6, deletions: 3, total: 8 });
  expect(files.map(({ path, oldPath, status, binary, additions: a, deletions: d }) => [path, oldPath, status, binary, a, d])).toEqual([
    ['a.txt', null, 'modified', false, 2, 1], ['empty.txt', null, 'added', false, 0, 0], ['gone.txt', null, 'deleted', false, 0, 1], ['img.bin', null, 'modified', true, 0, 0],
    ['new.txt', 'old.txt', 'renamed', false, 0, 0], ['noeol.txt', null, 'modified', false, 2, 1], ['sp ace.txt', null, 'modified', false, 1, 0], ['uni.txt', null, 'added', false, 1, 0],
  ]);
  const byPath = Object.fromEntries(files.map((file) => [file.path, file]));
  expect(byPath['a.txt']?.hunks).toEqual([{
    header: '@@ -1,3 +1,4 @@', oldStart: 1, oldLines: 3, newStart: 1, newLines: 4,
    lines: [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'one' }, { kind: 'del', oldLine: 2, newLine: null, text: 'two' }, { kind: 'add', oldLine: null, newLine: 2, text: 'TWO' },
      { kind: 'context', oldLine: 3, newLine: 3, text: 'three' }, { kind: 'add', oldLine: null, newLine: 4, text: 'four' },
    ],
  }]);
  // `\ No newline` markers are not lines; the next line's number is unaffected
  expect(byPath['noeol.txt']?.hunks[0]?.lines.map((line) => `${line.kind}:${line.oldLine}:${line.newLine}:${line.text}`)).toEqual(['context:1:1:line1', 'del:2:null:line2', 'add:null:2:line2', 'add:null:3:line3']);
  expect(byPath['sp ace.txt']?.hunks[0]).toMatchObject({ header: '@@ -2,3 +2,4 @@ x', oldStart: 2 });
  expect(byPath['uni.txt']?.hunks[0]?.lines).toEqual([{ kind: 'add', oldLine: null, newLine: 1, text: 'héllo' }]);
  expect([byPath['img.bin'], byPath['empty.txt'], byPath['new.txt']].map((file) => file?.hunks)).toEqual([[], [], []]);
});

// Verbatim: a file turned into a symlink (`T`: one name-status entry, two patch blocks) beside a modified file, then a path git
// C-quotes, all with `-c core.quotePath=false --src-prefix=a/ --dst-prefix=b/`.
const TYPECHANGE = {
  numstat: '1\t1\tlink\0' + '1\t0\tz.txt\0' + '1\t0\tta\tb"x.txt\0',
  nameStatus: 'T\0link\0' + 'M\0z.txt\0' + 'A\0ta\tb"x.txt\0',
};
const TYPECHANGE_PATCH = `diff --git a/link b/link
deleted file mode 100644
index 587be6b..0000000
--- a/link
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/link b/link
new file mode 120000
index 0000000..7c89efe
--- /dev/null
+++ b/link
@@ -0,0 +1 @@
+z.txt
\\ No newline at end of file
diff --git a/z.txt b/z.txt
index 975fbec..bee5e06 100644
--- a/z.txt
+++ b/z.txt
@@ -1 +1,2 @@
 y
+w
diff --git "a/ta\\tb\\"x.txt" "b/ta\\tb\\"x.txt"
new file mode 100644
index 0000000..bca70f3
--- /dev/null
+++ "b/ta\\tb\\"x.txt"
@@ -0,0 +1 @@
+q
`;

test('patch blocks are matched to files by path: a typechange gets both its blocks, a quoted path its own, and a file left out of the patch none of another', () => {
  const { changes } = listChanges(TYPECHANGE);
  const files = parseDiff(changes, TYPECHANGE_PATCH, new BudgetSpender(ROOMY));
  expect(files.map((file) => [file.path, file.status, file.hunks.map((hunk) => hunk.lines.map((line) => `${line.kind}:${line.text}`))])).toEqual([
    ['link', 'modified', [['del:x'], ['add:z.txt']]], ['z.txt', 'modified', [['context:y', 'add:w']]], ['ta\tb"x.txt', 'added', [['add:q']]],
  ]);
  // Patched without `link` (as when it was left out, or vanished between commands): the others keep their own hunks.
  const withoutLink = parseDiff(changes, TYPECHANGE_PATCH.slice(TYPECHANGE_PATCH.indexOf('diff --git a/z.txt')), new BudgetSpender(ROOMY));
  expect(withoutLink.map((file) => file.hunks.length)).toEqual([0, 1, 1]);
});
});
