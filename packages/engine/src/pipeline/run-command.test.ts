// The shared command runner: process-group teardown, outcome classification, vitest counts and the production env.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Leased } from './containment';
import { runCheck } from '../execution/check-execution';
import { canEnforce, testBox } from '../sandbox/box.fixture';
import { processState } from './process-state.fixture';
import { runCommand } from './run-command';
import { CARGO_FAILED, GO_FAILED, NO_ENVIRONMENT, PYTEST_FAILED, PYTEST_NO_MODULE, TAP_FAILED, VITEST_FAILED, VITEST_REPORT } from './run-command.fixture';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-command-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Verbatim vitest 3.2.7 summaries, captured from real runs (the coloured one with FORCE_COLOR=1). */
const VITEST_FAILED_COLOUR = '\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m1 failed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[1m\u001b[32m2 passed\u001b[39m\u001b[22m\u001b[90m (3)\u001b[39m\n';
const VITEST_PASSED = ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n';

/** A command that prints `text` verbatim and exits `code`. */
let printed = 0;
function prints(text: string, code: number): string {
  const file = join(dir, `out-${(printed += 1)}.txt`);
  writeFileSync(file, text);
  return `cat '${file}'; exit ${code}`;
}

describe('process group', () => {
  test('aborting kills the whole group, background children included', async () => {
    const controller = new AbortController();
    let background = 0;
    let before = '';
    const result = await runCommand({
      command: "sh -c 'sleep 30 & echo $!; wait'; sleep 30",
      cwd: dir,
      signal: controller.signal,
      onOutput: (chunk) => {
        if (background === 0) {
          background = Number(chunk.trim());
          before = processState(background);
        }
        controller.abort();
      },
    });
    expect(before).toBe('live');
    expect(result.classification).toBe('did_not_run');
    expect(result.passed).toBe(false);
    // the signal reaches the whole group at once, but a macOS process may take a moment to leave the table
    await vi.waitFor(() => expect(processState(background)).not.toBe('live'));
  });
});

describe('classification', () => {
  test.each([
    ['exit 127 (missing command)', 'missing-tool-xyz .', 127],
    ['`not found` output', 'sh -c "eslint-missing-xyz ." || exit 1', 1],
    ['ERR_MODULE_NOT_FOUND', `node --input-type=module -e "import 'no-such-package-xyz'"`, 1],
  ])('%s is did_not_run', async (_name, command, exitCode) => {
    const result = await runCommand({ command, cwd: dir });
    expect(result).toMatchObject({ classification: 'did_not_run', passed: false, exitCode });
  });

  test.each([
    ['an ESM relative import', `node --input-type=module -e "import './missing-xyz.js'"`],
    ['a CommonJS relative require', `node -e "require('./missing-xyz')"`],
  ])('%s of missing own code is tests_failed', async (_name, command) => {
    const result = await runCommand({ command, cwd: dir });
    expect(result.output).toMatch(/Cannot find module/);
    expect(result).toMatchObject({ classification: 'tests_failed', exitCode: 1 });
  });

  test('a missing install is did_not_run and the command never starts', async () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    const result = await runCommand({ command: 'touch ran', cwd: dir, checkDeps: true });
    expect(result.classification).toBe('did_not_run');
    expect(existsSync(join(dir, 'ran'))).toBe(false);

    mkdirSync(join(dir, 'node_modules'));
    expect((await runCommand({ command: 'touch ran', cwd: dir, checkDeps: true })).classification).toBe('passed');
  });

  test('a hoisted workspace install in an ancestor counts only up to repoRoot', async () => {
    const pkg = join(dir, 'repo', 'packages', 'app');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{}');
    const check = (repoRoot: string) => runCommand({ command: 'touch ran', cwd: pkg, checkDeps: true, repoRoot }).then((result) => result.classification);

    mkdirSync(join(dir, 'node_modules')); // above repoRoot: never counted
    expect(await check(join(dir, 'repo'))).toBe('did_not_run');

    mkdirSync(join(dir, 'repo', 'node_modules'));
    expect(await check(join(dir, 'repo'))).toBe('passed');
    expect(await check(join(dir, 'repo', 'packages'))).toBe('did_not_run'); // the hoisted folder is above this root
  });

  test('a monorepo check without a root install still runs: in a subfolder it switches to, or one with its own install', async () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    mkdirSync(join(dir, 'app'));
    expect((await runCommand({ command: 'cd app && touch ran', cwd: dir, checkDeps: true })).classification).toBe('passed');
    expect((await runCommand({ command: ' cd app && touch ran-padded', cwd: dir, checkDeps: true })).classification).toBe('passed');
    expect((await runCommand({ command: 'touch ran-prefix', cwd: dir, checkDeps: true })).classification).toBe('did_not_run');
    expect((await runCommand({ command: 'echo --prefix app', cwd: dir, checkDeps: true })).classification).toBe('passed');

    mkdirSync(join(dir, 'app', 'node_modules'));
    expect((await runCommand({ command: 'touch ran-prefix', cwd: dir, checkDeps: true })).classification).toBe('passed');
    expect([existsSync(join(dir, 'app', 'ran')), existsSync(join(dir, 'ran-prefix'))]).toEqual([true, true]);
  });

  test('a missing folder (spawn ENOENT) is did_not_run', async () => {
    expect((await runCommand({ command: 'true', cwd: join(dir, 'gone') })).classification).toBe('did_not_run');
  });

  test.each([
    ['wall', { timeoutMs: 100 }, 'while :; do echo tick; sleep 0.02; done'],
    ['idle', { idleTimeoutMs: 100 }, 'sleep 30'],
  ])('%s timeout is timed_out', async (_name, limits, command) => {
    const result = await runCommand({ command, cwd: dir, ...limits });
    expect(result).toMatchObject({ classification: 'timed_out', passed: false, exitCode: null, signal: 'SIGTERM' });
  });

  test('vitest failures are tests_failed with their counts; a pass is passed', async () => {
    const failed = await runCommand({ command: prints(VITEST_FAILED, 1), cwd: dir });
    expect(failed).toMatchObject({ classification: 'tests_failed', exitCode: 1, counts: { passed: 2, failed: 1 } });
    const coloured = await runCommand({ command: prints(VITEST_FAILED_COLOUR, 1), cwd: dir });
    expect(coloured.counts).toEqual({ passed: 2, failed: 1 });
    const passed = await runCommand({ command: prints(VITEST_PASSED, 0), cwd: dir });
    expect(passed).toMatchObject({ classification: 'passed', passed: true, exitCode: 0, counts: { passed: 2, failed: 0 } });
  });

  test('output without a vitest summary has null counts, never 0/0', async () => {
    const result = await runCommand({ command: 'echo "src/a.ts(1,1): error TS1005"; exit 2', cwd: dir });
    expect(result).toMatchObject({ classification: 'tests_failed', counts: null });
  });

  test('long output without a failure marker keeps its start and its end', async () => {
    const result = await runCommand({ command: 'echo FIRST-LINE; seq 1 20000; echo LAST-LINE; exit 1', cwd: dir });
    expect(result.output).toContain('FIRST-LINE');
    expect(result.output).toContain('lines omitted');
    expect(result.output.length).toBeLessThanOrEqual(12_000);
    expect(result.outputTail.endsWith('LAST-LINE\n')).toBe(true);
    expect(result.outputTail).not.toContain('FIRST-LINE');
  });

  test('an early failure survives a long passing tail in output', async () => {
    const result = await runCommand({ command: 'echo "FAIL backend > totals"; seq 1 20000; echo LAST-LINE; exit 1', cwd: dir });
    expect(result.output).toContain('FAIL backend > totals');
    expect(result.output.length).toBeLessThanOrEqual(12_000);
    expect(result.outputTail).not.toContain('FAIL backend');
  });
});

describe('failure capture', () => {
  test('verdicts and counts from the middle of a huge mixed log survive noise, and the whole log is kept', async () => {
    const noise = 'Error: expected rejection from negative path\n'.repeat(3_500);
    const logPath = join(dir, 'logs', 'check-0.log');
    const result = await runCommand({ command: prints(`${noise}${PYTEST_FAILED}${noise}${VITEST_REPORT}${noise}${noise}`, 1), cwd: dir, logPath });
    expect(result.classification).toBe('tests_failed');
    expect(result.counts).toEqual({ passed: 2, failed: 2 });
    expect(result.output).toContain('FAILED test_totals.py::test_adds_tax - assert 12 == 13');
    expect(result.output).toContain(' FAIL  a.test.js > adds tax');
    expect(result.output.length).toBeLessThanOrEqual(12_000);
    expect(result.logPath).toBe(logPath);
    expect(readFileSync(logPath, 'utf8')).toContain('FAILED test_totals.py::test_adds_tax');
    expect((await runCommand({ command: 'true', cwd: dir, logPath: join(dir, 'passed.log') })).logPath).toBeNull();
  });

  test.each([['go', GO_FAILED], ['cargo', CARGO_FAILED], ['TAP', TAP_FAILED]])('%s results are counted', async (_name, output) => {
    expect((await runCommand({ command: prints(output, 1), cwd: dir })).counts).toEqual({ passed: 1, failed: 1 });
  });

  test('a failed run whose summaries name no failure has no counts, never 0 failed', async () => {
    expect((await runCommand({ command: prints(VITEST_PASSED, 1), cwd: dir })).counts).toBeNull();
  });
});

describe('missing environment', () => {
  test.each(Object.entries(NO_ENVIRONMENT))('%s is did_not_run', async (_name, output) => {
    expect((await runCommand({ command: prints(output, 1), cwd: dir })).classification).toBe('did_not_run');
  });

  test('a Python import is did_not_run when not installed, and a failure when it is the project\'s own', async () => {
    const command = prints(PYTEST_NO_MODULE, 2);
    expect((await runCommand({ command, cwd: dir })).classification).toBe('did_not_run');
    mkdirSync(join(dir, 'backend', 'nosuchpkg_xyz'), { recursive: true });
    expect((await runCommand({ command, cwd: dir })).classification).toBe('tests_failed');
  });
});

describe('environment', () => {
  test('CI=1 is set unless CI already is', async () => {
    vi.stubEnv('CI', undefined);
    const command = 'printf %s "${CI-unset}"';
    expect((await runCommand({ command, cwd: dir })).output).toBe('1');
    expect((await runCommand({ command, cwd: dir, env: { CI: 'false' } })).output).toBe('false');
  });

  test('NODE_ENV=production is stripped unless the caller sets it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const command = 'printf %s "${NODE_ENV-unset}"';
    expect((await runCommand({ command, cwd: dir })).output).toBe('unset');
    expect((await runCommand({ command, cwd: dir, env: { NODE_ENV: 'production' } })).output).toBe('production');
  });
});

describe('safety box', () => {
  const boxes: string[] = [];
  afterEach(() => boxes.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  const boxed = () => { const box = testBox(dir); boxes.push(box.siteDir); return box; };

  test('a boxed run swaps Home and temp only where the OS enforces, keeps containment caps, and always releases its temp folder', async () => {
    vi.stubEnv('VITEST_MAX_WORKERS', '3'); // inherited, and equal to the cap: still the job's
    vi.stubEnv('MAKEFLAGS', 'DEPLOY_TOKEN=mk'); // an inherited Make assignment: a box drops it before the cap is added
    const enforced = canEnforce();
    const box = boxed();
    // an outer box (Relay checking itself) sets this too: cleared, an unboxed run proves the inner box did not set it
    vi.stubEnv('RELAY_SANDBOX', undefined);
    const budget = { cpuCores: 3, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
    const result = await runCommand({ command: 'printf %s "${RELAY_SANDBOX-unboxed} $VITEST_MAX_WORKERS $MAKEFLAGS"', cwd: dir, budget, sandbox: box });
    expect(result).toMatchObject({ passed: true, output: enforced ? '1 3 -j3' : 'unboxed 3 DEPLOY_TOKEN=mk -j3' });
    expect(existsSync(box.env.TMPDIR!)).toBe(false);
    box.release();
  });

  test('a run the enforced box refused a path is a plain-English did_not_run naming it, never a failure to repair; unboxed it stays a failure', async () => {
    const box = boxed();
    // Relay may change the box's real Home, which the box keeps from its jobs
    const blocked = join(box.siteDir, 'real-home', 'secret.txt');
    const command = `echo "EACCES: permission denied, open '${blocked}'" >&2; exit 1`;
    const denied = await runCommand({ command, cwd: dir, sandbox: box });
    if (canEnforce()) {
      expect(denied.classification).toBe('did_not_run');
      expect(denied.summary).toContain(blocked);
      expect(denied.output).toContain('safety box blocked');
      // an install or setup script failing reports only the tail: the message is kept at its end
      expect(denied.outputTail.slice(-4000)).toContain(`safety box blocked this command from using ${blocked}`);
    } else expect(denied.classification).toBe('tests_failed'); // an unenforced box cannot have refused anything
    expect((await runCommand({ command, cwd: dir })).classification).toBe('tests_failed');
  });

  test('a run that cannot start, is stopped first or lacks its install still releases the box', async () => {
    const stopped = new AbortController();
    stopped.abort();
    writeFileSync(join(dir, 'package.json'), '{}');
    const runs = [{ cwd: join(dir, 'missing') }, { cwd: dir, signal: stopped.signal }, { cwd: dir, checkDeps: true }];
    for (const run of runs) {
      const box = boxed();
      expect((await runCommand({ command: 'true', ...run, sandbox: box })).classification).toBe('did_not_run');
      expect(existsSync(box.env.TMPDIR!)).toBe(false);
    }
    // a launch hook that throws: the started run is killed and its box released before the error is passed on
    const box = boxed();
    let pid: number | undefined;
    const onLaunch = (started: number | undefined) => { pid = started; throw new Error('hook failed'); };
    await expect(runCommand({ command: 'sleep 30', cwd: dir, sandbox: box, onLaunch })).rejects.toThrow('hook failed');
    expect(existsSync(box.env.TMPDIR!)).toBe(false);
    await vi.waitFor(() => expect(processState(pid!)).not.toBe('live'));
  });
});

describe('project check', () => {
  test('runCheck reports the shared runner’s exit and classification', async () => {
    const result = await runCheck('missing-tool-xyz', dir);
    expect(result).toMatchObject({ passed: false, exitCode: 127, classification: 'did_not_run', counts: null });
  });
});

describe('containment and telemetry', () => {
  test('with no budget and no inherited RELAY_CPU_BUDGET, the run gets no hints and its budget and lease wait are unknown', async () => {
    vi.stubEnv('RELAY_CPU_BUDGET', undefined);
    vi.stubEnv('VITEST_MAX_WORKERS', undefined);
    const result = await runCommand({ command: 'printf %s "${VITEST_MAX_WORKERS-unset}"', cwd: dir });
    expect(result.output).toBe('unset');
    expect(result.telemetry).toMatchObject({ leaseWaitMs: null, cpuBudget: null });
  });

  test('a lease budget gives the run its hints and keeps its budget, wait and process-tree use', async () => {
    vi.stubEnv('RELAY_CPU_BUDGET', undefined);
    const budget = { cpuCores: 3, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
    const result = await runCommand({ command: 'printf %s "$VITEST_MAX_WORKERS $GOMAXPROCS"; sleep 0.1', cwd: dir, budget, leaseWaitMs: 40.4 });
    expect(result.output).toBe('3 3');
    expect(result.telemetry).toMatchObject({ leaseWaitMs: 40, cpuBudget: 3 });
    if (process.platform === 'linux') expect(result.telemetry.peakProcs).toBeGreaterThanOrEqual(1);
  });

  test('RELAY_CONTAINMENT=off runs the command as given', async () => {
    vi.stubEnv('RELAY_CONTAINMENT', 'off');
    vi.stubEnv('RELAY_CPU_BUDGET', undefined);
    vi.stubEnv('VITEST_MAX_WORKERS', undefined);
    const budget = { cpuCores: 3, cpuSet: '0', nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } as const;
    const result = await runCommand({ command: 'printf %s "${VITEST_MAX_WORKERS-unset}"', cwd: dir, budget });
    expect(result).toMatchObject({ passed: true, output: 'unset' });
  });

  test('runCheck under a lease runs inside it and keeps its wait and budget', async () => {
    vi.stubEnv('RELAY_CPU_BUDGET', undefined);
    const leased: string[] = [];
    const lease: Leased = (work) => {
      leased.push('held');
      return work({ leaseId: 'test:1', budget: { cpuCores: 2, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' }, waitMs: 5 }).finally(() => leased.push('released'));
    };
    const result = await runCheck('printf %s "$RELAY_CPU_BUDGET"', dir, undefined, lease);
    expect(result).toMatchObject({ passed: true, output: '2', telemetry: { leaseWaitMs: 5, cpuBudget: 2 } });
    expect(leased).toEqual(['held', 'released']);
  });
});
