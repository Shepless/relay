// The shared command runner: process-group teardown, outcome classification, vitest counts and the production env.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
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

  test('long output keeps its head and its tail', async () => {
    const result = await runCommand({ command: 'echo FIRST-ERROR; seq 1 20000; echo LAST-LINE; exit 1', cwd: dir });
    expect(result.output).toContain('FIRST-ERROR');
    expect(result.output).toContain('characters cut');
    expect(result.outputTail.endsWith('LAST-LINE\n')).toBe(true);
    expect(result.outputTail).not.toContain('FIRST-ERROR');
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

describe('confined under Landlock (`confine`)', () => {
  /** A stand-in helper: saves the config it reads from fd 3, then runs the command after `exec --config-fd 3 --`. */
  function fakeHelper(): { helper: string; seen: string } {
    const helper = join(dir, 'relay-sandbox');
    const seen = join(dir, 'seen');
    writeFileSync(helper, `#!/bin/sh\ncat <&3 > '${seen}'\nshift 4\nexec "$@"\n`, { mode: 0o755 });
    return { helper, seen };
  }

  test('the command runs through the helper with its config on fd 3, a scratch HOME, TMPDIR and npm cache of its own, removed after', async () => {
    const { helper, seen } = fakeHelper();
    const asked: { cwd: string; scratch: readonly string[] }[] = [];
    const result = await runCommand({
      command: 'echo "home=$HOME"; echo "tmp=$TMPDIR"; echo "npm=$npm_config_cache"; echo "xdg=$XDG_CACHE_HOME"; test -d "$HOME" && test -d "$TMPDIR" && echo ok',
      cwd: dir,
      confine: (cwd, scratch) => {
        asked.push({ cwd, scratch });
        return { helper, config: { readOnly: ['/'], readWrite: [cwd, ...scratch, '/dev/null'] } };
      },
    });
    expect(result.classification).toBe('passed');
    expect(asked).toHaveLength(1);
    const [scratch] = asked[0]!.scratch;
    expect(asked[0]!.cwd).toBe(dir);
    expect(result.output).toContain(`home=${scratch}/home`);
    expect(result.output).toContain(`tmp=${scratch}/tmp`);
    expect(result.output).toContain(`npm=${scratch}/cache/npm`);
    expect(result.output).toContain(`xdg=${scratch}/cache`);
    expect(result.output).toContain('ok');
    // the helper's NUL-delimited config, with the worktree and the scratch folder writable
    expect(readFileSync(seen, 'utf8').split('\0')).toEqual(['relay-sandbox/1', 'ro', '/', 'rw', dir, 'rw', scratch, 'rw', '/dev/null', '']);
    expect(existsSync(scratch!)).toBe(false);
  });

  test('no confinement (null) runs the bare shell; exit 125 is did_not_run only when relay-sandbox reports a setup failure, else tests_failed', async () => {
    const plain = await runCommand({ command: 'echo "tmp=${TMPDIR:-unset}"', cwd: dir, env: { TMPDIR: '' }, confine: () => null });
    expect(plain.classification).toBe('passed');
    expect(plain.output).toContain('tmp=unset');
    const broken = join(dir, 'broken-helper');
    writeFileSync(broken, '#!/bin/sh\necho "relay-sandbox: cannot set up" >&2\nexit 125\n', { mode: 0o755 });
    const failed = await runCommand({ command: 'true', cwd: dir, confine: () => ({ helper: broken, config: { readOnly: ['/'], readWrite: [] } }) });
    expect(failed.classification).toBe('did_not_run');

    const { helper } = fakeHelper();
    const own125 = await runCommand({
      command: 'echo "suite skipped with 125" >&2; exit 125',
      cwd: dir,
      confine: (cwd, scratch) => ({ helper, config: { readOnly: ['/'], readWrite: [cwd, ...scratch] } }),
    });
    expect(own125).toMatchObject({ classification: 'tests_failed', passed: false, exitCode: 125 });
  });

  test('confinement sits inside M43 containment: taskset/nice wrap the helper, never the other way round', async () => {
    const { helper } = fakeHelper();
    const seenArgs = join(dir, 'args');
    const wrapper = join(dir, 'nice');
    writeFileSync(wrapper, `#!/bin/sh\nprintf '%s ' "$@" > '${seenArgs}'\nshift 3\nexec "$@"\n`, { mode: 0o755 });
    const result = await runCommand({
      command: 'true', cwd: dir, budget: { nice: 10 } as never,
      containment: { env: {}, platform: 'linux', resolve: (name) => (name === 'nice' ? wrapper : null), allowedCpus: () => null },
      confine: () => ({ helper, config: { readOnly: ['/'], readWrite: [dir] } }),
    });
    expect(result.classification).toBe('passed');
    expect(readFileSync(seenArgs, 'utf8').trim()).toBe(`-n 10 -- ${helper} exec --config-fd 3 -- sh -c true`);
  });
});
