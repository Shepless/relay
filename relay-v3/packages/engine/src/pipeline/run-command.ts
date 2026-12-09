// The one runner for shell checks: spawns `sh -c <command>` as its own process group, keeps the head and tail of its
// output, reads vitest's pass/fail counts, and says how the run ended — passed, tests failed, the command could not run
// (a missing tool, package or install; a broken import of the project's own code is a failure), or it timed out. Stopping or timing out kills the whole group, so no subshell or
// background process outlives the run. Given a lease's budget, the shell is contained (`containment`: `taskset`, `nice`,
// `ionice`, concurrency hints, `shell: false` wrappers) and its process tree sampled (`proc-metrics`) for `check_runs`.
// Given a `confine` (M42/08), an untrusted worktree command also runs under Landlock (`relay-sandbox exec`, inside the
// M43 wrappers): writable only its worktree, a scratch folder of its own (TMPDIR and caches, removed when it ends) and
// `/dev/null`, so a planted test or install script can never write `~/.relay-v3`, a provider root or `HOME`.
import { spawn } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CommandSandbox } from '../sandbox/launch';
import { encodeSandboxConfig } from '../sandbox/relay-sandbox';
import { checkBudget, contain, type ContainmentEnvironment, type ResourceBudget } from './containment';
import { NO_METRICS, ProcSampler, type ProcMetrics, type SamplerOptions } from './proc-metrics';

/** How a command run ended. Only `passed` passes; `did_not_run` and `timed_out` are never test failures. */
type CommandClassification = 'passed' | 'tests_failed' | 'did_not_run' | 'timed_out';

interface TestCounts {
  readonly passed: number;
  readonly failed: number;
}

export interface CommandOptions {
  readonly command: string;
  readonly cwd: string;
  /** Added to the inherited environment. `NODE_ENV=production` is dropped from it unless this sets `NODE_ENV`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Stops the run: the process group is killed and the run is `did_not_run`. */
  readonly signal?: AbortSignal | undefined;
  /** Kills the run when it lasts longer than this. */
  readonly timeoutMs?: number;
  /** Kills the run when it prints nothing for this long. */
  readonly idleTimeoutMs?: number;
  /** Each chunk of output as it arrives. */
  readonly onOutput?: (chunk: string) => void;
  /**
   * Refuses to run when `package.json` is in `cwd` but `node_modules` is not (the install is missing), unless the command
   * runs in a subfolder (`cd …`, `--prefix …`) or a subfolder holds its own install (a monorepo): `classify` judges those.
   */
  readonly checkDeps?: boolean;
  /** The lease's budget: the run is contained by it (`containment`) and given its concurrency hints. */
  readonly budget?: ResourceBudget | undefined;
  /** How long the run waited for its lease, kept with its telemetry. */
  readonly leaseWaitMs?: number | undefined;
  /** Where containment looks (tests replace it). */
  readonly containment?: ContainmentEnvironment;
  /** How the process tree is sampled (tests replace it). */
  readonly sampling?: SamplerOptions;
  /**
   * How the command is confined (`sandbox/launch.ts` `commandSandbox`), given its worktree and the scratch folders made
   * for it; null (or absent) runs it unconfined, as on a host Landlock cannot hold it.
   */
  readonly confine?: ((cwd: string, scratch: readonly string[]) => CommandSandbox | null) | undefined;
}

/** What a run used and was given: its lease wait and CPU budget, and what its process tree used; each null when unknown. */
interface CommandTelemetry extends ProcMetrics {
  readonly leaseWaitMs: number | null;
  readonly cpuBudget: number | null;
}

export interface CommandResult {
  readonly passed: boolean;
  readonly classification: CommandClassification;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The output's head and tail, with a marker where the middle was cut. */
  readonly output: string;
  readonly outputTail: string;
  /** vitest's counts summed over every summary it printed, or null when it printed none. */
  readonly counts: TestCounts | null;
  readonly durationMs: number;
  readonly summary: string;
  readonly telemetry: CommandTelemetry;
}

const HEAD_CHARS = 4_000;
const TAIL_CHARS = 8_000;
/** How long the group has after SIGTERM before it is sent SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** Output that means the shell could not find the command itself. */
const MISSING_COMMAND = /command not found|: not found/;
/** The specifier of each module Node could not resolve (`Cannot find module './x'`, `Cannot find package 'y' imported from …`). */
const MISSING_MODULE = /Cannot find (?:module|package) '([^']+)'/g;
/** A specifier in the project's own source (relative, a workspace path, or a resolved path outside `node_modules`): the code is broken, not the install. */
const OWN_SOURCE = /^(?:\.{1,2}\/|src\/|packages\/|\/(?!.*\/node_modules\/))/;
const ANSI = /\u001b\[[0-9;]*m/g;
const VITEST_TESTS_LINE = /^\s*Tests\s+(.*)$/gm;
/** Prefix `relay-sandbox` prints to stderr on every setup failure (`EXIT_SETUP`, 125) before `execvp`. */
const HELPER_SETUP_ERROR = /(?:^|\n)relay-sandbox: /;

/** Runs `command` and resolves however it ends; it never rejects. */
export function runCommand(options: CommandOptions): Promise<CommandResult> {
  const started = Date.now();
  if (options.signal?.aborted === true) return Promise.resolve(notRun('The command was stopped before it started', started, options));
  if (options.checkDeps === true && missingInstall(options.cwd, options.command)) {
    return Promise.resolve(notRun(`The dependencies are not installed: ${options.cwd} has package.json but no node_modules`, started, options));
  }
  return new Promise((resolve) => spawnRun(options, started, resolve));
}

function spawnRun(options: CommandOptions, started: number, resolve: (result: CommandResult) => void): void {
  const output = new HeadTail();
  let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
  let ended: 'timed_out' | 'stopped' | null = null;
  let spawnError: NodeJS.ErrnoException | null = null;

  const confined = confinement(options);
  const contained = contain(confined.file, confined.args, { ...commandEnv(options.env), ...confined.env }, options.budget, options.containment);
  // fd 3 carries the helper's config when the command is confined; otherwise it is not opened at all
  const child = spawn(contained.file, contained.args, {
    cwd: options.cwd, env: contained.env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe', confined.payload === null ? 'ignore' : 'pipe'],
  });
  writeConfig(child.stdio[3], confined.payload);
  contained.cgroup?.attach(child.pid);
  const sampler = new ProcSampler(child.pid, options.sampling);
  const group = new ProcessGroup(child.pid);
  const stop = (why: 'timed_out' | 'stopped'): void => {
    ended ??= why;
    group.kill();
  };
  const wall = options.timeoutMs === undefined ? undefined : setTimeout(() => stop('timed_out'), options.timeoutMs);
  let idle: NodeJS.Timeout | undefined;
  const armIdle = (): void => {
    if (options.idleTimeoutMs === undefined) return;
    clearTimeout(idle);
    idle = setTimeout(() => stop('timed_out'), options.idleTimeoutMs);
  };
  const onAbort = (): void => stop('stopped');
  options.signal?.addEventListener('abort', onAbort, { once: true });
  armIdle();

  const take = (chunk: string): void => {
    output.add(chunk);
    armIdle();
    options.onOutput?.(chunk);
  };
  let stderrHead = '';
  child.stdout?.setEncoding('utf8').on('data', take);
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    if (stderrHead.length < 512) stderrHead += chunk.slice(0, 512 - stderrHead.length);
    take(chunk);
  });
  child.once('error', (error: NodeJS.ErrnoException) => {
    spawnError = error;
  });
  // The group leader is gone: whatever it left running in its group is ended too, so `close` (all pipes shut) follows.
  child.once('exit', (code, signal) => {
    exit = { code, signal };
    group.kill();
  });
  child.once('close', () => {
    clearTimeout(wall);
    clearTimeout(idle);
    group.end();
    confined.dispose();
    options.signal?.removeEventListener('abort', onAbort);
    if (spawnError !== null) output.add(`\n${spawnError.message}`);
    const text = output.text();
    // Only the helper's own exit 125 (paired with its `relay-sandbox: ` line on stderr) means setup failed before exec;
    // a check command exiting 125 on its own is judged as a normal non-zero exit (`tests_failed`).
    const helperFailed = confined.payload !== null && exit.code === 125 && ended === null && HELPER_SETUP_ERROR.test(stderrHead);
    const classification = helperFailed ? 'did_not_run' : classify(exit.code, ended, spawnError, text);
    const durationMs = Date.now() - started;
    void sampler.stop().then((metrics) => {
      contained.cgroup?.release();
      resolve({
        passed: classification === 'passed',
        classification,
        exitCode: exit.code,
        signal: exit.signal,
        output: text,
        outputTail: output.tail(),
        counts: parseTestCounts(text),
        durationMs,
        summary: summarise(classification, exit, ended, spawnError),
        telemetry: telemetryOf(options, metrics),
      });
    });
  });
}

/** The fd the helper reads its config from. */
const CONFIG_FD = 3;

/** `sh -c <command>`, under `relay-sandbox exec` when `confine` holds it, with its scratch env and the config for fd 3. */
interface Confined {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly payload: Buffer | null;
  /** Removes the scratch folder once the run is over. */
  readonly dispose: () => void;
}

/** Copies regular user git/npm config files into a confined check's scratch `HOME` (never following symlinks). */
function seedScratchHome(scratchHome: string): void {
  const realHome = homedir();
  for (const rel of ['.gitconfig', '.npmrc', join('.config', 'git', 'config'), join('.config', 'git', 'ignore')]) {
    const source = join(realHome, rel);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
    const dest = join(scratchHome, rel);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    copyFileSync(source, dest, constants.COPYFILE_EXCL);
    chmodSync(dest, 0o600);
  }
}

function confinement(options: Pick<CommandOptions, 'command' | 'cwd' | 'confine'>): Confined {
  const shell = ['-c', options.command];
  const bare: Confined = { file: 'sh', args: shell, env: {}, payload: null, dispose: () => undefined };
  if (options.confine === undefined) return bare;
  // The scratch folder's real path: a symlinked TMPDIR would trip the helper's RESOLVE_NO_SYMLINKS.
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'relay-check-')));
  const dispose = (): void => rmSync(scratch, { recursive: true, force: true });
  try {
    const sandbox = options.confine(options.cwd, [scratch]);
    if (sandbox === null) {
      dispose();
      return bare;
    }
    const home = join(scratch, 'home');
    const tmp = join(scratch, 'tmp');
    const cache = join(scratch, 'cache');
    for (const dir of [join(home, '.config'), tmp, join(cache, 'npm')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    seedScratchHome(home);
    const env = {
      HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
      TMPDIR: tmp, TMP: tmp, TEMP: tmp, XDG_CACHE_HOME: cache, npm_config_cache: join(cache, 'npm'),
    };
    const args = ['exec', '--config-fd', String(CONFIG_FD), '--', 'sh', ...shell];
    return { file: sandbox.helper, args, env, payload: encodeSandboxConfig(sandbox.config), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Writes the helper's config down its fd 3 and closes it; the helper exiting early surfaces as its exit code. */
function writeConfig(pipe: unknown, payload: Buffer | null): void {
  if (payload === null || pipe === null || typeof pipe !== 'object' || !('end' in pipe)) return;
  const writable = pipe as NodeJS.WritableStream & { on: (event: 'error', listener: () => void) => void };
  writable.on('error', () => undefined);
  writable.end(payload);
}

/** The inherited environment plus `extra`, without a production `NODE_ENV` the caller did not ask for. */
function commandEnv(extra: CommandOptions['env'] = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('NODE_ENV' in extra) && env.NODE_ENV === 'production') delete env.NODE_ENV;
  return env;
}

/** A command that switches to a subfolder first (`cd dir && …`, `(cd dir; …)`) or points npm at one (`--prefix dir`). */
const RUNS_ELSEWHERE = /(?:^|[;&|(])\s*cd\s|--prefix[\s=]/;

function missingInstall(cwd: string, command: string): boolean {
  if (!existsSync(join(cwd, 'package.json')) || existsSync(join(cwd, 'node_modules')) || RUNS_ELSEWHERE.test(command)) return false;
  return !readdirSync(cwd, { withFileTypes: true }).some((entry) => entry.isDirectory() && existsSync(join(cwd, entry.name, 'node_modules')));
}

function classify(code: number | null, ended: 'timed_out' | 'stopped' | null, spawnError: NodeJS.ErrnoException | null, text: string): CommandClassification {
  if (ended === 'timed_out') return 'timed_out';
  if (ended === 'stopped' || spawnError !== null) return 'did_not_run';
  if (code === 0) return 'passed';
  if (code === 126 || code === 127) return 'did_not_run';
  if ((parseTestCounts(text)?.failed ?? 0) > 0) return 'tests_failed';
  return missingToolOrDependency(text) ? 'did_not_run' : 'tests_failed';
}

/** A command, package or installed file is missing; an import of the project's own source that fails is a code fault instead. */
function missingToolOrDependency(text: string): boolean {
  if (MISSING_COMMAND.test(text)) return true;
  const specifiers = [...text.matchAll(MISSING_MODULE)].map(([, specifier = '']) => specifier);
  if (specifiers.length === 0) return text.includes('ERR_MODULE_NOT_FOUND');
  return specifiers.some((specifier) => !OWN_SOURCE.test(specifier));
}

function summarise(
  classification: CommandClassification, exit: { code: number | null; signal: NodeJS.Signals | null }, ended: 'timed_out' | 'stopped' | null,
  spawnError: NodeJS.ErrnoException | null,
): string {
  if (spawnError !== null) return `The command could not start: ${spawnError.message}`;
  if (ended === 'timed_out') return 'The command timed out and was stopped';
  if (ended === 'stopped') return 'The command was stopped before it finished';
  const how = exit.code === null ? `was killed by ${exit.signal ?? 'a signal'}` : `exited ${exit.code}`;
  if (classification === 'passed') return 'The command passed';
  if (classification === 'did_not_run') return `The command could not run (a tool, module or install is missing): it ${how}`;
  return `The command failed: it ${how}`;
}

/** vitest's `Tests  N failed | M passed (T)` lines summed, or null when there are none: never a made-up 0/0. */
function parseTestCounts(text: string): TestCounts | null {
  const lines = [...text.replace(ANSI, '').matchAll(VITEST_TESTS_LINE)].map(([, rest = '']) => rest).filter((rest) => /\d+ (passed|failed)/.test(rest));
  if (lines.length === 0) return null;
  const sum = (word: string): number => lines.reduce((total, rest) => total + Number(new RegExp(`(\\d+) ${word}`).exec(rest)?.[1] ?? 0), 0);
  return { passed: sum('passed'), failed: sum('failed') };
}

/** The run's lease wait and checked CPU budget beside what its tree used. */
function telemetryOf(options: Pick<CommandOptions, 'budget' | 'leaseWaitMs'>, metrics: ProcMetrics): CommandTelemetry {
  const wait = options.leaseWaitMs;
  return {
    leaseWaitMs: wait === undefined || !Number.isFinite(wait) ? null : Math.max(0, Math.round(wait)),
    cpuBudget: checkBudget(options.budget).cpuCores ?? null,
    ...metrics,
  };
}

function notRun(summary: string, started: number, options: Pick<CommandOptions, 'budget' | 'leaseWaitMs'> = {}): CommandResult {
  return {
    passed: false, classification: 'did_not_run', exitCode: null, signal: null, output: summary, outputTail: summary, counts: null,
    durationMs: Date.now() - started, summary, telemetry: telemetryOf(options, NO_METRICS),
  };
}

/** The first `HEAD_CHARS` and last `TAIL_CHARS` of the output, so the first error and the final summary both survive. */
class HeadTail {
  private head = '';
  private last = '';
  private cut = 0;

  add(chunk: string): void {
    const room = HEAD_CHARS - this.head.length;
    if (room > 0) {
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    const joined = this.last + chunk;
    this.cut += Math.max(0, joined.length - TAIL_CHARS);
    this.last = joined.slice(-TAIL_CHARS);
  }

  text(): string {
    return this.cut === 0 ? this.head + this.last : `${this.head}\n… ${this.cut} characters cut …\n${this.last}`;
  }

  tail(): string {
    return (this.head + this.last).slice(-TAIL_CHARS);
  }
}

/** The detached child's process group: SIGTERM to all of it, then SIGKILL after a grace period. */
class ProcessGroup {
  private escalation: NodeJS.Timeout | undefined;

  constructor(private readonly pid: number | undefined) {}

  kill(): void {
    if (!this.send('SIGTERM') || this.escalation !== undefined) return;
    this.escalation = setTimeout(() => this.send('SIGKILL'), KILL_GRACE_MS);
    this.escalation.unref();
  }

  /** The run is over (every pipe is shut): anything left in the group is killed now, and no escalation stays pending. */
  end(): void {
    clearTimeout(this.escalation);
    this.send('SIGKILL');
  }

  /** Signals the group; false when it no longer exists. */
  private send(signal: NodeJS.Signals): boolean {
    if (this.pid === undefined) return false;
    try {
      process.kill(-this.pid, signal);
      return true;
    } catch {
      return false; // ESRCH: every member of the group has already exited.
    }
  }
}
