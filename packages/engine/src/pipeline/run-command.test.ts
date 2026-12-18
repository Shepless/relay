// The shared command runner: process-group teardown, outcome classification, vitest counts and the production env.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Leased } from './containment';
import { runCheck } from './project-check';
import { runCommand } from './run-command';
import { VITEST_FAILED } from './run-command.fixture';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-command-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** A process is gone when /proc no longer has it or it is a zombie waiting to be reaped. */
function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

/** Verbatim vitest 3.2.7 summaries, captured from real runs (the coloured one with FORCE_COLOR=1). */
const VITEST_FAILED_COLOUR = '\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m1 failed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[1m\u001b[32m2 passed\u001b[39m\u001b[22m\u001b[90m (3)\u001b[39m\n';
const VITEST_PASSED = ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n';

/** A command that prints `text` verbatim and exits `code`. */
function prints(text: string, code: number): string {
  const file = join(dir, `out-${code}-${text.length}.txt`);
  writeFileSync(file, text);
  return `cat '${file}'; exit ${code}`;
}

describe('process group', () => {
  test('aborting kills the whole group, background children included', async () => {
    const controller = new AbortController();
    let background = 0;
    const result = await runCommand({
      command: "sh -c 'sleep 30 & echo $!; wait'; sleep 30",
      cwd: dir,
      signal: controller.signal,
      onOutput: (chunk) => {
        if (background === 0) background = Number(chunk.trim());
        controller.abort();
      },
    });
    expect(background).toBeGreaterThan(0);
    expect(result.classification).toBe('did_not_run');
    expect(result.passed).toBe(false);
    expect(alive(background)).toBe(false);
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

describe('environment', () => {
  test('NODE_ENV=production is stripped unless the caller sets it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const command = 'printf %s "${NODE_ENV-unset}"';
    expect((await runCommand({ command, cwd: dir })).output).toBe('unset');
    expect((await runCommand({ command, cwd: dir, env: { NODE_ENV: 'production' } })).output).toBe('production');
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
