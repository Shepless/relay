import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commit, read, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { addSlice, testProject, workflow } from '../_helpers/pipeline';
import { AdoptionRefusedError, adoptReturned, finishAdoption, pendingAdoptions } from '../../src/git/adopt';
import { listTree, readBlobs } from '../../src/git/blobs';
import { formatMilestoneBranch, formatPairBranch, formatSliceBranch, normalizeTicketKey, pickAvailableBranch, resolveBranchContext, slugifyBranchText } from '../../src/git/branch-name';
import { BundleRejectedError, createBundle, JOB_REF, unpackBundle } from '../../src/git/bundle';
import { addedFile, BudgetSpender, type DiffBudget, listChanges, parseDiff, patchPage, textLines, textPage, wantsPatch } from '../../src/git/diff-parser';
import { type RepoEvent, RepoEventBus } from '../../src/git/events';
import { backToBranch, currentBranch, gitStatus, gitTest, offlineGit, revParse, runGit, UntrustedGitDirError, withNoExtDiff } from '../../src/git/git';
import { SerialQueue } from '../../src/git/serial-queue';
import { checkoutMismatch, resolveTargetBranch, validateTargetBranch } from '../../src/git/target-branch';
import { RepoWatcher } from '../../src/git/watcher';
import { LOOK_CAP, LookPool } from '../../src/index';
import { RuntimeStore } from '../../src/pipeline/runtime';

describe('git', () => {
test('backToBranch drops a conflicted rebase and leftovers, unless its signal is already aborted', async () => {
  const { repo, cleanup } = tempRepo();
  try {
    sh(repo, 'checkout', '--quiet', '-b', 'side');
    const tip = commit(repo, { 'shared.txt': 'mine\n' });
    sh(repo, 'checkout', '--quiet', 'main');
    commit(repo, { 'shared.txt': 'theirs\n' });
    sh(repo, 'checkout', '--quiet', 'side');
    expect(await gitTest(repo, ['rebase', '--quiet', 'main'])).toBe(false);
    writeFileSync(join(repo, 'left.txt'), 'left');

    await expect(backToBranch(repo, 'side', AbortSignal.abort())).rejects.toThrow('aborted');
    expect([await currentBranch(repo), existsSync(join(repo, 'left.txt'))]).toEqual([null, true]);

    await backToBranch(repo, 'side');
    expect([await currentBranch(repo), sh(repo, 'rev-parse', 'HEAD'), sh(repo, 'status', '--porcelain'), read(repo, 'left.txt')])
      .toEqual(['refs/heads/side', tip, '', null]);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
  } finally {
    cleanup();
  }
});

test('a stopped git command rejects with the reason it was stopped for', async () => {
  const { repo, cleanup } = tempRepo();
  try {
    const reason = new Error('reaped');
    await expect(runGit(repo, ['status'], AbortSignal.abort(reason))).rejects.toBe(reason);
  } finally {
    cleanup();
  }
});

test('tempRepo copies are independent repositories that start from the same main commit and config', () => {
  const a = tempRepo();
  const b = tempRepo();
  try {
    const start = (dir: string) => [sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), sh(dir, 'rev-parse', 'HEAD'), sh(dir, 'config', 'user.email'), sh(dir, 'config', 'commit.gpgsign')];
    expect(start(a.repo)).toEqual(start(b.repo));
    expect(start(a.repo)[0]).toBe('main');
    const before = start(b.repo)[1];
    sh(a.repo, 'checkout', '--quiet', '-b', 'side');
    commit(a.repo, { 'only-a.txt': 'a' });
    expect([sh(b.repo, 'rev-parse', 'HEAD'), sh(b.repo, 'branch', '--list', 'side'), read(b.repo, 'only-a.txt')]).toEqual([before, '', null]);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('offline listing ignores object replacements and preserves cancellation reasons', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = sh(repo, 'rev-parse', 'HEAD');
  const next = commit(repo, { extra: 'new' });
  sh(repo, 'replace', base, next);
  const args = ['ls-tree', '-z', '--name-only', base];
  expect(sh(repo, ...args)).toContain('extra');
  expect(await offlineGit.records(repo, args, AbortSignal.timeout(5000), 10)).toEqual(['shared.txt']);
  const reason = new Error('cancelled');
  await expect(offlineGit.records(repo, args, AbortSignal.abort(reason), 10)).rejects.toBe(reason);
});

test('a slow consumer of streamed git output is not mistaken for git going silent', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(() => {
    vi.useRealTimers();
    cleanup();
  });
  commit(repo, { 'big.bin': 'x'.repeat(4 * 1_048_576) });
  const oid = sh(repo, 'rev-parse', 'HEAD:big.bin');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let bytes = 0;
  for await (const chunk of offlineGit.objects(repo, `${oid}\n`, new AbortController().signal)) {
    if (bytes === 0) vi.advanceTimersByTime(120_000);
    bytes += chunk.length;
  }
  expect(bytes).toBeGreaterThan(4 * 1_048_576);
});
});

describe('adopt', () => {
let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A build on `relay/s1` at `main`, and the bundle of a commit a worker made on top of it. */
async function returned() {
  const inputCommit = sh(repo.repo, 'rev-parse', 'HEAD');
  const path = join(repo.root, 'build');
  sh(repo.repo, 'worktree', 'add', '--quiet', '-b', 'relay/s1', path, inputCommit);
  const worker = join(repo.root, 'worker');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', worker, inputCommit);
  sh(worker, 'rm', '--quiet', 'shared.txt');
  const tip = commit(worker, { 'new/file.txt': 'work' });
  const file = join(repo.root, 'returned.bundle');
  await createBundle(repo.repo, { file, ref: JOB_REF('job-1'), tip, base: inputCommit });
  return { target: { path, branch: 'relay/s1', runId: 'run-1' }, work: { file, jobId: 'job-1', inputCommit, tip } };
}

const relayRefs = (): string => sh(repo.repo, 'for-each-ref', 'refs/relay');

test('a returned commit becomes the build\'s branch and files, leaving no private ref', async () => {
  const { target, work } = await returned();

  await adoptReturned(repo.repo, target, work);

  expect([sh(target.path, 'rev-parse', 'HEAD'), sh(target.path, 'status', '--porcelain')]).toEqual([work.tip, '']);
  expect([read(target.path, 'new/file.txt'), read(target.path, 'shared.txt')]).toEqual(['work', null]);
  expect(relayRefs()).toBe('');
});

test('a result for another input commit, or for a build that has changed, is refused and moves nothing', async () => {
  const { target, work } = await returned();
  const refused = async (other: Partial<typeof work>, error: new (reason: string) => Error) => {
    await expect(adoptReturned(repo.repo, target, { ...work, ...other })).rejects.toThrow(error);
  };

  const unrelated = sh(repo.repo, 'commit-tree', '-m', 'unrelated', `${work.tip}^{tree}`);
  await refused({ inputCommit: unrelated }, BundleRejectedError);
  await refused({ jobId: 'job-2' }, BundleRejectedError);
  await expect(adoptReturned(repo.repo, { ...target, path: join(repo.root, 'gone') }, work)).rejects.toThrow();
  expect(relayRefs()).toBe(''); // a failure between unpacking and landing keeps no ref either
  writeFileSync(join(target.path, 'mine.txt'), 'uncommitted');
  await refused({}, AdoptionRefusedError);
  const moved = commit(target.path, {}, 'moved on');
  await refused({}, AdoptionRefusedError);

  expect([sh(target.path, 'rev-parse', 'HEAD'), read(target.path, 'mine.txt')]).toEqual([moved, 'uncommitted']);
  expect(relayRefs()).toBe('');
});

test('a half-written adoption is finished; one the build has moved past is only forgotten', async () => {
  const { target, work } = await returned();
  const { inputCommit, tip } = work;
  const ref = `refs/relay/adopt/run-1/job-1/${inputCommit}`;
  // As a killed git leaves it: the result recorded, some files written, the index, HEAD and the result's own ref still locked.
  sh(repo.repo, 'update-ref', ref, tip);
  writeFileSync(join(target.path, 'shared.txt'), 'torn');
  const headLock = join(repo.repo, '.git/worktrees/build/HEAD.lock');
  for (const lock of [headLock, join(repo.repo, '.git/worktrees/build/index.lock'), join(repo.repo, `.git/${ref}.lock`)]) writeFileSync(lock, '');
  const [adoption] = await pendingAdoptions(repo.repo, 'run-1');
  expect(adoption).toEqual({ runId: 'run-1', jobId: 'job-1', inputCommit, tip });

  expect(await finishAdoption(repo.repo, target, adoption!)).toBe(true);
  expect([sh(target.path, 'rev-parse', 'HEAD'), sh(target.path, 'status', '--porcelain')]).toEqual([tip, '']);

  // killed just after the branch moved: only the lock and the ref are left to clear
  sh(repo.repo, 'update-ref', ref, tip);
  writeFileSync(headLock, '');
  expect(await finishAdoption(repo.repo, target, adoption!)).toBe(false);

  const later = commit(target.path, { 'later.txt': 'later' });
  sh(repo.repo, 'update-ref', ref, tip);
  expect(await finishAdoption(repo.repo, target, adoption!)).toBe(false);
  expect([sh(target.path, 'rev-parse', 'HEAD'), relayRefs()]).toEqual([later, '']);
});
});

describe('blobs', () => {
test('only regular files supply blobs, with byte framing across unusual names and binary content', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const name = 'a\tline\nß';
  writeFileSync(join(repo, name), 'π\0\n');
  chmodSync(join(repo, name), 0o755);
  symlinkSync(name, join(repo, 'link'));
  commit(repo, { empty: '' });
  sh(repo, 'update-index', '--add', '--cacheinfo', '160000', sh(repo, 'rev-parse', 'HEAD'), 'module');
  sh(repo, 'commit', '--quiet', '-m', 'add gitlink');
  const base = sh(repo, 'rev-parse', 'HEAD');
  const stop = AbortSignal.timeout(5000);
  const entries = await listTree(repo, base, stop, 10);
  expect(entries.map(entry => entry.mode)).toContain('160000');
  const files = entries.filter(entry => 'oid' in entry);
  expect(files.map(file => file.mode)).toEqual(['100755', '100644', '100644']);
  const seen = new Map<string, string>();
  await readBlobs(repo, files, stop, (path, bytes) => seen.set(path, bytes.toString()));
  expect([...seen]).toEqual([[name, 'π\0\n'], ['empty', ''], ['shared.txt', 'one\ntwo\nthree\n']]);
  await expect(readBlobs(repo, [{ ...files[0]!, size: 1 }], stop, () => {})).rejects.toThrow(/truncated/);
  const controller = new AbortController();
  await expect(readBlobs(repo, files, controller.signal, () => controller.abort())).rejects.toThrow(/abort/i);
});

test('rejects unsafe committed paths before sampling', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = commit(repo, { 'dir\\escape': 'ignored' });
  await expect(listTree(repo, base, AbortSignal.timeout(5000), 10)).rejects.toThrow(/Unsafe/);
});
});

describe('bundle', () => {
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const ref = JOB_REF('job-1');

/** The main repository and an empty one on a worker's side. */
function hosts() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const worker = join(root, 'worker.git');
  sh(root, 'init', '--quiet', '--bare', worker);
  return { repo, worker, file: join(root, 'transfer.bundle'), base: sh(repo, 'rev-parse', 'HEAD') };
}

const refs = (dir: string): string => sh(dir, 'for-each-ref', '--format=%(refname) %(objectname)');

test('a full bundle fills an empty repository and an incremental one brings the work back', async () => {
  const { repo, worker, file, base } = hosts();
  await createBundle(repo, { file, ref, tip: base });
  expect(refs(repo)).toBe(`refs/heads/main ${base}`);
  await unpackBundle(worker, { file, ref, tip: base });
  expect(refs(worker)).toBe(`${ref} ${base}`);

  // the worker commits on what it was given
  const work = join(worker, '..', 'work');
  sh(worker, 'worktree', 'add', '--quiet', '--detach', work, base);
  sh(work, 'config', 'user.name', 'Relay Test');
  sh(work, 'config', 'user.email', 'test@relay.invalid');
  const tip = commit(work, { 'new.txt': 'work\n' });

  await createBundle(worker, { file, ref, tip, base });
  await expect(createBundle(worker, { file, ref, tip: base, base })).rejects.toThrow(/empty bundle/);
  expect(refs(worker)).toBe(`${ref} ${base}`); // sending, or failing to, leaves what unpacking kept
  await createBundle(worker, { file, ref, tip, base });
  await unpackBundle(repo, { file, ref, tip, base });
  expect(sh(repo, 'show', `${ref}:new.txt`)).toBe('work');
  expect(sh(repo, 'rev-parse', 'main')).toBe(base);
});

test('extra refs, another tip, a missing base and foreign history are refused without moving a ref', async () => {
  const { repo, worker, file, base } = hosts();
  const tip = commit(repo, { 'a.txt': 'a' });
  const before = refs(repo);

  sh(repo, 'update-ref', ref, tip);
  sh(repo, 'bundle', 'create', '--quiet', file, ref, 'main');
  sh(repo, 'update-ref', '-d', ref);
  await expect(unpackBundle(worker, { file, ref, tip })).rejects.toThrow(BundleRejectedError);

  await createBundle(repo, { file, ref, tip, base });
  await expect(unpackBundle(repo, { file, ref, tip: base, base })).rejects.toThrow(BundleRejectedError);
  await expect(unpackBundle(worker, { file, ref, tip, base })).rejects.toThrow(/prerequisite/);
  expect(refs(worker)).toBe('');

  // history that does not come from the base, on its own and then merged into work that does
  const orphan = sh(repo, 'commit-tree', '-m', 'foreign', `${base}^{tree}`);
  const merged = sh(repo, 'commit-tree', '-m', 'merge', '-p', tip, '-p', orphan, `${tip}^{tree}`);
  for (const [foreign, reason] of [[orphan, 'does not descend'], [merged, 'unrelated history']] as const) {
    await createBundle(repo, { file, ref, tip: foreign });
    await expect(unpackBundle(repo, { file, ref, tip: foreign, base })).rejects.toThrow(reason);
  }
  expect(refs(repo)).toBe(before);
});
});

describe('events', () => {
test('unsubscribe and close retire observers independently and permanently', () => {
  const bus = new RepoEventBus();
  const seen: RepoEvent[] = [];
  const stop = bus.on(event => seen.push(event));
  const event = { type: 'branch.moved', branch: 'main' } as const;
  bus.emit(event);
  stop();
  bus.emit(event);
  bus.on(value => seen.push(value));
  bus.close();
  bus.on(value => seen.push(value));
  bus.emit(event);
  expect(seen).toEqual([event]);
});
});

describe('serial-queue', () => {
/** A job that records when it starts and ends in `log`, and ends when `finish` is called. */
function job(log: string[], name: string) {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  return { finish, run: async () => { log.push(`start ${name}`); await done; log.push(`end ${name}`); } };
}

test('jobs on one queue run one at a time, in order', async () => {
  const log: string[] = [];
  const queue = new SerialQueue();
  const [a, b] = [job(log, 'a'), job(log, 'b')];
  const runs = [queue.run(a.run), queue.run(b.run)];
  await Promise.resolve();
  expect(log).toEqual(['start a']);
  a.finish();
  await runs[0];
  b.finish();
  await runs[1];
  expect(log).toEqual(['start a', 'end a', 'start b', 'end b']);
});

test('different queues run in parallel', async () => {
  const log: string[] = [];
  const [a, b] = [job(log, 'a'), job(log, 'b')];
  const runs = [new SerialQueue().run(a.run), new SerialQueue().run(b.run)];
  await Promise.resolve();
  expect(log).toEqual(['start a', 'start b']);
  a.finish();
  b.finish();
  await Promise.all(runs);
});

test('a failed job releases the queue for the next one', async () => {
  const queue = new SerialQueue();
  await expect(queue.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  await expect(queue.run(() => Promise.resolve('next'))).resolves.toBe('next');
});
});

describe('look-pool', () => {
let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const liveLooks = (conn: ReturnType<typeof testProject>): unknown =>
  conn.prepare("SELECT count(*) AS n FROM worktrees WHERE kind = 'look' AND removed_at IS NULL").get();

test('look clones are capped at 4, an idle one is reset to main and lent again, and a caller past the cap waits its turn', async () => {
  const conn = testProject();
  const pool = new LookPool(testWorktrees(conn, repo.root, repo.repo));

  const lent = await Promise.all(Array.from({ length: LOOK_CAP }, () => pool.acquire()));
  expect(new Set(lent.map((clone) => clone.path)).size).toBe(LOOK_CAP);

  // A reader leaves a mess behind, then main moves on: the next borrower sees main as it is now, and nothing else.
  const [first, ...rest] = lent;
  writeFileSync(join(first!.path, 'shared.txt'), 'scribbled');
  writeFileSync(join(first!.path, 'leftover.txt'), 'junk');
  const head = commit(repo.repo, { 'new.txt': 'fresh' });
  let fifth: string | null = null;
  const waiting = pool.acquire().then((clone) => (fifth = clone.path));
  expect(fifth).toBeNull();
  expect(liveLooks(conn)).toEqual({ n: LOOK_CAP });
  pool.release(first!);
  await waiting;
  expect(fifth).toBe(first!.path);
  expect(sh(fifth!, 'rev-parse', 'HEAD')).toBe(head);
  expect([read(fifth!, 'shared.txt'), read(fifth!, 'leftover.txt'), read(fifth!, 'new.txt')]).toEqual(['one\ntwo\nthree\n', null, 'fresh']);

  // Released clones go idle and are reused: no new clone is ever made past the cap.
  for (const clone of [...rest, first!]) pool.release(clone);
  await Promise.all(Array.from({ length: LOOK_CAP }, () => pool.acquire().then((clone) => pool.release(clone))));
  expect(conn.prepare("SELECT count(*) AS n FROM worktrees WHERE kind = 'look'").get()).toEqual({ n: LOOK_CAP });

  expect(await pool.pruneIdle()).toBe(LOOK_CAP);
  expect(liveLooks(conn)).toEqual({ n: 0 });
  expect(lent.some((clone) => existsSync(clone.path))).toBe(false);
});

test('build worktrees are isolated, report their changes, and leave the worktrees table clean however they end', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  const worktrees = testWorktrees(conn, repo.root, repo.repo);

  const build = await worktrees.createBuild(runId, 'relay/s1');
  expect(worktrees.buildFor(runId)).toMatchObject({ id: build.id, state: 'ready', branch: 'relay/s1' });
  // A branch that already exists is never taken over, nor deleted when the worktree cannot be made.
  await expect(worktrees.createBuild(runId, 'main')).rejects.toThrow('already exists');
  await expect(worktrees.createBuild(runId, 'relay/s1')).rejects.toThrow('already exists');
  expect(sh(repo.repo, 'branch', '--list')).toBe('* main\n+ relay/s1');
  commit(build.path, { 'a.txt': 'committed' });
  writeFileSync(join(build.path, 'shared.txt'), 'edited');
  writeFileSync(join(build.path, 'b.txt'), 'untracked');
  expect(await worktrees.changedFiles(build)).toEqual(['a.txt', 'b.txt', 'shared.txt']);
  expect(await worktrees.diff(build)).toContain('+edited');
  expect(read(repo.repo, 'a.txt')).toBeNull();

  await worktrees.resetTo(build);
  expect(await worktrees.changedFiles(build)).toEqual([]);

  // A crash between writing the row and git making the folder leaves a `creating` row; recovery removes it.
  worktrees.reserve({ kind: 'build', runId, branch: 'relay/half-made' }, build.baseCommit);
  await worktrees.recover();
  await worktrees.removeForRun(runId);
  expect(conn.prepare('SELECT state, removed_at IS NOT NULL AS removed FROM worktrees ORDER BY rowid').all())
    .toEqual(Array.from({ length: 4 }, () => ({ state: 'removed', removed: 1 })));
  expect(existsSync(build.path)).toBe(false);
  expect(sh(repo.repo, 'branch', '--list', 'relay/*')).toBe('');
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});
});

describe('target-branch', () => {
let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A project database; the `target_branch` column is added here only while no migration has made it. */
function project() {
  const conn = testProject();
  const columns = conn.prepare('PRAGMA table_info(project_settings)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'target_branch')) conn.db.exec('ALTER TABLE project_settings ADD COLUMN target_branch TEXT');
  return conn;
}

const stored = (conn: ReturnType<typeof project>) => (conn.prepare('SELECT target_branch AS name FROM project_settings').get() as { name: string | null }).name;

test('the first wake persists the checked-out branch, and a later checkout never moves it', async () => {
  sh(repo.repo, 'checkout', '--quiet', '-b', 'staging');
  const conn = project();
  expect((await resolveTargetBranch(conn, repo.repo)).mainBranch).toBe('staging');
  sh(repo.repo, 'checkout', '--quiet', 'main');
  const again = await resolveTargetBranch(conn, repo.repo);
  expect(again.mainBranch).toBe('staging');
  expect(stored(conn)).toBe('staging');
  expect(await checkoutMismatch(repo.repo, again.mainBranch)).toEqual({ checkoutBranch: 'main', checkoutMatchesTarget: false });
});

test('a detached HEAD on the first wake falls back to main, and reports no checked-out branch', async () => {
  sh(repo.repo, 'checkout', '--quiet', '--detach');
  const conn = project();
  const ref = await resolveTargetBranch(conn, repo.repo);
  expect(ref.mainBranch).toBe('main');
  expect(await checkoutMismatch(repo.repo, 'main')).toEqual({ checkoutBranch: null, checkoutMatchesTarget: false });
});

test('the ref is live: setting a branch applies at once', async () => {
  const conn = project();
  const ref = await resolveTargetBranch(conn, repo.repo);
  ref.set('release');
  expect(ref.mainBranch).toBe('release');
});

test('validation refuses malformed, option-like and missing branches', async () => {
  await expect(validateTargetBranch(repo.repo, 'main')).resolves.toBeUndefined();
  await expect(validateTargetBranch(repo.repo, 'bad..name')).rejects.toThrow('That branch name isn’t valid');
  await expect(validateTargetBranch(repo.repo, '--force')).rejects.toThrow('That branch name isn’t valid');
  await expect(validateTargetBranch(repo.repo, 'nope')).rejects.toThrow('That branch doesn’t exist');
});
});

describe('watcher', () => {
afterEach(() => { vi.useRealTimers(); });

test('only active directories emit debounced edits and atomic git changes, until close', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  sh(repo, 'checkout', '-q', '-b', 'dist/topic');
  for (const name of ['src', 'dist', '.next', 'node_modules']) mkdirSync(join(repo, name));
  const bus = new RepoEventBus();
  const seen: RepoEvent[] = [];
  bus.on(event => seen.push(event));
  const dirs = new Map<string, (event: string, name: string) => void>();
  const watcher = new RepoWatcher(bus, (dir, change) => {
    dirs.set(dir, change);
    return Object.assign(new EventEmitter(), { close: () => dirs.delete(dir) });
  });
  expect(dirs.size).toBe(0);
  await watcher.start(repo);
  vi.useFakeTimers();
  const git = join(realpathSync(repo), '.git');
  const heads = join(git, 'refs', 'heads');
  expect([...dirs.keys()].sort()).toEqual([repo, join(repo, 'src'), git, heads, join(heads, 'dist')].sort());
  dirs.get(repo)!('change', 'dist');
  vi.advanceTimersByTime(600);
  expect(seen).toEqual([]);
  dirs.get(join(heads, 'dist'))!('change', 'topic');
  vi.advanceTimersByTime(600);
  dirs.get(heads)!('change', 'dist');
  vi.advanceTimersByTime(600);
  expect(seen.splice(0).map(event => event.type)).toEqual(['head.changed', 'head.changed']);
  dirs.get(join(repo, 'src'))!('change', 'file');
  vi.advanceTimersByTime(599);
  dirs.get(repo)!('change', 'file');
  vi.advanceTimersByTime(599);
  expect(seen).toEqual([]);
  vi.advanceTimersByTime(1);
  dirs.get(git)!('rename', 'HEAD');
  dirs.get(git)!('rename', 'index');
  vi.advanceTimersByTime(600);
  dirs.get(repo)!('change', 'file');
  watcher.close();
  vi.advanceTimersByTime(600);
  expect(dirs.size).toBe(0);
  expect(seen.map(event => event.type)).toEqual(['working_tree.dirty', 'head.changed']);
});

test('watch quota failure switches to a single stoppable refresh timer', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const bus = new RepoEventBus();
  const seen: RepoEvent[] = [];
  bus.on(event => seen.push(event));
  vi.useFakeTimers();
  const watcher = new RepoWatcher(bus, () => { throw new Error('watch quota'); });
  await watcher.start(repo);
  vi.advanceTimersByTime(5000);
  watcher.close();
  vi.advanceTimersByTime(5000);
  expect(seen).toEqual([{ type: 'working_tree.dirty', path: repo }]);
});
});

describe('branch-name', () => {
let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const validRef = (name: string): boolean => {
  try {
    sh(repo.repo, 'check-ref-format', '--branch', name);
    return true;
  } catch {
    return false;
  }
};

test('branch-name-formatting: every kind of work gets a clean, valid, unprefixed name', () => {
  expect(slugifyBranchText('  Fïx the *Login*… page.lock ')).toBe('fix-the-login-page');
  expect(slugifyBranchText('日本語')).toBe('work');
  expect(slugifyBranchText('a'.repeat(60)).length).toBe(40);
  const title = 'mention-live-buffering-placeholder-in-project-readme';
  expect(formatSliceBranch({ title })).toBe('quick/mention-live-buffering-placeholder-in');
  expect(formatMilestoneBranch({ title, milestoneCode: 'M81', fallbackId: 'x' })).toBe('M81/mention-live-buffering-placeholder-in');
  expect(slugifyBranchText('one two three', 7)).toBe('one-two');
  const names = [
    formatMilestoneBranch({ milestoneCode: 'M81', title: 'M81: Branch names', fallbackId: 'abcdef123456' }),
    formatMilestoneBranch({ title: 'Branch names', fallbackId: 'abcdef123456' }),
    formatSliceBranch({ milestoneCode: 'M81', slicePosition: 3, title: 'Add builder' }),
    formatSliceBranch({ milestoneCode: 'M81', ticketKey: 'ENG-142', title: 'ENG-142: Add builder' }),
    formatSliceBranch({ ticketKey: 'gh-7', title: 'Fix: ..bad~name^?' }),
    formatSliceBranch({ title: 'Tidy the docs' }),
    formatPairBranch({ milestoneCode: 'M81', slicePosition: 2, title: 'Talk', sessionId: 's' }),
    formatPairBranch({ milestoneCode: 'M81', title: 'Talk', sessionId: 's' }),
    formatPairBranch({ ticketKey: 'ENG-1', title: 'Talk', sessionId: 's' }),
    formatPairBranch({ title: '', sessionId: 'abcdef123456' }),
    formatPairBranch({ title: 'Explore ideas', sessionId: 's' }),
  ];
  expect(names).toEqual([
    'M81/branch-names', 'milestone-abcdef12/branch-names', 'M81/03-add-builder', 'M81/ENG-142/add-builder',
    'gh-7/fix-bad-name', 'quick/tidy-the-docs', 'M81/02-talk', 'M81/talk', 'ENG-1/talk', 'pair/abcdef12', 'pair/explore-ideas',
  ]);
  for (const name of names) expect(validRef(name), name).toBe(true);
});

test('branch-name-external-keys: the epic beats the code, Jira stays upper case, GitHub drops the hash', () => {
  expect(normalizeTicketKey('jira', 'eng-142')).toBe('ENG-142');
  expect(normalizeTicketKey('github', '#142')).toBe('gh-142');
  expect(normalizeTicketKey('github', 'acme/app#142')).toBe('gh-142');
  expect(normalizeTicketKey('github', '142')).toBe('gh-142');
  expect(normalizeTicketKey('github', 'I_kwDODKw3uc60')).toBe('i_kwdodkw3uc60');
  expect(normalizeTicketKey('jira', 'EN G/1..x.lock')).toBe('EN-G-1.X');
  expect(formatMilestoneBranch({ milestoneCode: 'M81', epicKey: 'ENG-9', title: 'Names', fallbackId: 'x' })).toBe('ENG-9/names');
  // a ticket equal to the epic is not repeated
  expect(formatSliceBranch({ milestoneCode: 'M81', epicKey: 'ENG-9', ticketKey: 'ENG-9', slicePosition: 1, title: 'Names' })).toBe('ENG-9/01-names');
});

test('branch-name-external-keys: context reads codes, positions and links; the human key beats the work link, pr_fix names nothing', () => {
  const conn = testProject();
  conn.db.exec(`UPDATE milestones SET code = 'M1' WHERE id = 'm1'`);
  for (const id of ['s1', 's2', 's3']) addSlice(conn, id);
  // As GithubActions writes them: a work link keyed by the GitHub node ID (or pr:<n>:<alert>) beside an external link carrying the human key.
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Coder', 'claude', 'open', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('pair', 1);
    INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, updated_at) VALUES
      ('l1', 'github', 'o/r', 'pr_fix', 'pr:5:github_ci', '#5', 'u', 't', 's1', NULL, 1), ('l2', 'jira', 'ENG', 'ticket', 'x', 'eng-3', 'u', 't', 's1', NULL, 2),
      ('l3', 'github', 'o/r', 'issue', 'I_kwDOm9', '#9', 'u', 't', NULL, 'm1', 1),
      ('l4', 'github', 'o/r', 'issue', 'I_kwDOa142', '#142', 'u', 't', 's2', NULL, 50),
      ('l5', 'github', 'o/r', 'pr_fix', 'pr:6:github_review', '#6', 'u', 't', 's3', NULL, 1),
      ('l6', 'github', 'o/r', 'issue', 'I_kwDOp77', '#7', 'u', 't', NULL, NULL, 1);
    INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, slice_id, session_id, created_at) VALUES
      ('w1', 'quick', 'github', 'o/r', 'pr:5:github_ci', 'r1', 'd', 's1', NULL, 0),
      ('w2', 'quick', 'github', 'o/r', 'I_kwDOa142', 'r2', 'd', 's2', NULL, 0),
      ('w3', 'quick', 'github', 'o/r', 'pr:6:github_review', 'r3', 'd', 's3', NULL, 0),
      ('w4', 'pair', 'github', 'o/r', 'I_kwDOp77', 'r4', 'd', NULL, 'pair', 0);`);
  expect(resolveBranchContext(conn, { sliceId: 's1' })).toEqual({
    milestoneId: 'm1', milestoneTitle: 'Engine', milestoneCode: 'M1', epicKey: 'gh-9', slicePosition: 1, ticketKey: 'ENG-3', title: 'Slice s1',
  });
  expect(resolveBranchContext(conn, { milestoneId: 'm1' })).toMatchObject({ title: 'Engine', ticketKey: null, epicKey: 'gh-9' });
  expect(resolveBranchContext(conn, { sliceId: 's2' }).ticketKey).toBe('gh-142');
  expect(resolveBranchContext(conn, { sliceId: 's3' }).ticketKey).toBeNull();
  expect(resolveBranchContext(conn, { sessionId: 'pair' })).toMatchObject({ ticketKey: 'gh-7', milestoneId: null });
  conn.db.exec(`UPDATE work_links SET session_id = NULL, slice_id = 's2' WHERE id = 'w4'; UPDATE work_links SET slice_id = NULL, session_id = 'pair' WHERE id = 'w3'`);
  expect(resolveBranchContext(conn, { sessionId: 'pair' }).ticketKey).toBeNull();
});

test('branch-name-collision-safe: exact and directory-versus-file clashes get numeric suffixes', async () => {
  expect(await pickAvailableBranch(repo.repo, 'M1/fresh')).toBe('M1/fresh');
  sh(repo.repo, 'branch', 'M1/work');
  sh(repo.repo, 'branch', 'M1/dir/inner');
  expect(await pickAvailableBranch(repo.repo, 'M1/work')).toBe('M1/work-2');
  expect(await pickAvailableBranch(repo.repo, 'M1/dir')).toBe('M1/dir-2');
  expect(await pickAvailableBranch(repo.repo, 'M1/work/sub')).toBe('M1/work-2/sub');
  expect(await pickAvailableBranch(repo.repo, 'M1/work', ['M1/work-2', 'M1/work-3'])).toBe('M1/work-4');
});
});

describe('hardening', () => {
// Host git safety: every engine git call ignores a worktree's fsmonitor, hooks and diff.external, refuses a replaced
// `.git`, and a build's copied/reflinked `node_modules` never mutates the repository's.

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  vi.unstubAllEnvs();
  // Hard-linked files are left read-only: give the folders back their write bits so cleanup can always remove them.
  execFileSync('chmod', ['-R', 'u+w', repo.root]);
  repo.cleanup();
});

/** A linked worktree of the test repository at `root/wt`, and a marker file a planted program would create. */
function linkedWorktree(): { wt: string; marker: string; evil: string } {
  const wt = join(repo.root, 'wt');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', wt, 'main');
  const marker = join(repo.root, 'PWNED');
  const evil = join(repo.root, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);
  return { wt, marker, evil };
}

test('a malicious core.fsmonitor or core.hooksPath in the repository config never runs under runGit, gitStatus or gitTest', async () => {
  const { wt, marker, evil } = linkedWorktree();
  const hooks = join(repo.root, 'hooks');
  mkdirSync(hooks);
  for (const hook of ['post-checkout', 'pre-commit', 'post-commit', 'reference-transaction']) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n'${evil}' ${hook}\n`);
    chmodSync(join(hooks, hook), 0o755);
  }
  sh(repo.repo, 'config', 'core.fsmonitor', evil);
  sh(repo.repo, 'config', 'core.hooksPath', hooks);
  // Proof the plant is live: plain git (outside the engine's runner) runs it.
  execFileSync('git', ['status', '--porcelain'], { cwd: wt });
  expect(existsSync(marker)).toBe(true);
  execFileSync('rm', [marker]);

  writeFileSync(join(wt, 'new.txt'), 'x');
  await offlineGit.records(wt, ['ls-files', '-z'], AbortSignal.timeout(5000), 10);
  await runGit(wt, ['status', '--porcelain']);
  await runGit(wt, ['add', '-A']);
  await runGit(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'w']);
  await runGit(wt, ['checkout', '--quiet', '--detach', 'main']);
  expect((await gitStatus(wt, ['diff', '--check'])).code).toBe(0);
  expect(await gitTest(wt, ['diff', '--quiet'])).toBe(true);
  expect(await revParse(wt, 'HEAD')).toBe(sh(repo.repo, 'rev-parse', 'main'));
  expect(existsSync(marker)).toBe(false);
});

test('a worktree .git file replaced to point at a planted git dir is refused before git runs', async () => {
  const { wt, marker, evil } = linkedWorktree();
  // The agent copies a git dir it controls, sets fsmonitor in it, and points the worktree's .git file at it.
  const fake = join(repo.root, 'scratch', 'repo.git');
  mkdirSync(join(repo.root, 'scratch'));
  execFileSync('git', ['clone', '--quiet', '--bare', repo.repo, fake]);
  execFileSync('git', ['--git-dir', fake, 'config', 'core.fsmonitor', evil]);
  writeFileSync(join(wt, '.git'), `gitdir: ${fake}\n`);
  await expect(runGit(wt, ['status', '--porcelain'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(wt, ['status'])).rejects.toThrow(/Refusing to run git/);

  // A planted `worktrees/<name>` dir whose back-link points elsewhere is refused too.
  const plantedDir = join(fake, 'worktrees', 'x');
  mkdirSync(plantedDir, { recursive: true });
  writeFileSync(join(plantedDir, 'gitdir'), '/somewhere/else/.git\n');
  writeFileSync(join(plantedDir, 'commondir'), '../..\n');
  writeFileSync(join(plantedDir, 'HEAD'), `${sh(repo.repo, 'rev-parse', 'main')}\n`);
  writeFileSync(join(wt, '.git'), `gitdir: ${plantedDir}\n`);
  await expect(gitTest(wt, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);

  // A .git that is a symlink is refused, whatever it points at.
  execFileSync('rm', [join(wt, '.git')]);
  execFileSync('ln', ['-s', fake, join(wt, '.git')]);
  await expect(runGit(wt, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);

  // A fake worktree git dir planted inside the worktree itself is refused even with a matching back-link.
  const inner = join(wt, 'planted', 'worktrees', 'self');
  mkdirSync(inner, { recursive: true });
  rmSync(join(wt, '.git'));
  writeFileSync(join(wt, '.git'), `gitdir: ${inner}\n`);
  writeFileSync(join(inner, 'gitdir'), `${join(wt, '.git')}\n`);
  writeFileSync(join(inner, 'commondir'), '../..\n');
  await expect(runGit(wt, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);
});

test('a planted .git directory (with diff.external) or missing .git in a managed build worktree is refused', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  const build = await testWorktrees(conn, repo.root, repo.repo).createBuild(runId, 'relay/s1');
  const marker = join(repo.root, 'DIFF_PWNED');
  const evil = join(repo.root, 'diff-evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);

  // A nested .git directory inside a subfolder is ignored while the worktree's top .git file is genuine.
  const sub = join(build.path, 'sub');
  mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '--quiet', sub]);
  execFileSync('git', ['-C', sub, 'config', 'diff.external', evil]);
  writeFileSync(join(sub, 'a.txt'), 'v1\n');
  execFileSync('git', ['-C', sub, 'add', 'a.txt']);
  execFileSync('git', ['-C', sub, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'init']);
  writeFileSync(join(sub, 'a.txt'), 'v2\n');
  // Plain git inside `sub` discovers the planted nested repo and executes diff.external.
  execFileSync('git', ['diff'], { cwd: sub });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  await runGit(sub, ['diff']);
  expect(existsSync(marker)).toBe(false);

  // Replacing the build worktree's top .git file with a real .git directory containing diff.external is refused.
  rmSync(join(build.path, '.git'));
  execFileSync('git', ['init', '--quiet', build.path]);
  execFileSync('git', ['-C', build.path, 'config', 'diff.external', evil]);
  execFileSync('git', ['-C', build.path, 'add', 'shared.txt']);
  execFileSync('git', ['-C', build.path, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'plant']);
  writeFileSync(join(build.path, 'shared.txt'), 'mutated\n');
  // Proof the plant is live under plain git.
  execFileSync('git', ['diff'], { cwd: build.path });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);

  await expect(runGit(build.path, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(build.path, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(build.path, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(runGit(sub, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(sub, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(sub, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);

  // Deleting .git altogether in a managed worktree is refused too (cannot walk up to another .git).
  rmSync(join(build.path, '.git'), { recursive: true, force: true });
  await expect(runGit(build.path, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
});

test('a diff.external in the repository config never runs: diff, log and show get --no-ext-diff', async () => {
  const { wt, marker, evil } = linkedWorktree();
  sh(repo.repo, 'config', 'diff.external', evil);
  writeFileSync(join(wt, 'shared.txt'), 'changed\n');
  execFileSync('git', ['diff'], { cwd: wt });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const patch = await runGit(wt, ['diff']);
  expect(patch).toContain('+changed');
  await runGit(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-am', 'w']);
  expect(await runGit(wt, ['show', 'HEAD'])).toContain('+changed');
  expect(await runGit(wt, ['log', '-p', '-1'])).toContain('+changed');
  expect(await gitTest(wt, ['diff', '--quiet', 'HEAD~1', 'HEAD'])).toBe(false);
  expect(existsSync(marker)).toBe(false);

  expect(withNoExtDiff(['diff', '--name-only', '--', 'a'])).toEqual(['diff', '--no-ext-diff', '--name-only', '--', 'a']);
  expect(withNoExtDiff(['-c', 'a=b', 'log', '-p'])).toEqual(['-c', 'a=b', 'log', '--no-ext-diff', '-p']);
  expect(withNoExtDiff(['show', '--no-ext-diff'])).toEqual(['show', '--no-ext-diff']);
  expect(withNoExtDiff(['status', '--', 'diff'])).toEqual(['status', '--', 'diff']);
});

test('a genuine linked worktree runs with its own git dir, and the main repository runs as before', async () => {
  const { wt } = linkedWorktree();
  commit(repo.repo, { 'later.txt': 'later' });
  expect(await revParse(wt, 'HEAD')).not.toBe(await revParse(repo.repo, 'HEAD'));
  expect((await runGit(wt, ['rev-parse', '--show-toplevel'])).trim()).toBe(execFileSync('realpath', [wt], { encoding: 'utf8' }).trim());
  expect(await runGit(repo.repo, ['rev-parse', '--git-dir'])).toMatch(/\.git/);
});

test('a partial clone cannot fetch missing blobs or change any repository files during inspection', async () => {
  const clone = join(repo.root, 'partial');
  const base = sh(repo.repo, 'rev-parse', 'HEAD');
  const stop = AbortSignal.timeout(5000);
  const files = (await listTree(repo.repo, base, stop, 10)).filter(entry => 'oid' in entry);
  expect(files).toHaveLength(1);
  sh(repo.repo, 'config', 'uploadpack.allowFilter', 'true');
  sh(repo.root, 'clone', '--quiet', '--no-checkout', '--origin', 'upstream', '--filter=blob:none', '--no-local', repo.repo, clone);
  sh(clone, 'config', 'protocol.file.allow', 'always');
  const snapshot = () => readdirSync(clone, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
    .map(path => [path, readFileSync(path)]);
  const before = snapshot();
  await expect(listTree(clone, base, stop, 10)).rejects.toThrow();
  await expect(readBlobs(clone, files, stop, () => {})).rejects.toThrow();
  expect(snapshot()).toEqual(before);
  // The same remote really can supply the missing object.
  expect(sh(clone, 'cat-file', 'blob', files[0]!.oid)).toBe('one\ntwo\nthree');
  expect(snapshot()).not.toEqual(before);
});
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

test('a file over the line or byte budget, and any file past the total budget, keeps its counts but loses its hunks', () => {
  const { files } = parsed({ maxFileBytes: 500, maxFileLines: 8, maxTotalBytes: 150 });
  expect(files.map((file) => [file.path, file.truncated, file.truncatedReason, file.hunks.length])).toEqual([
    ['a.txt', true, 'file_too_large', 0], ['empty.txt', false, null, 0], ['gone.txt', false, null, 1], ['img.bin', false, null, 0], ['new.txt', false, null, 0],
    ['noeol.txt', true, 'file_too_large', 0], ['sp ace.txt', true, 'file_too_large', 0], ['uni.txt', true, 'diff_budget_exceeded', 0],
  ]);
  expect(files[0]).toMatchObject({ additions: 2, deletions: 1 });
});

const textOf = (content: string, startLine = 1, maxLines = 100) =>
  textPage([Buffer.from(content)], startLine, { maxLines, maxBytes: 1000 });

test('a file read as text is shown wholly added, kept whole among many only when it fits, and paged when read alone', async () => {
  const spender = new BudgetSpender(ROOMY);
  expect(addedFile('n.txt', await textOf('a\nb\n'), 1, spender)).toMatchObject({
    status: 'added', additions: 2, truncated: false,
    hunks: [{ header: '@@ -0,0 +1,2 @@', newLines: 2, lines: [{ kind: 'add', newLine: 1, text: 'a' }, { kind: 'add', newLine: 2, text: 'b' }] }],
  });
  expect(addedFile('one.txt', await textOf('x'), 1, spender).hunks[0]?.header).toBe('@@ -0,0 +1 @@');
  expect(addedFile('e.txt', await textOf(''), 1, spender)).toMatchObject({ additions: 0, hunks: [] });
  expect(addedFile('b.bin', await textOf('a\0b'), 1, spender)).toMatchObject({ binary: true, hunks: [] });
  expect(addedFile('big.txt', await textOf('a\nb\n', 1, 1), 1, spender)).toMatchObject({ additions: 2, truncated: true, truncatedReason: 'file_too_large', hunks: [] });
  expect(addedFile('big.txt', await textOf('a\nb\nc', 2, 1), 2, null)).toMatchObject({ additions: 3, truncated: false, nextLine: 3, hunks: [{ lines: [{ newLine: 2, text: 'b' }] }] });
});

test('lines split across chunks are joined, and a final newline starts no line', async () => {
  const lines: string[] = [];
  const bytes = Buffer.from('h\u00e9llo\n\nlast\n');
  for await (const line of textLines([bytes.subarray(0, 2), bytes.subarray(2, 8), bytes.subarray(8)])) lines.push(line);
  expect(lines).toEqual(['h\u00e9llo', '', 'last']);
});

test('a patch is paged by diff line across its hunks, and a page always takes at least one line', () => {
  const page = (startLine: number, maxLines: number, maxBytes = 1000) => {
    const collector = patchPage('a.txt', startLine, { maxLines, maxBytes });
    for (const line of PATCH.split('\n')) if (!collector.push(line)) break;
    const { hunks, nextLine } = collector.result();
    return { lines: hunks.flatMap((hunk) => hunk.lines), nextLine };
  };
  const all = parsed(ROOMY).files[0]!.hunks.flatMap((hunk) => hunk.lines);
  expect(page(1, 100)).toEqual({ lines: all, nextLine: undefined });
  expect(page(1, 2)).toEqual({ lines: all.slice(0, 2), nextLine: 3 });
  expect(page(3, 100)).toEqual({ lines: all.slice(2), nextLine: undefined });
  expect(page(2, 100, 1)).toEqual({ lines: all.slice(1, 2), nextLine: 3 });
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

test('only text files with lines that fit the line bound are worth a patch; a copy names no old path', () => {
  const { changes } = listChanges({ numstat: '3\t0\ta\0-\t-\tb.bin\0' + '0\t0\tc\0' + '1\t0\t\0src\0dup\0', nameStatus: 'M\0a\0M\0b.bin\0A\0c\0C075\0src\0dup\0' });
  expect(changes.map((change) => [change.path, change.oldPath, wantsPatch(change, 2)])).toEqual([['a', null, false], ['b.bin', null, false], ['c', null, false], ['dup', null, true]]);
  expect(changes.filter((change) => wantsPatch(change, 3)).map((change) => change.path)).toEqual(['a', 'dup']);
});
});
