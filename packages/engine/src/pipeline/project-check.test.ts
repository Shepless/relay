import type { ProjectCheck } from '@relay-v3/contract';
import { BlobStore, writeProjectChecks } from '@relay-v3/storage';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { commit, tempRepo } from '../git/fixture';
import type { Leased } from './containment';
import { testProject } from './fixture';
import { checkRepository, parallelOf, readParallelChecks, resolveCheckCwd, runChecks, setParallelChecks } from './project-check';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const folder = (name: string): string => {
  mkdirSync(join(repo.repo, name), { recursive: true });
  return join(repo.repo, name);
};

test('a check folder must exist inside the repository: missing, a file, and a symlink leaving it are refused, one staying inside is followed', () => {
  folder('game');
  writeFileSync(join(repo.repo, 'file.txt'), 'x');
  symlinkSync(repo.root, join(repo.repo, 'escape'));
  symlinkSync(join(repo.repo, 'game'), join(repo.repo, 'alias'));
  expect(resolveCheckCwd(repo.repo, '.')).toEqual({ ok: true, dir: repo.repo, root: repo.repo });
  expect(resolveCheckCwd(repo.repo, 'game')).toMatchObject({ ok: true });
  expect(resolveCheckCwd(repo.repo, 'alias')).toMatchObject({ ok: true });
  expect(resolveCheckCwd(repo.repo, 'nowhere')).toEqual({ ok: false, reason: 'Check folder "nowhere" does not exist' });
  expect(resolveCheckCwd(repo.repo, 'file.txt')).toEqual({ ok: false, reason: 'Check folder "file.txt" is not a folder' });
  expect(resolveCheckCwd(repo.repo, 'escape')).toEqual({ ok: false, reason: 'Check folder "escape" resolves outside the repository' });
});

test('a folder named like a parent hop is inside the repository, and a path through a file or a symlink loop is refused, not thrown', () => {
  folder('..cache');
  writeFileSync(join(repo.repo, 'file.txt'), 'x');
  symlinkSync('loop', join(repo.repo, 'loop'));
  expect(resolveCheckCwd(repo.repo, '..cache')).toMatchObject({ ok: true });
  expect(resolveCheckCwd(repo.repo, 'file.txt/sub')).toMatchObject({ ok: false });
  expect(resolveCheckCwd(repo.repo, 'loop/sub')).toMatchObject({ ok: false });
});

test('a subfolder check finds the hoisted node_modules when the repository is reached through a symlink', async () => {
  folder('game');
  mkdirSync(join(repo.repo, 'node_modules'));
  writeFileSync(join(repo.repo, 'game', 'package.json'), '{}');
  const link = join(repo.root, 'linked');
  symlinkSync(repo.repo, link);

  const ran = await runChecks({ checks: [{ cwd: 'game', command: 'true' }], rootDir: link });

  expect(ran.map(({ result }) => result.classification)).toEqual(['passed']);
});

test('checks run in order, each in its own folder (spaces and shell metacharacters included), and a failure never hides the next; the lease wait is kept once', async () => {
  folder('ticket fetcher');
  folder('a;b');
  const checks: ProjectCheck[] = [
    { cwd: 'ticket fetcher', command: 'pwd > ran.txt; exit 1' },
    { cwd: 'a;b', command: 'pwd > ran.txt' },
    { cwd: '.', command: 'true' },
  ];
  const leases: number[] = [];
  const lease: Leased = (work) => (leases.push(1), work({ leaseId: 'l', budget: undefined, waitMs: 40 }));

  const ran = await runChecks({ checks, rootDir: repo.repo, lease });

  expect(ran.map(({ check, result }) => [check.cwd, result.classification])).toEqual([['ticket fetcher', 'tests_failed'], ['a;b', 'passed'], ['.', 'passed']]);
  expect(ran.map(({ result }) => result.telemetry?.leaseWaitMs)).toEqual([40, 0, 0]);
  expect(leases).toHaveLength(1);
  expect(existsSync(join(repo.repo, 'ticket fetcher', 'ran.txt'))).toBe(true);
  expect(existsSync(join(repo.repo, 'a;b', 'ran.txt'))).toBe(true);
});

test('a folder that is missing or leaves the repository is did_not_run and spawns nothing, and the checks after it still run', async () => {
  symlinkSync(repo.root, join(repo.repo, 'escape'));
  const marker = join(repo.root, 'escaped.txt');
  const ran = await runChecks({
    checks: [{ cwd: 'escape', command: 'touch escaped.txt' }, { cwd: 'nowhere', command: 'true' }, { cwd: '.', command: 'true' }], rootDir: repo.repo,
  });
  expect(ran.map(({ result }) => result.classification)).toEqual(['did_not_run', 'did_not_run', 'passed']);
  expect(existsSync(marker)).toBe(false);
});

test('the checks share one wall-clock budget: once it is spent the next check is timed_out without spawning, and nothing after it runs', async () => {
  let clock = 0;
  const ran = await runChecks({
    checks: [{ cwd: '.', command: 'true' }, { cwd: '.', command: 'touch late.txt' }, { cwd: '.', command: 'true' }],
    rootDir: repo.repo, timeoutMs: 1_000, now: () => (clock += 600),
  });
  expect(ran.map(({ result }) => result.classification)).toEqual(['passed', 'timed_out']);
  expect(existsSync(join(repo.repo, 'late.txt'))).toBe(false);
});

test('a stopped run does not start: every check is did_not_run, never a pass', async () => {
  const stop = new AbortController();
  stop.abort();
  const ran = await runChecks({ checks: [{ cwd: '.', command: 'true' }, { cwd: '.', command: 'true #2' }], rootDir: repo.repo, signal: stop.signal });
  expect(ran.map(({ result }) => result.classification)).toEqual(['did_not_run', 'did_not_run']);
});

/** A project whose `main` is the temp repository, with `checks` configured. */
function projectWith(checks: ProjectCheck[]): { conn: ReturnType<typeof testProject>; blobs: BlobStore } {
  const conn = testProject();
  conn.transaction(() => writeProjectChecks(conn, checks));
  return { conn, blobs: new BlobStore(join(repo.root, 'blobs')) };
}

const runs = (conn: ReturnType<typeof testProject>) => conn.prepare('SELECT id, cwd, command, outcome, dispatch_id AS dispatchId FROM check_runs ORDER BY id').all().map((row) => ({ ...row }));
const baselines = (conn: ReturnType<typeof testProject>) => conn.prepare('SELECT check_run_id AS checkRunId, outcome, failures_json AS failures FROM baselines').all().map((row) => ({ ...row }));

test('the repository check runs every check, keeps one run each and one baseline pointing at the first failing run with every failure', async () => {
  folder('game');
  folder('ticket fetcher');
  const { conn, blobs } = projectWith([
    { cwd: 'game', command: 'echo game ok' }, { cwd: 'ticket fetcher', command: 'echo broken; exit 3' }, { cwd: '.', command: 'exit 4' },
  ]);

  setParallelChecks(conn, false);

  const result = await checkRepository(conn, repo.repo, { blobs });

  expect(runs(conn)).toEqual([
    { id: 1, cwd: 'game', command: 'echo game ok', outcome: 'passed', dispatchId: null },
    { id: 2, cwd: 'ticket fetcher', command: 'echo broken; exit 3', outcome: 'failed', dispatchId: null },
    { id: 3, cwd: '.', command: 'exit 4', outcome: 'failed', dispatchId: null },
  ]);
  expect(baselines(conn)).toEqual([{
    checkRunId: 2, outcome: 'failed',
    failures: JSON.stringify([
      { cwd: 'ticket fetcher', command: 'echo broken; exit 3', checkRunId: 2, exitCode: 3, classification: 'tests_failed' },
      { cwd: '.', command: 'exit 4', checkRunId: 3, exitCode: 4, classification: 'tests_failed' },
    ]),
  }]);
  expect(result).toMatchObject({ passed: false, classification: 'tests_failed', checkRunId: 2 });
  expect(result.runs.map((each) => each.checkRunId)).toEqual([1, 2, 3]);
});

test('every check passing keeps a passed baseline on the last run with no failures, and a second call replaces it for the same commit', async () => {
  folder('game');
  const { conn, blobs } = projectWith([{ cwd: 'game', command: 'true' }, { cwd: '.', command: 'true' }]);
  await checkRepository(conn, repo.repo, { blobs });
  expect(baselines(conn)).toEqual([{ checkRunId: 2, outcome: 'passed', failures: '[]' }]);
  await checkRepository(conn, repo.repo, { blobs });
  expect(baselines(conn)).toEqual([{ checkRunId: 4, outcome: 'passed', failures: '[]' }]);
});

test('a check that could not run, with none failing, leaves the baseline as it was; a failing one beside it is still told', async () => {
  const { conn, blobs } = projectWith([{ cwd: 'nowhere', command: 'true' }, { cwd: '.', command: 'true' }]);
  expect(await checkRepository(conn, repo.repo, { blobs })).toMatchObject({ passed: false, classification: 'did_not_run' });
  expect(baselines(conn)).toEqual([]);
  expect(runs(conn)).toHaveLength(2);

  conn.transaction(() => writeProjectChecks(conn, [{ cwd: 'nowhere', command: 'true' }, { cwd: '.', command: 'exit 1' }]));
  await checkRepository(conn, repo.repo, { blobs });
  expect(baselines(conn)).toEqual([expect.objectContaining({ outcome: 'failed' })]);
});

test('when main moves while the checks run, the runs are kept but no baseline is, and the call rejects', async () => {
  const { conn, blobs } = projectWith([{ cwd: '.', command: 'true' }]);
  const moved = checkRepository(conn, repo.repo, { blobs, lease: async (work) => { const done = await work({ leaseId: null, budget: undefined, waitMs: 0 }); commit(repo.repo, { 'b.txt': 'b' }); return done; } });
  await expect(moved).rejects.toThrow('Main moved while the tests ran');
  expect(runs(conn)).toHaveLength(1);
  expect(baselines(conn)).toEqual([]);
});

test('a stopped repository check records nothing, and one with no checks refuses', async () => {
  const { conn, blobs } = projectWith([{ cwd: '.', command: 'true' }]);
  const stop = new AbortController();
  stop.abort();
  await expect(checkRepository(conn, repo.repo, { blobs, signal: stop.signal })).rejects.toThrow('The check was stopped before it finished');
  expect(runs(conn)).toEqual([]);
  conn.transaction(() => writeProjectChecks(conn, []));
  await expect(checkRepository(conn, repo.repo, { blobs })).rejects.toThrow('no check command');
});

/** Passes only if the other folder's check is running at the same time: each announces itself and waits for its peer. */
const meets = (me: string, peer: string): string => `touch ../${me}.up; until [ -f ../${peer}.up ]; do sleep 0.01; done`;
const budgeted: Leased = (work) => work({ leaseId: 'l', budget: { cpuCores: 4, cpuSet: '0-3', nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' }, waitMs: 40 });

test('root checks run first, then folders run side by side on their share of the processors, each folder in order', async () => {
  folder('a');
  folder('b');
  const parallel = { onCollision: () => { throw new Error('nothing collided'); } };

  const ran = await runChecks({
    checks: [
      { cwd: 'a', command: `test -f ../root.done && ${meets('a', 'b')} && echo $RELAY_CPU_BUDGET > cpus && touch first` },
      { cwd: 'b', command: `${meets('b', 'a')} && echo $RELAY_CPU_BUDGET > cpus` },
      { cwd: 'a', command: 'test -f first' },
      { cwd: '.', command: 'touch root.done' },
    ],
    rootDir: repo.repo, lease: budgeted, parallel, timeoutMs: 20_000,
  });

  expect(ran.map(({ check, result }) => [check.cwd, result.classification])).toEqual([['a', 'passed'], ['b', 'passed'], ['a', 'passed'], ['.', 'passed']]);
  expect(['a', 'b'].map((name) => readFileSync(join(repo.repo, name, 'cpus'), 'utf8').trim())).toEqual(['2', '2']);
  expect(ran.map(({ result }) => result.telemetry?.leaseWaitMs)).toEqual([0, 0, 0, 40]);
});

test('a failing root check stops the run before any folder starts', async () => {
  folder('a');
  folder('b');
  const ran = await runChecks({
    checks: [{ cwd: 'a', command: 'touch ran' }, { cwd: '.', command: 'exit 1' }, { cwd: 'b', command: 'touch ran' }],
    rootDir: repo.repo, parallel: { onCollision: () => {} },
  });
  expect(ran.map(({ check }) => check.cwd)).toEqual(['.']);
  expect(existsSync(join(repo.repo, 'a', 'ran'))).toBe(false);
});

test('a folder that fails beside others and passes alone counts one collision; only the second such run goes back to one at a time', async () => {
  folder('a');
  folder('b');
  const { conn } = projectWith([]);
  const flaky = 'test -f flaked || { touch flaked; exit 1; }';
  const run = () => runChecks({ checks: [{ cwd: 'a', command: flaky }, { cwd: 'b', command: 'echo x >> runs' }], rootDir: repo.repo, parallel: parallelOf(conn) });

  expect((await run()).map(({ result }) => result.classification)).toEqual(['passed', 'passed']);
  expect(readParallelChecks(conn)).toEqual({ enabled: true, collisions: 1 });
  expect(readFileSync(join(repo.repo, 'b', 'runs'), 'utf8')).toBe('x\n');

  rmSync(join(repo.repo, 'a', 'flaked'));
  await run();
  expect(readParallelChecks(conn)).toEqual({ enabled: false, collisions: 2 });
  expect(parallelOf(conn)).toBeUndefined();

  setParallelChecks(conn, true);
  expect(readParallelChecks(conn)).toEqual({ enabled: true, collisions: 0 });
});

test('a folder that also fails alone is a real failure, not a collision', async () => {
  folder('a');
  folder('b');
  let collisions = 0;
  const ran = await runChecks({
    checks: [{ cwd: 'a', command: 'echo x >> runs; exit 1' }, { cwd: 'b', command: 'true' }], rootDir: repo.repo, parallel: { onCollision: () => (collisions += 1) },
  });
  expect(ran.map(({ result }) => result.classification)).toEqual(['tests_failed', 'passed']);
  expect(readFileSync(join(repo.repo, 'a', 'runs'), 'utf8')).toBe('x\nx\n');
  expect(collisions).toBe(0);
});
