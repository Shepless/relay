import type { ProjectCheck } from '@relay-v3/contract';
import { BlobStore, writeProjectChecks, OwnersStore } from '@relay-v3/storage';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi, describe } from 'vitest';
import { commit, sh, tempRepo } from '../_helpers/git';
import type { Leased } from '../../src/pipeline/containment';
import { TargetBranchRef } from '../../src/git/target-branch';
import { latestBaseline } from '../../src/views/baseline';
import { TriggerEngine } from '../../src/pipeline/triggers';
import { testProject, workflow } from '../_helpers/pipeline';
import { resolveCheckCwd, runChecks } from '../../src/execution/check-execution';
import { checkGuardrails, checkRepository, parallelOf, readParallelChecks, setParallelChecks } from '../../src/pipeline/project-check';
import { runCommand } from '../../src/pipeline/run-command';
import { scheduler } from 'node:timers/promises';

// Every command really runs; the spy shows what each was given and lets a test act when one has ended.
vi.mock('../../src/pipeline/run-command', async (original) => {
  const real = await original<typeof import('../../src/pipeline/run-command')>();
  return { ...real, runCommand: vi.fn(real.runCommand) };
});

/** Runs `work`, calling `ended` with each command as its run is answered. */
async function watching<T>(ended: (command: string) => void, work: () => Promise<T>): Promise<T> {
  const real = vi.mocked(runCommand).getMockImplementation()!;
  vi.mocked(runCommand).mockImplementation(async (options) => {
    const result = await real(options);
    ended(options.command);
    return result;
  });
  try {
    return await work();
  } finally {
    vi.mocked(runCommand).mockImplementation(real);
  }
}

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => {
  repo = tempRepo();
  vi.mocked(runCommand).mockClear();
});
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
  folder('tools');
  const { conn, blobs } = projectWith([
    { cwd: 'game', command: 'echo game ok' }, { cwd: 'ticket fetcher', command: 'echo broken; exit 3' }, { cwd: 'tools', command: 'exit 4' },
  ]);

  const result = await checkRepository(conn, repo.repo, { blobs });

  expect(runs(conn)).toEqual([
    { id: 1, cwd: 'game', command: 'echo game ok', outcome: 'passed', dispatchId: null },
    { id: 2, cwd: 'ticket fetcher', command: 'echo broken; exit 3', outcome: 'failed', dispatchId: null },
    { id: 3, cwd: 'tools', command: 'exit 4', outcome: 'failed', dispatchId: null },
  ]);
  expect(baselines(conn)).toEqual([{
    checkRunId: 2, outcome: 'failed',
    failures: JSON.stringify([
      { cwd: 'ticket fetcher', command: 'echo broken; exit 3', checkRunId: 2, exitCode: 3, classification: 'tests_failed' },
      { cwd: 'tools', command: 'exit 4', checkRunId: 3, exitCode: 4, classification: 'tests_failed' },
    ]),
  }]);
  expect(result).toMatchObject({ passed: false, classification: 'tests_failed', checkRunId: 2 });
  expect(result.runs.map((each) => each.checkRunId)).toEqual([1, 2, 3]);
});

const facts = (conn: ReturnType<typeof testProject>) => conn.prepare(
  `SELECT kind, payload_json AS payload, destination FROM domain_events LEFT JOIN event_deliveries USING(event_id)
   WHERE kind IN ('baseline.failed', 'baseline.passed') ORDER BY sequence`,
).all().map(row => ({ ...row, payload: JSON.parse(String(row.payload)) }));

test('monotonic-baseline-selector: passing A after failures on A and B clears the latest failure even at the same time', async () => {
  folder('game');
  const { conn, blobs } = projectWith([{ cwd: 'game', command: 'exit 3' }]);
  const triggers = new TriggerEngine({ conn, readBlob: () => '', workflows: () => [workflow('research')], playbooks: {
    runTriggered: () => { throw new Error('A check must only enqueue the trigger'); },
  } });
  const { triggerId } = triggers.save({ eventKind: 'baseline_failed', workflowSlug: 'research', objective: 'Investigate' });
  const check = () => checkRepository(conn, repo.repo, { blobs, now: () => 42 });
  sh(repo.repo, 'checkout', '-q', '-b', 'stable');
  new TargetBranchRef(conn).set('stable');
  const a = sh(repo.repo, 'rev-parse', 'HEAD');
  await check();
  const b = commit(repo.repo, { 'b.txt': 'b' });
  await check();
  expect(latestBaseline(conn)).toEqual({ commitId: b, outcome: 'failed', at: 42 });

  sh(repo.repo, 'reset', '--keep', a);
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: 'game', command: 'true' }, { cwd: '.', command: 'true' }]));
  await check();
  expect(latestBaseline(conn)).toEqual({ commitId: a, outcome: 'passed', at: 42 });
  expect(baselines(conn)).toHaveLength(2);
  expect(baselines(conn)).toContainEqual({ checkRunId: 4, outcome: 'passed', failures: '[]' });
  expect(facts(conn)).toEqual([
    ...[a, b].map(commit => ({ kind: 'baseline.failed', payload: { commit, command: 'game: exit 3', exitCode: 3 }, destination: triggerId })),
    { kind: 'baseline.passed', payload: { commit: a, command: 'true', exitCode: 0 }, destination: null },
  ]);
});

test('moving HEAD rejects and changing the target or checking another branch keeps only run history', async () => {
  const { conn, blobs } = projectWith([{ cwd: '.', command: 'exit 1' }]);
  const moved = checkRepository(conn, repo.repo, { blobs, lease: async (work) => { const done = await work({ leaseId: null, budget: undefined, waitMs: 0 }); commit(repo.repo, { 'b.txt': 'b' }); return done; } });
  await expect(moved).rejects.toThrow('Main moved while the tests ran');
  const target = new TargetBranchRef(conn);
  sh(repo.repo, 'branch', 'release');
  await checkRepository(conn, repo.repo, { blobs, lease: async work => {
    const done = await work({ leaseId: null, budget: undefined, waitMs: 0 });
    target.set('release');
    return done;
  } });
  // Same commit, wrong checkout for the whole run.
  await checkRepository(conn, repo.repo, { blobs });
  expect(runs(conn)).toHaveLength(3);
  expect(facts(conn)).toEqual([]);
  expect(baselines(conn)).toEqual([]);
});

test('a stopped check records nothing and guardrails still run without project commands', async () => {
  const { conn, blobs } = projectWith([{ cwd: '.', command: 'true' }]);
  const stop = new AbortController();
  stop.abort();
  await expect(checkRepository(conn, repo.repo, { blobs, signal: stop.signal })).rejects.toThrow('The check was stopped before it finished');
  const late = new AbortController();
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: 'exit 1' }]));
  await expect(watching(() => late.abort(), () => checkRepository(conn, repo.repo, { blobs, signal: late.signal })))
    .rejects.toThrow('The check was stopped before it finished');
  expect(runs(conn)).toEqual([]);
  expect(facts(conn)).toEqual([]);
  conn.transaction(() => writeProjectChecks(conn, []));
  const initial = sh(repo.repo, 'rev-parse', 'HEAD');
  const from = commit(repo.repo, { 'migrations/001.sql': 'original' });
  const to = commit(repo.repo, { 'migrations/001.sql': 'edited' });
  const candidate = { from, to, materialized: true, signal: new AbortController().signal };
  expect(await checkGuardrails(conn, repo.repo, candidate)).toMatchObject({
    passed: false, failureKind: 'tests_failed', findings: [{ rule: 'migration', path: 'migrations/001.sql' }],
  });
  expect(await checkGuardrails(conn, repo.repo, { ...candidate, from: initial })).toMatchObject({ passed: true });
  await expect(checkRepository(conn, repo.repo, { blobs })).rejects.toThrow('no check command');
  expect(baselines(conn)).toEqual([]);
  expect(runs(conn)).toEqual([]);
  expect(facts(conn)).toEqual([]);
});

/** Passes only if the other folder's check is running at the same time: each announces itself and waits for its peer. */
const meets = (me: string, peer: string): string => `touch ../${me}.up; until [ -f ../${peer}.up ]; do sleep 0.01; done`;
const budgeted: Leased = (work) => work({ leaseId: 'l', budget: { cpuCores: 4, cpuSet: '0-3', nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' }, waitMs: 40 });

const never = () => ({ onCollision: () => { throw new Error('nothing collided'); } });

test('root checks run first, then folders run side by side on their share of the processors, each folder in order', async () => {
  folder('a');
  folder('b');

  const ran = await runChecks({
    checks: [
      { cwd: 'a', command: `test -f ../root.done && ${meets('a', 'b')} && echo $RELAY_CPU_BUDGET > cpus && touch first` },
      { cwd: 'b', command: `${meets('b', 'a')} && echo $RELAY_CPU_BUDGET > cpus` },
      { cwd: 'a', command: 'test -f first' },
      { cwd: '.', command: 'touch root.done' },
    ],
    rootDir: repo.repo, lease: budgeted, parallel: never, timeoutMs: 20_000,
  });

  expect(ran.map(({ check, result }) => [check.cwd, result.classification])).toEqual([['a', 'passed'], ['b', 'passed'], ['a', 'passed'], ['.', 'passed']]);
  expect(['a', 'b'].map((name) => readFileSync(join(repo.repo, name, 'cpus'), 'utf8').trim())).toEqual(['2', '2']);
  expect(ran.map(({ result }) => result.telemetry?.leaseWaitMs)).toEqual([0, 0, 0, 40]);
});

const A: ProjectCheck = { cwd: 'a', command: 'touch ran' };
const B: ProjectCheck = { cwd: 'b', command: 'touch ran' };
const BROKEN: ProjectCheck = { cwd: '.', command: 'exit 1' };
test.each([
    ['side by side', [A, BROKEN, B], undefined, never],
  ])('a failing root check stops the run before any folder starts: %s', async (_, checks, lease, parallel) => {
  folder('a');
  folder('b');
  const ran = await runChecks({ checks, rootDir: repo.repo, lease, parallel });
  expect(ran.map(({ check }) => check.cwd)).toEqual(['.']);
  expect(vi.mocked(runCommand)).toHaveBeenCalledTimes(1);
});

/** Fails beside `b` the first time (once both are running) and passes ever after. */
const FLAKY = `test -f flaked || { ${meets('a', 'b')}; touch flaked; echo first failure; exit 1; }`;
const COLLIDING: ProjectCheck[] = [{ cwd: 'a', command: FLAKY }, { cwd: 'b', command: `echo x >> runs; ${meets('b', 'a')}` }];
const flakeAgain = () => ['a/flaked', 'a.up', 'b.up'].forEach((file) => rmSync(join(repo.repo, file), { force: true }));

test('a folder that fails beside another and passes alone still fails, counting one collision; only the second such run goes back to one at a time', async () => {
  folder('a');
  folder('b');
  const { conn } = projectWith([]);
  const logDir = join(repo.root, 'logs');
  const run = () => runChecks({ checks: COLLIDING, rootDir: repo.repo, parallel: parallelOf(conn), logDir, timeoutMs: 20_000 });

  const ran = await run();
  expect(ran.map(({ result }) => [result.classification, result.exitCode])).toEqual([['tests_failed', 1], ['passed', 0]]);
  expect(ran[0]?.result.output).toContain('first failure');
  expect(readFileSync(ran[0]!.result.logPath!, 'utf8')).toContain('first failure');
  expect(vi.mocked(runCommand).mock.calls.map(([{ logPath }]) => logPath)).toEqual(['check-0.log', 'check-1.log', 'check-0-alone.log'].map((name) => join(logDir, name)));
  expect(readParallelChecks(conn)).toEqual({ enabled: true, collisions: 1 });
  expect(readFileSync(join(repo.repo, 'b', 'runs'), 'utf8')).toBe('x\n');

  flakeAgain();
  await run();
  expect(readParallelChecks(conn)).toEqual({ enabled: false, collisions: 2 });
  expect(parallelOf(conn)()).toBeUndefined();

  setParallelChecks(conn, true);
  expect(readParallelChecks(conn)).toEqual({ enabled: true, collisions: 0 });
});

describe('guard-service', () => {
test('guard-service-entry reports pinned violations and checks the checkout only for the materialized candidate', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  const conn = testProject();
  onTestFinished(cleanup);
  onTestFinished(() => conn.db.close());
  const from = commit(repo, { 'src/db/store': '' });
  const to = commit(repo, { 'client': '\nconnect(db)' });
  const owner = { id: 'db', job: 'Storage', paths: ['src/db/store'], protectedPatterns: ['connect('], pureRoots: [] };
  new OwnersStore(conn).saveApproved(0, from, [owner], new Map([['db', new Map([['connect(', 0]])]]));
  renameSync(join(repo, 'src'), join(repo, 'moved'));
  symlinkSync('moved', join(repo, 'src'));
  const candidate = { from, to, signal: new AbortController().signal, now: () => Date.UTC(2028, 1, 29) };
  const result = await checkGuardrails(conn, repo, { ...candidate, materialized: false });
  expect(result).toMatchObject({
    passed: false, failureKind: 'tests_failed', basis: { from, to, ownerRev: 1, utcDay: '2028-02-29' },
    findings: [{ rule: 'outside', path: 'client', line: 2, pattern: 'connect(', paths: owner.paths }],
    summary: expect.stringMatching(/outside.*client:2.*Storage.*src\/db\/store/),
  });
  expect(await checkGuardrails(conn, repo, { ...candidate, materialized: true })).toMatchObject({
    findings: [{ rule: 'owner', path: 'src/db/store' }, { rule: 'outside' }],
  });
});

test('guard-service-entry refuses incomplete evidence and deadlines but propagates interruption', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  const conn = testProject();
  onTestFinished(cleanup);
  onTestFinished(() => conn.db.close());
  const from = sh(repo, 'rev-parse', 'HEAD');
  const controller = new AbortController();
  const candidate = { from, to: from, signal: controller.signal, materialized: true };
  const incomplete = { passed: false, failureKind: 'did_not_run' };
  expect(await checkGuardrails(conn, repo, { ...candidate, to: 'HEAD' })).toMatchObject(incomplete);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const silent = checkGuardrails(conn, repo, candidate);
  vi.advanceTimersByTime(60_000);
  expect(await silent).toMatchObject({ ...incomplete, summary: expect.stringContaining('Timed out') });
  const changed = { ...candidate, to: commit(repo, { one: 'first', two: 'second' }) };
  const betweenFiles = vi.spyOn(scheduler, 'yield');
  onTestFinished(() => betweenFiles.mockRestore());
  betweenFiles.mockImplementationOnce(async () => void vi.advanceTimersByTime(60_000));
  expect(await checkGuardrails(conn, repo, changed)).toMatchObject({ ...incomplete, summary: expect.stringContaining('Timed out') });

  betweenFiles.mockImplementationOnce(async () => controller.abort(new Error('Stopped during comparison')));
  await expect(checkGuardrails(conn, repo, changed)).rejects.toThrow('Stopped during comparison');

  const setup = new AbortController();
  const pending = checkGuardrails(conn, repo, { ...candidate, signal: setup.signal });
  setup.abort(new Error('Stopped'));
  await expect(pending).rejects.toBe(setup.signal.reason);
});

});

test('a stopped run does not start: it is did_not_run, never a pass', async () => {
  const stop = new AbortController();
  stop.abort();
  const ran = await runChecks({ checks: [{ cwd: '.', command: 'true' }, { cwd: '.', command: 'true #2' }], rootDir: repo.repo, signal: stop.signal });
  expect(ran.map(({ result }) => result.classification)).toEqual(['did_not_run']);
});

test('a folder that also fails alone is a real failure, not a collision', async () => {
  folder('a');
  folder('b');
  const ran = await runChecks({
    checks: [{ cwd: 'a', command: `echo x >> runs; ${meets('a', 'b')}; exit 1` }, { cwd: 'b', command: meets('b', 'a') }], rootDir: repo.repo, parallel: never, timeoutMs: 20_000,
  });
  expect(ran.map(({ result }) => result.classification)).toEqual(['tests_failed', 'passed']);
  expect(readFileSync(join(repo.repo, 'a', 'runs'), 'utf8')).toBe('x\nx\n');
});
