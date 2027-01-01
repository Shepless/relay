// `git.diff`: project changes, a milestone's integration worktree, what a slice changed (its live copy with uncommitted and untracked files, or the commits it landed) or what a
// release ships, read from git and held to `DIFF_LIMITS`. Every command goes through the Git runner (so the safe git config, no
// external diff, and the worktree back-link proof) with a hard timeout, and the owner's `path` only ever follows `--`, as a
// literal pathspec, after it is proven a relative path inside the repository.
import { DIFF_LIMITS, problem, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { constants, existsSync } from 'node:fs';
import { lstat, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { devNull, platform } from 'node:os';
import { join } from 'node:path';
import { gitRecords, gitTest, runGit } from './git';
import { addedFile, BudgetSpender, listChanges, oversizedFile, parseDiff, wantsPatch, type DiffBudget, type DiffFile } from './diff-parser';
import type { Worktrees } from './worktrees';

type Diff = RpcOutput<'git.diff'>;
type SliceTag = Diff['slices'][number];
type Changes = Pick<Diff, 'files' | 'totalFiles' | 'truncatedFiles' | 'totalAdditions' | 'totalDeletions'>;

export interface DiffPlaces {
  readonly conn: SqlConnection;
  readonly repoDir: string;
  readonly worktrees: Pick<Worktrees, 'buildFor'>;
  /** Aborted when the engine drains, ending any git command still running. */
  readonly signal: AbortSignal;
}

interface Git {
  run(cwd: string, args: readonly string[]): Promise<string>;
  records(cwd: string, args: readonly string[], limit: number, countAll?: boolean): ReturnType<typeof gitRecords>;
  test(cwd: string, args: readonly string[]): Promise<boolean>;
}

const SHA = /^[0-9a-f]{7,64}$/i;
/** A file is told binary by a NUL in its first bytes, as git does. */
const BINARY_SAMPLE = 8192;
const INVALID_PATH = 'Invalid diff path: must be a relative path inside the repository';

const SLICE = 'SELECT state, landed_from AS landedFrom, landed_to AS landedTo FROM slices WHERE id = ?';
const latestRun = (slice: '?' | 's.id') => `SELECT id FROM runs WHERE slice_id = ${slice} ORDER BY created_at DESC, id DESC LIMIT 1`;
const RUN_BASE = "SELECT base_commit AS sha FROM worktrees WHERE run_id = ? AND kind = 'build' ORDER BY created_at DESC LIMIT 1";
const RUN_HEAD = 'SELECT head_commit AS sha FROM step_dispatches WHERE run_id = ? AND head_commit IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1';
const RELEASE = 'SELECT milestone_id AS milestoneId, commit_id AS commitId, released_at AS releasedAt FROM releases WHERE id = ?';
const RELEASE_SLICE_COLUMNS = `s.id, s.title, s.milestone_id AS milestoneId, s.position, s.landed_from AS landedFrom, s.landed_to AS landedTo,
  s.landed_paths_json AS paths, m.code AS milestoneCode FROM slices AS s LEFT JOIN milestones AS m ON m.id = s.milestone_id`;
const SLICES_OF_RELEASE = `SELECT ${RELEASE_SLICE_COLUMNS} WHERE s.release_id = ? ORDER BY s.position, s.id`;
// An open release of a milestone that is not stamped on its slices yet (made before releases were trains): its milestone's finished slices.
const SLICES_OF_MILESTONE = `SELECT ${RELEASE_SLICE_COLUMNS}
  WHERE s.milestone_id = ?1 AND (s.state = 'completed' OR (?2 = 1 AND s.state = 'released')) ORDER BY s.position, s.id`;
const PREVIOUS_RELEASE = `SELECT commit_id AS commitId FROM releases WHERE released_at IS NOT NULL AND id <> ? AND commit_id IS NOT NULL
  AND released_at <= coalesce(?, 9223372036854775807) ORDER BY released_at DESC, id DESC LIMIT 1`;

interface SliceRow { state: string; landedFrom: string | null; landedTo: string | null }
interface ReleaseRow { milestoneId: string | null; commitId: string | null; releasedAt: number | null }
interface ReleaseSlice {
  id: SliceTag['sliceId']; title: string; milestoneId: string; milestoneCode: string | null; position: number;
  landedFrom: string | null; landedTo: string | null; paths: string | null;
}

/** A path the owner named, proven relative and inside the repository, or undefined when none was named. */
function checkedPath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const bad = path === '' || path.startsWith('/') || path.includes('\0') || path.includes('\\') || path.split('/').some((part) => part === '..' || part === '.');
  if (bad) throw new Error(INVALID_PATH);
  return path;
}

/** Git as this read runs it: a literal-pathspec call that ends at the engine's drain or after the timeout, whichever is first. */
function gitOf({ signal }: DiffPlaces): Git {
  const limited = (args: readonly string[]): [string[], AbortSignal] => [['--no-optional-locks', '--literal-pathspecs', ...args], AbortSignal.any([signal, AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs)])];
  return {
    run: (cwd, args) => runGit(cwd, ...limited(args)),
    records: (cwd, args, limit, countAll) => gitRecords(cwd, ...limited(args), limit, countAll),
    test: (cwd, args) => gitTest(cwd, ...limited(args)),
  };
}

export const emptyDiff = (source: Diff['source'], baseCommit: string | null, headCommit: string | null, slices: readonly SliceTag[] = []): Diff =>
  ({ source, baseCommit, headCommit, worktree: null, totalFiles: 0, truncatedFiles: false, totalAdditions: 0, totalDeletions: 0, slices, files: [] });

/** The bounds of an answer: a file asked for by `path` may be bigger than one of many. */
const budgetFor = (path: string | undefined): DiffBudget => path === undefined
  ? { maxFileBytes: DIFF_LIMITS.maxFileBytes, maxFileLines: DIFF_LIMITS.maxFileLines, maxTotalBytes: DIFF_LIMITS.maxTotalBytes }
  : { maxFileBytes: DIFF_LIMITS.maxSingleFileBytes, maxFileLines: DIFF_LIMITS.maxSingleFileLines, maxTotalBytes: DIFF_LIMITS.maxTotalBytes };

// Apple's <sys/fcntl.h> O_NOFOLLOW_ANY rejects symlinks in every component. Node
// exposes only O_NOFOLLOW, so on Linux also check where the opened descriptor points.
const DARWIN_NOFOLLOW_ANY = 0x20000000;

async function openLocalFile(full: string, os: NodeJS.Platform): Promise<FileHandle | null> {
  if (os !== 'linux' && os !== 'darwin') throw new Error('Cannot safely open untracked files on this platform');
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (os === 'darwin' ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW);
  try {
    return await open(full, flags);
  } catch (error) {
    // A checkout can remove a component or replace it with a link or non-file.
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'ENXIO'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

async function readBounded(file: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(buffer, offset, size - offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

/** Read at most the opened file's size, even if a writer keeps appending to it. */
async function localFile(root: string, path: string, spender: BudgetSpender): Promise<DiffFile | null> {
  const full = join(root, path);
  const os = platform();
  const file = await openLocalFile(full, os);
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile()) return null;
    if (os === 'linux' && await readlink(`/proc/self/fd/${file.fd}`) !== full) return null;
    if (info.size > DIFF_LIMITS.maxSingleFileBytes) return oversizedFile(path);
    const bytes = await readBounded(file, info.size);
    return addedFile(path, bytes.subarray(0, BINARY_SAMPLE).includes(0) ? null : bytes.toString('utf8'), bytes.length, spender);
  } finally {
    await file.close();
  }
}

async function treeBlob(git: Git, cwd: string, revision: string, path: string) {
  const entry = await git.run(cwd, ['ls-tree', '-lz', revision, '--', path]);
  const blob = /^100[0-7]{3} blob ([a-f0-9]+) +(\d+)\t/.exec(entry);
  if (!blob || entry.slice(blob[0].length, -1) !== path) return null;
  return { sha: blob[1] as string, size: Number(blob[2]) };
}

async function exceedsBudget(git: Git, cwd: string, path: string, head: string | undefined, baseSize = 0) {
  if (baseSize > DIFF_LIMITS.maxSingleFileBytes) return true;
  const current = head ? await treeBlob(git, cwd, head, path) : await pathInfo(join(cwd, path));
  return (current?.size ?? 0) > DIFF_LIMITS.maxSingleFileBytes;
}

// Skip a full-context patch if either side alone already exceeds its budget.
// For unchanged files and pure renames, require a tracked regular blob before reading local text.
async function fullSelection(git: Git, cwd: string, revs: readonly [string, string?], path: string, tracked: ReturnType<typeof listChanges>, spender: BudgetSpender): Promise<Changes | null> {
  const [base, head] = revs;
  const change = tracked.changes[0];
  const { binary, oldPath, status } = change ?? {};
  if (binary) return null;
  const blob = await treeBlob(git, cwd, base, oldPath ?? path);
  if (change && change.additions + change.deletions > 0) {
    if (!await exceedsBudget(git, cwd, path, head, blob?.size)) return null;
    return { files: [{ ...oversizedFile(path), ...change }], totalFiles: 1, truncatedFiles: false, totalAdditions: change.additions, totalDeletions: change.deletions };
  }
  // An empty deletion has zero changed lines. Any local replacement must pass Git's ignore filters.
  if (!blob || status === 'deleted') return null;
  const file = head === undefined
    ? await localFile(await realpath(cwd), path, spender)
    : await committedFile(git, cwd, path, blob.sha, blob.size, spender);
  if (!file) return null;
  return { files: [contextFile(file, oldPath)], totalFiles: 1, truncatedFiles: false, totalAdditions: 0, totalDeletions: 0 };
}

function contextFile(file: DiffFile, oldPath: string | null = null): DiffFile {
  return {
    ...file, oldPath, status: oldPath === null ? 'modified' : 'renamed', additions: 0,
    hunks: file.hunks.map(({ newLines, lines }) => ({
      header: `@@ -1,${newLines} +1,${newLines} @@`, oldStart: 1, oldLines: newLines, newStart: 1, newLines,
      lines: lines.map(({ text, newLine }) => ({ kind: 'context', oldLine: newLine, newLine, text })),
    })),
  };
}

async function committedFile(git: Git, cwd: string, path: string, sha: string, size: number, spender: BudgetSpender) {
  if (size > DIFF_LIMITS.maxSingleFileBytes) return oversizedFile(path);
  const text = await git.run(cwd, ['cat-file', 'blob', sha]);
  return addedFile(path, text.slice(0, BINARY_SAMPLE).includes('\0') ? null : text, size, spender);
}

// Even a literal git pathspec can match descendants of a deleted directory.
function selectedChanges(numstat: string, nameStatus: string, exact: string | undefined) {
  const tracked = listChanges({ numstat, nameStatus });
  if (exact === undefined) return tracked;
  const match = tracked.changes.find((change) => change.path === exact);
  return { changes: match ? [match] : [], additions: match?.additions ?? 0, deletions: match?.deletions ?? 0 };
}

const DIFF_ARGS = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];

async function trackedChanges(git: Git, cwd: string, revs: readonly string[], path: string | undefined, exact: string | undefined, fullFile: boolean) {
  const stats = async (spec: string[]) => {
    const [numstat, nameStatus] = await Promise.all([
      git.run(cwd, [...DIFF_ARGS, '--numstat', '-z', ...spec]),
      git.run(cwd, [...DIFF_ARGS, '--name-status', '-z', ...spec]),
    ]);
    return selectedChanges(numstat, nameStatus, exact);
  };
  const tracked = await stats([...revs, '--', ...(path === undefined ? [] : [path])]);
  // Git applies pathspecs before -M. Only an apparent addition can be a hidden rename destination.
  if (!fullFile || !exact || tracked.changes[0]?.status !== 'added') return tracked;
  const renamed = await stats(['--diff-filter=R', ...revs, '--']);
  return renamed.changes.length ? renamed : tracked;
}

async function untrackedNames(git: Git, cwd: string, path: string | undefined, exact: string | undefined, limit: number) {
  const args = ['ls-files', '--others', '--exclude-standard', '-z', '--', ...(path === undefined ? [] : [path])];
  if (exact === undefined) return git.records(cwd, args, limit, true);
  // An exact file sorts before any descendants matched by its pathspec.
  const { records } = await git.records(cwd, args, 1);
  if (records[0] !== exact) return { records: [], count: 0 };
  return { records: records.slice(0, limit), count: 1 };
}

/**
 * The files of `git diff <revs>` in `cwd` (with the untracked files of a live copy), the first `maxFiles` of them in full and every
 * file counted. Only the shown text files whose counts fit the line bound are patched, so a huge or binary file never reaches
 * the output buffer; a rename names both its paths so `-M` still pairs them.
 */
async function readChanges(git: Git, cwd: string, revs: readonly [string] | readonly [string, string], path: string | undefined, source: 'working' | 'slice' | 'commits', fullFile = false): Promise<Changes> {
  const budget = budgetFor(path);
  const spender = new BudgetSpender(budget);
  const whole = fullFile ? path : undefined;
  const exact = source === 'working' ? path : whole;
  const tracked = await trackedChanges(git, cwd, revs, path, exact, fullFile);
  if (whole) {
    const result = await fullSelection(git, cwd, revs, whole, tracked, spender);
    if (result) return result;
  }
  const shown = tracked.changes.slice(0, DIFF_LIMITS.maxFiles);
  const patched = shown.filter((change) => wantsPatch(change, budget.maxFileLines)).flatMap((change) => change.oldPath === null ? [change.path] : [change.oldPath, change.path]);
  // Fixed prefixes and unquoted paths, whatever the user's git config, so the patch's headers name files as `-z` does.
  const patch = patched.length === 0 ? ''
    : await git.run(cwd, ['-c', 'core.quotePath=false', ...DIFF_ARGS, whole ? '-U99999' : '--unified=3', '--src-prefix=a/', '--dst-prefix=b/', ...revs, '--', ...patched]);
  const files = parseDiff(shown, patch, spender);
  let totalFiles = tracked.changes.length;
  let totalAdditions = tracked.additions;
  if (source !== 'commits') {
    const root = await realpath(cwd);
    const { records, count } = await untrackedNames(git, cwd, path, exact, DIFF_LIMITS.maxFiles - files.length);
    totalFiles += count;
    for (const name of records) {
      const file = await localFile(root, name, spender);
      if (file === null) {
        totalFiles -= 1; // not a file to show: a symlink, or gone
        continue;
      }
      files.push(file);
      totalAdditions += file.additions;
    }
  }
  return { files, totalFiles, truncatedFiles: totalFiles > files.length, totalAdditions, totalDeletions: tracked.deletions };
}

/** Which of `shas` are commits in the repository, and them in full: one command, whatever their number. */
async function knownCommits(git: Git, repoDir: string, shas: readonly (string | null | undefined)[]): Promise<{ has(sha: string | null | undefined): boolean; full(sha: string): string }> {
  const wanted = [...new Set(shas.filter((sha): sha is string => typeof sha === 'string' && SHA.test(sha)))];
  const found = wanted.length === 0 ? [] : (await git.run(repoDir, ['rev-list', '--no-walk', '--ignore-missing', ...wanted, '--'])).split('\n').filter(Boolean);
  const match = (sha: string): string | undefined => found.find((each) => each.startsWith(sha.toLowerCase()));
  return { has: (sha) => typeof sha === 'string' && SHA.test(sha) && match(sha) !== undefined, full: (sha) => match(sha) ?? sha };
}

/** The first parent of `commit`, or null for a root commit. */
async function parentOf(git: Git, repoDir: string, commit: string): Promise<string | null> {
  return (await git.run(repoDir, ['rev-list', '--parents', '-n', '1', commit])).trim().split(' ')[1] ?? null;
}

const emptyTree = async (git: Git, cwd: string): Promise<string> =>
  (await git.run(cwd, ['hash-object', '-t', 'tree', devNull])).trim();

/** A commit range of the repository: its changes, with the untracked files of none. */
async function commitDiff(git: Git, repoDir: string, source: Diff['source'], base: string | null, head: string, path: string | undefined, slices: readonly SliceTag[] = [], fullFile = false): Promise<Diff> {
  // A root commit is diffed against the empty tree, which git has no name for but can compute.
  const from = base ?? await emptyTree(git, repoDir);
  const changes = await readChanges(git, repoDir, [from, head], path, 'commits', fullFile);
  return { source, baseCommit: base, headCommit: head, worktree: null, slices, ...changes };
}

function pathInfo(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

// Deleted paths are valid. Stop at the first missing component, never descend through a link.
async function workingPath(root: string, rawPath?: string): Promise<string | undefined> {
  const path = checkedPath(rawPath);
  if (path === undefined) return undefined;
  if (/^[A-Za-z]:/.test(path) || path.length > 4096) throw new Error(INVALID_PATH);
  const full = join(root, path);
  let current = root;
  for (const part of path.split('/')) {
    if (!part) throw new Error(INVALID_PATH);
    current = join(current, part);
    const info = await pathInfo(current);
    if (!info) break;
    if (info.isSymbolicLink() || (current === full && info.isDirectory())) throw new Error(INVALID_PATH);
  }
  return path;
}

const ACTIVE_BUILDS = `SELECT s.id AS sliceId, s.title, m.code AS milestoneCode, s.position, w.branch, w.path
  FROM worktrees w JOIN runs r ON r.id = w.run_id JOIN slices s ON s.id = r.slice_id
  LEFT JOIN milestones m ON m.id = s.milestone_id
  WHERE w.kind = 'build' AND w.removed_at IS NULL AND s.state = 'active'
    AND r.id = (${latestRun('s.id')})
  ORDER BY m.position, s.position, s.id`;

/** The slices whose build copy is still on disk: the targets Source can read live. */
export function activeBuilds(conn: SqlConnection) {
  type Row = Pick<SliceTag, 'sliceId' | 'title'> & Pick<ReleaseSlice, 'milestoneCode' | 'position'> & { branch: string | null; path: string };
  const rows = conn.prepare(ACTIVE_BUILDS).all() as unknown as Row[];
  return rows.filter(({ path }) => existsSync(path)).map(({ sliceId, title, branch, milestoneCode, position }) => ({
    sliceId, title, branch, code: tagCode(position, milestoneCode),
  }));
}

// A milestone worktree keeps the id `milestone-<milestoneId>`: the id range reads only those rows, by primary key.
const MILESTONE_WORKTREES = `SELECT m.id AS milestoneId, m.code, m.title, w.branch, w.path, w.base_commit AS baseCommit
  FROM worktrees w JOIN milestones m ON m.id = substr(w.id, length('milestone-') + 1)
  WHERE w.id >= 'milestone-' AND w.id < 'milestone.' AND w.removed_at IS NULL AND w.state <> 'creating'
  ORDER BY m.position, m.id`;

type MilestoneWorktree = NonNullable<Diff['milestoneWorktrees']>[number];
type MilestoneCopy = Omit<MilestoneWorktree, 'code'> & { code: string | null; path: string; baseCommit: string };

/** The milestone integration worktrees still on disk, with where each is and what it was made from. */
function milestoneCopies(conn: SqlConnection): MilestoneCopy[] {
  return (conn.prepare(MILESTONE_WORKTREES).all() as unknown as MilestoneCopy[]).filter(({ path }) => existsSync(path));
}

export const milestoneCopyPath = (conn: SqlConnection, milestoneId: string): string | undefined =>
  milestoneCopies(conn).find((copy) => copy.milestoneId === milestoneId)?.path;

export function activeMilestoneWorktrees(conn: SqlConnection): MilestoneWorktree[] {
  return milestoneCopies(conn).map(({ milestoneId, code, title, branch }) => ({ milestoneId, code: code || milestoneId.slice(0, 8), title, branch }));
}

/** Every tracked and non-ignored untracked path of the checkout at `cwd`, bounded. */
async function treePaths(git: Git, cwd: string) {
  const { records, count } = await git.records(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z'], DIFF_LIMITS.maxPaths + 1);
  return { paths: records.slice(0, DIFF_LIMITS.maxPaths), truncatedPaths: count > DIFF_LIMITS.maxPaths };
}

async function workingTree(git: Git, cwd: string, conn: SqlConnection) {
  return { worktrees: activeBuilds(conn), milestoneWorktrees: activeMilestoneWorktrees(conn), ...await treePaths(git, cwd) };
}

async function recentCommits(git: Git, cwd: string, head: string | null) {
  if (!head) return [];
  const log = await git.run(cwd, ['log', '--no-show-signature', '-n', String(DIFF_LIMITS.maxCommits), '--format=%H %ct %s', head, '--']);
  return log.split('\n', DIFF_LIMITS.maxCommits).filter(Boolean).map((line) => {
    const [, sha, seconds, subject] = /^([0-9a-f]+) (\d+) (.*)$/s.exec(line) ?? [];
    if (!sha || !seconds || subject === undefined) throw new Error('Invalid git log entry');
    return { sha, committedAt: Number(seconds) * 1000, subject };
  });
}

export async function readWorkingDiff(places: DiffPlaces, rawPath?: string, includeTree = false, fullFile = false): Promise<Diff> {
  const { repoDir } = places;
  const path = await workingPath(repoDir, rawPath);
  const git = gitOf(places);
  const status = await git.run(repoDir, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-uno', '-z']);
  const [, head, branch] = /^# branch\.oid (\S+?)\0# branch\.head (\S+?)\0/.exec(status) ?? [];
  if (!head || !branch || (head !== '(initial)' && !SHA.test(head))) throw new Error('Invalid git branch status');
  const commit = head === '(initial)' ? null : head;
  const base = commit ?? await emptyTree(git, repoDir);
  const [changes, tree, commits] = await Promise.all([
    readChanges(git, repoDir, [base], path, 'working', fullFile),
    includeTree ? workingTree(git, repoDir, places.conn) : {},
    recentCommits(git, repoDir, commit),
  ]);
  return {
    source: 'worktree', baseCommit: commit, headCommit: commit, slices: [], ...changes, ...tree, commits,
    worktree: { path: repoDir, branch: branch === '(detached)' ? null : branch },
  };
}

/** A slice built in a copy still on disk: everything it changed since its base, committed or not, and the files git does not track yet. */
async function liveSliceDiff(git: Git, build: { path: string; branch: string | null; baseCommit: string }, path: string | undefined, fullFile: boolean): Promise<Diff> {
  const head = await git.run(build.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then((out) => out.trim(), () => null);
  const changes = await readChanges(git, build.path, [build.baseCommit], path, 'slice', fullFile);
  return { source: 'worktree', baseCommit: build.baseCommit, headCommit: head, worktree: { path: build.path, branch: build.branch }, slices: [], ...changes };
}

/** A milestone's integration worktree: everything it holds since its base, committed or not, and its recent commits. */
export async function readMilestoneDiff(places: DiffPlaces, milestoneId: string, rawPath?: string, includeTree = false, fullFile = false): Promise<Diff> {
  const copy = milestoneCopies(places.conn).find((each) => each.milestoneId === milestoneId);
  if (!copy) throw problem('milestone_copy_missing', undefined, `No integration worktree for milestone ${milestoneId}`);
  const git = gitOf(places);
  const path = await workingPath(copy.path, rawPath);
  const head = (await git.run(copy.path, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  // A worktree re-made after its folder was lost records the target's tip of that day, which the branch may not hold: diff from where they met.
  const base = (await git.run(copy.path, ['merge-base', copy.baseCommit, head])).trim();
  const [changes, tree, commits] = await Promise.all([
    readChanges(git, copy.path, [base], path, 'slice', fullFile),
    includeTree ? treePaths(git, copy.path) : {},
    recentCommits(git, copy.path, head),
  ]);
  return {
    source: 'worktree', baseCommit: base, headCommit: head, worktree: { path: copy.path, branch: copy.branch }, slices: [],
    ...changes, ...tree, commits, milestoneWorktrees: activeMilestoneWorktrees(places.conn),
  };
}

/** What a slice landed, as far as git still knows it: its recorded range, else its landing commit alone, else its last run's own commits. */
async function landedRange(git: Git, places: DiffPlaces, slice: SliceRow, runId: string | undefined): Promise<{ base: string | null; head: string } | null> {
  const { conn, repoDir } = places;
  const runBase = runId === undefined ? undefined : (conn.prepare(RUN_BASE).get(runId) as { sha: string } | undefined)?.sha;
  const runHead = runId === undefined ? undefined : (conn.prepare(RUN_HEAD).get(runId) as { sha: string } | undefined)?.sha;
  const known = await knownCommits(git, repoDir, [slice.landedFrom, slice.landedTo, runBase, runHead]);
  if (known.has(slice.landedTo)) {
    const head = known.full(slice.landedTo as string);
    return { base: known.has(slice.landedFrom) ? known.full(slice.landedFrom as string) : await parentOf(git, repoDir, head), head };
  }
  return known.has(runBase) && known.has(runHead) ? { base: known.full(runBase as string), head: known.full(runHead as string) } : null;
}

export function sliceBuild(places: DiffPlaces, sliceId: string) {
  const runId = (places.conn.prepare(latestRun('?')).get(sliceId) as { id: string } | undefined)?.id;
  const build = runId === undefined ? undefined : places.worktrees.buildFor(runId);
  return { runId, build };
}

export async function readSliceDiff(places: DiffPlaces, sliceId: string, rawPath?: string, fullFile = false): Promise<Diff> {
  const path = checkedPath(rawPath);
  const git = gitOf(places);
  const slice = places.conn.prepare(SLICE).get(sliceId) as SliceRow | undefined;
  if (!slice) throw problem('slice_gone', undefined, `No slice ${sliceId}`);
  const { runId, build } = sliceBuild(places, sliceId);
  if (build && existsSync(build.path)) return liveSliceDiff(git, build, fullFile ? await workingPath(build.path, path) : path, fullFile);
  const landed = await landedRange(git, places, slice, runId);
  if (landed) return commitDiff(git, places.repoDir, 'merged', landed.base, landed.head, path, [], fullFile);
  if (slice.state === 'planned' || slice.state === 'queued') return emptyDiff('none', null, null);
  throw problem('slice_history_unavailable', undefined, `Worktree and merge commits for slice ${sliceId} are no longer available in git`);
}

/** A pairing workspace's live changes: everything since its base, committed or not, and the files git does not track yet. */
export async function readPairDiff(places: DiffPlaces, build: { path: string; branch: string | null; baseCommit: string }, rawPath?: string, fullFile = false): Promise<Diff> {
  const path = checkedPath(rawPath);
  return liveSliceDiff(gitOf(places), build, fullFile ? await workingPath(build.path, path) : path, fullFile);
}

function tagCode(position: number, milestoneCode: string | null) {
  const place = String(position).padStart(2, '0');
  return milestoneCode ? `${milestoneCode}/${place}` : place;
}

/** Each slice's code: its two-digit place in its milestone, led by the milestone's code only when the slices come from several. */
function tagsOf(slices: readonly ReleaseSlice[]): SliceTag[] {
  const several = new Set(slices.map((slice) => slice.milestoneId)).size > 1;
  return slices.map((slice) => {
    return { sliceId: slice.id, code: tagCode(slice.position, several ? slice.milestoneCode : null), title: slice.title };
  });
}

/** The paths each slice recorded as landed, as the slices that touched them. */
function slicesByPath(slices: readonly ReleaseSlice[], tags: readonly SliceTag[]): Map<string, SliceTag[]> {
  const byPath = new Map<string, SliceTag[]>();
  slices.forEach((slice, at) => {
    const tag = tags[at] as SliceTag;
    let paths: unknown;
    try {
      paths = slice.paths === null ? [] : JSON.parse(slice.paths);
    } catch {
      paths = []; // a record this reader cannot use tags nothing
    }
    for (const path of Array.isArray(paths) ? paths : []) if (typeof path === 'string') byPath.set(path, [...(byPath.get(path) ?? []), tag]);
  });
  return byPath;
}

function tagFiles(files: readonly DiffFile[], byPath: ReadonlyMap<string, readonly SliceTag[]>): DiffFile[] {
  return files.map((file) => {
    const tags = [...(byPath.get(file.path) ?? []), ...(file.oldPath === null ? [] : (byPath.get(file.oldPath) ?? []))];
    return tags.length === 0 ? file : { ...file, slices: tags.filter((tag, at) => tags.findIndex((other) => other.sliceId === tag.sliceId) === at) };
  });
}

/** The slices a release carries: those stamped with it, else (an open release of a milestone, made before trains) its milestone's finished ones. */
function releaseSlices(conn: SqlConnection, releaseId: string, release: ReleaseRow): ReleaseSlice[] {
  const stamped = conn.prepare(SLICES_OF_RELEASE).all(releaseId) as unknown as ReleaseSlice[];
  if (stamped.length > 0 || release.milestoneId === null) return stamped;
  return conn.prepare(SLICES_OF_MILESTONE).all(release.milestoneId, release.releasedAt === null ? 0 : 1) as unknown as ReleaseSlice[];
}

/** The latest of the commits slices landed, by ancestry (timestamps tie within a second): the first `--topo-order` lists, a child before its parents. */
async function landedTip(git: Git, repoDir: string, landed: readonly string[]): Promise<string | null> {
  const unique = [...new Set(landed)];
  if (unique.length < 2) return unique[0] ?? null;
  return (await git.run(repoDir, ['rev-list', '--topo-order', '-n', '1', ...unique, '--'])).trim() || null;
}

/** The commits a release spans: its own commit (else the newest its slices landed) back to the last release it follows (else where its slices began). */
async function releaseRange(git: Git, places: DiffPlaces, releaseId: string, release: ReleaseRow, slices: readonly ReleaseSlice[]): Promise<{ base: string | null; head: string | null }> {
  const { conn, repoDir } = places;
  const previous = (conn.prepare(PREVIOUS_RELEASE).get(releaseId, release.releasedAt) as { commitId: string } | undefined)?.commitId;
  const tos = slices.map((slice) => slice.landedTo);
  const froms = slices.map((slice) => slice.landedFrom);
  const known = await knownCommits(git, repoDir, [release.commitId, previous, ...froms, ...tos]);
  const head = known.has(release.commitId) ? known.full(release.commitId as string) : await landedTip(git, repoDir, tos.filter((to) => known.has(to)).map((to) => known.full(to as string)));
  if (head === null) return { base: null, head: null };
  if (known.has(previous) && await git.test(repoDir, ['merge-base', '--is-ancestor', previous as string, head])) return { base: known.full(previous as string), head };
  const starts = [...new Set(froms.filter((from): from is string => known.has(from)).map((from) => known.full(from)))];
  if (starts.length === 1) return { base: starts[0] as string, head };
  const merged = starts.length < 2 ? null : (await git.run(repoDir, ['merge-base', '--octopus', ...starts]).catch(() => '')).trim();
  return { base: merged || await parentOf(git, repoDir, head), head };
}

export async function readReleaseDiff(places: DiffPlaces, releaseId: string, rawPath?: string, fullFile = false): Promise<Diff> {
  const path = checkedPath(rawPath);
  const git = gitOf(places);
  const release = places.conn.prepare(RELEASE).get(releaseId) as ReleaseRow | undefined;
  if (!release) throw problem('release_missing', undefined, `No release ${releaseId}`);
  const slices = releaseSlices(places.conn, releaseId, release);
  const tags = tagsOf(slices);
  const { base, head } = await releaseRange(git, places, releaseId, release, slices);
  if (head === null) {
    if (release.commitId === null && slices.every((slice) => slice.landedTo === null)) return emptyDiff('none', null, null, tags);
    throw problem('release_history_unavailable', undefined, `Release commits for ${releaseId} are no longer available in git`);
  }
  if (base === head) return emptyDiff('release', base, head, tags);
  const diff = await commitDiff(git, places.repoDir, 'release', base, head, path, tags, fullFile);
  return { ...diff, files: tagFiles(diff.files, slicesByPath(slices, tags)) };
}
