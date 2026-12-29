// The one runner for shell checks: spawns `sh -c <command>` as its own process group, keeps the failure blocks and end of its
// output (`log-excerpt`), reads the test runners' verdicts and pass/fail counts as it streams (`output-tap`), and says how the run ended — passed, tests failed, the command could not run
// (a missing tool, package, install or service; a broken import of the project's own code is a failure), or it timed out. Stopping or timing out kills the whole group, so no subshell or
// background process outlives the run. Given a lease's budget, the shell is contained (`containment`: `taskset`, `nice`,
// `ionice`, concurrency hints, `shell: false` wrappers) and its process tree sampled (`proc-metrics`) for `check_runs`.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { boxedLaunch, type JobBox } from '../sandbox/box';
import { boxDenial, denialMessage } from '../sandbox/denial';
import { checkBudget, contain, type Contained, type ContainmentEnvironment, type ResourceBudget } from './containment';
import { excerptFailures, excerptWithVerdicts, stripAnsi } from './log-excerpt';
import { OutputTap, type TestCounts } from './output-tap';
import { NO_METRICS, ProcSampler, type ProcMetrics, type SamplerOptions } from './proc-metrics';

/** How a command run ended. Only `passed` passes; `did_not_run` and `timed_out` are never test failures. */
type CommandClassification = 'passed' | 'tests_failed' | 'did_not_run' | 'timed_out';

export interface CommandOptions {
  readonly command: string;
  readonly cwd: string;
  /**
   * Added to the inherited environment. `NODE_ENV=production` is dropped from it unless this sets `NODE_ENV`, and `CI=1`
   * is set unless one of them names `CI`.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Stops the run: the process group is killed and the run is `did_not_run`. */
  readonly signal?: AbortSignal | undefined;
  /** Kills the run when it lasts longer than this. */
  readonly timeoutMs?: number;
  /** Kills the run when it prints nothing for this long. */
  readonly idleTimeoutMs?: number;
  /** Where a run that does not pass keeps its whole output (its start and last `LOG_CHARS`). */
  readonly logPath?: string | undefined;
  /** Each chunk of output as it arrives. */
  readonly onOutput?: (chunk: string) => void;
  /** Called as the process is launched; what it answers is called once the process is over, before its log is written. */
  readonly onLaunch?: (pid: number | undefined) => () => void;
  /**
   * Refuses to run when `package.json` is in `cwd` but `node_modules` is not (the install is missing), unless the command
   * runs in a subfolder (`cd …`, `--prefix …`) or a subfolder holds its own install (a monorepo): `classify` judges those.
   */
  readonly checkDeps?: boolean;
  /** With `checkDeps`: the repository's top folder, up to which a hoisted workspace `node_modules` in an ancestor of `cwd` counts as installed. */
  readonly repoRoot?: string;
  /** The lease's budget: the run is contained by it (`containment`) and given its concurrency hints. */
  readonly budget?: ResourceBudget | undefined;
  /** How long the run waited for its lease, kept with its telemetry. */
  readonly leaseWaitMs?: number | undefined;
  /** Where containment looks (tests replace it). */
  readonly containment?: ContainmentEnvironment;
  /** How the process tree is sampled (tests replace it). */
  readonly sampling?: SamplerOptions;
  /** Runs the shell inside the OS safety box when this host enforces one; its temp folder is released when the run is over. */
  readonly sandbox?: JobBox | undefined;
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
  /**
   * The output as is when short; otherwise its failure blocks and its end (`excerptFailures`), with a marker where lines
   * were left out, led by any runner verdict that did not survive that.
   */
  readonly output: string;
  readonly outputTail: string;
  /** The test runners' counts summed over every summary, or null when there is none to trust (`OutputTap.counts`). */
  readonly counts: TestCounts | null;
  /** The file at `logPath` this run wrote, or null. */
  readonly logPath: string | null;
  readonly durationMs: number;
  readonly summary: string;
  readonly telemetry: CommandTelemetry;
}

const HEAD_CHARS = 4_000;
/** How much of the end of the output is held while it runs, so a failure early in a long log is still found when it ends. */
const KEPT_CHARS = 200_000;
/** How much of the end of the output the log file keeps, after its start. */
const LOG_CHARS = 4_000_000;
/** What `output` may hold, and what `outputTail` is. */
const OUTPUT_CHARS = 12_000;
const TAIL_CHARS = 8_000;
/** How long the group has after SIGTERM before it is sent SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** How long a killed group is waited for: one stuck in the kernel, or never reaped by its container's init, holds nobody up longer. */
const GONE_WAIT_MS = 1_000;

/** Output that means the shell could not find the command itself. */
const MISSING_COMMAND = /command not found|: not found/;
/** Output that means a virtualenv, the Docker daemon or a Rust or Go toolchain is not there. */
const MISSING_ENVIRONMENT = new RegExp([
  String.raw`venv/bin/[\w.]+.*(?:No such file|cannot open)`,
  'No virtual environment found',
  'Cannot connect to the Docker daemon',
  'permission denied while trying to connect to the Docker daemon',
  'failed to connect to the docker API',
  'rustup could not choose a version of',
  String.raw`toolchain '[^']+' is not installed`,
  'error: no such command:',
  'go: cannot find GOROOT',
  String.raw`go\.mod requires go >= .*GOTOOLCHAIN`,
  'go: toolchain not available',
  String.raw`go: download go\S+.*toolchain not available`,
].join('|'));
/** The module Python could not import (`ModuleNotFoundError: …`, `/usr/bin/python3: No module named pytest`). */
const MISSING_PYTHON_MODULE = /(?:ModuleNotFoundError:|python[\d.]*:) No module named '?([\w.]+)/g;
/** The specifier of each module Node could not resolve (`Cannot find module './x'`, `Cannot find package 'y' imported from …`). */
const MISSING_MODULE = /Cannot find (?:module|package) '([^']+)'/g;
/** A specifier in the project's own source (relative, a workspace path, or a resolved path outside `node_modules`): the code is broken, not the install. */
const OWN_SOURCE = /^(?:\.{1,2}\/|src\/|packages\/|\/(?!.*\/node_modules\/))/;

/** Runs `command` and resolves however it ends; it never rejects. */
export function runCommand(options: CommandOptions): Promise<CommandResult> {
  const started = Date.now();
  let skipped: string | null;
  try {
    skipped = notStarting(options);
  } catch (error) {
    options.sandbox?.release();
    throw error;
  }
  if (skipped === null) return new Promise((resolve) => spawnRun(options, started, resolve));
  // a run that never starts releases its box here; one that starts releases it when it ends (or `start` fails)
  options.sandbox?.release();
  return Promise.resolve(notRun(skipped, started, options));
}

/** Why the command is not started at all, or null. */
function notStarting(options: CommandOptions): string | null {
  if (options.signal?.aborted === true) return 'The command was stopped before it started';
  if (options.checkDeps === true && missingInstall(options.cwd, options.command, options.repoRoot)) {
    return `The dependencies are not installed: ${options.cwd} has package.json but no node_modules`;
  }
  return null;
}

function spawnRun(options: CommandOptions, started: number, resolve: (result: CommandResult) => void): void {
  const output = new HeadTail(KEPT_CHARS);
  const log = options.logPath === undefined ? null : new HeadTail(LOG_CHARS);
  const tap = new OutputTap();
  let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
  let ended: 'timed_out' | 'stopped' | null = null;
  let spawnError: NodeJS.ErrnoException | null = null;

  const launched = start(options);
  if (typeof launched === 'string') {
    resolve(notRun(launched, started, options));
    return;
  }
  const { child, cgroup } = launched;
  const { over, sampler } = watch(child, cgroup, options);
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

  const take = (read: (chunk: string) => void) => (chunk: string): void => {
    output.add(chunk);
    log?.add(chunk);
    read(chunk);
    armIdle();
    options.onOutput?.(chunk);
  };
  child.stdout?.setEncoding('utf8').on('data', take(tap.stream()));
  child.stderr?.setEncoding('utf8').on('data', take(tap.stream()));
  child.once('error', (error: NodeJS.ErrnoException) => {
    spawnError = error;
    options.sandbox?.release();
  });
  // The group leader is gone: whatever it left running in its group is ended too, so `close` (all pipes shut) follows.
  child.once('exit', (code, signal) => {
    exit = { code, signal };
    group.kill();
  });
  child.once('close', () => {
    options.sandbox?.release();
    endLaunch(over);
    clearTimeout(wall);
    clearTimeout(idle);
    group.end();
    options.signal?.removeEventListener('abort', onAbort);
    if (spawnError !== null) output.add(`\n${spawnError.message}`);
    tap.end();
    const text = output.text();
    // a boxed command the box refused a path is not a fault in the code
    const denied = options.sandbox !== undefined && ended === null && spawnError === null && exit.code !== 0 ? boxDenial(text, options.sandbox) : null;
    const classification = denied === null ? classify(exit.code, ended, spawnError, { text, tap, cwd: options.cwd }) : 'did_not_run';
    const passed = classification === 'passed';
    const durationMs = Date.now() - started;
    const kept = passed || log === null ? Promise.resolve(null) : writeLog(options.logPath, log.text());
    const gone = ended === null ? undefined : group.ended();
    void Promise.all([sampler.stop(), kept, gone]).then(([metrics, logPath]) => {
      cgroup?.release();
      resolve({
        passed,
        classification,
        exitCode: exit.code,
        signal: exit.signal,
        output: passed ? excerptFailures(text, OUTPUT_CHARS) : withDenial(excerptWithVerdicts(text, tap.verdicts(), OUTPUT_CHARS), denied),
        outputTail: denied === null ? output.tail() : `${output.tail().slice(-(TAIL_CHARS / 2))}\n\n${denialMessage(denied)}`,
        counts: tap.counts(exit.code),
        logPath,
        durationMs,
        summary: denied === null ? summarise(classification, exit, ended, spawnError) : denialMessage(denied),
        telemetry: telemetryOf(options, metrics),
      });
    });
  });
}

/**
 * Contains and starts the command, inside the box when the options carry one. A string says why it could not start (a
 * program the box hides, a layout it cannot hold); the box and cgroup are released then, and when anything here throws.
 */
function start(options: CommandOptions): { child: ChildProcess; cgroup: Contained['cgroup'] } | string {
  // set by `wrap`, which runs inside `boxedLaunch`: containment wraps the environment a box lets in, so its caps never
  // carry an inherited variable the box drops (a holder, as a plain variable assigned in a closure is not tracked)
  const held: { cgroup: Contained['cgroup'] } = { cgroup: null };
  const wrap = (file: string, args: readonly string[], env: NodeJS.ProcessEnv): Contained => {
    const contained = contain(file, args, env, options.budget, options.containment);
    held.cgroup = contained.cgroup;
    return contained;
  };
  try {
    const shell = { file: 'sh', args: ['-c', options.command], env: commandEnv(options.env) };
    const launch = options.sandbox === undefined ? wrap(shell.file, shell.args, shell.env)
      : boxedLaunch(options.sandbox, { ...shell, cwd: options.cwd, authorized: options.env, wrap });
    return { child: spawn(launch.file, launch.args, { cwd: options.cwd, env: launch.env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }), cgroup: held.cgroup };
  } catch (error) {
    options.sandbox?.release();
    held.cgroup?.release();
    if (error instanceof Error && error.message.startsWith('The safety box')) return error.message;
    throw error;
  }
}

/**
 * Runs the launch hook and starts the cgroup and sampler of a run just spawned. If any of it throws, the run is killed
 * and everything it holds released before the error is passed on: nothing else is wired to the child yet.
 */
function watch(child: ChildProcess, cgroup: Contained['cgroup'], options: CommandOptions): { over: (() => void) | undefined; sampler: ProcSampler } {
  let over: (() => void) | undefined;
  try {
    over = options.onLaunch?.(child.pid);
    cgroup?.attach(child.pid);
    return { over, sampler: new ProcSampler(child.pid, options.sampling) };
  } catch (error) {
    // the run is abandoned with this error: a start failure the child reports later adds nothing to it
    child.once('error', () => undefined);
    new ProcessGroup(child.pid).end();
    options.sandbox?.release();
    cgroup?.release();
    endLaunch(over);
    throw error;
  }
}

/** Calls the launch hook's end; one that throws is reported, never stopping the run's own cleanup or its result. */
function endLaunch(over: (() => void) | undefined): void {
  try {
    over?.();
  } catch (error) {
    console.error('relay-engine: ending a check run\'s launch hook:', error);
  }
}

/** Writes the run's log; a write that fails costs only the log, never the run's result. */
async function writeLog(path: string | undefined, text: string): Promise<string | null> {
  if (path === undefined) return null;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, stripAnsi(text));
    return path;
  } catch (error) {
    console.error(`relay-engine: writing the check log ${path}:`, error);
    return null;
  }
}

/**
 * The inherited environment plus `extra`, without a production `NODE_ENV` the caller did not ask for, and in CI mode
 * (no watch or prompts, and a forgotten `.only` fails) unless `CI` is already named.
 */
function commandEnv(extra: CommandOptions['env'] = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (!('NODE_ENV' in extra) && env.NODE_ENV === 'production') delete env.NODE_ENV;
  if (!('CI' in extra)) env.CI ??= '1';
  return env;
}

/** A command that switches to a subfolder first (`cd dir && …`, `(cd dir; …)`) or points npm at one (`--prefix dir`). */
const RUNS_ELSEWHERE = /(?:^|[;&|(])\s*cd\s|--prefix[\s=]/;

function missingInstall(cwd: string, command: string, repoRoot?: string): boolean {
  if (!existsSync(join(cwd, 'package.json')) || existsSync(join(cwd, 'node_modules')) || RUNS_ELSEWHERE.test(command)) return false;
  if (repoRoot !== undefined && hasHoistedInstall(cwd, repoRoot)) return false;
  return !readdirSync(cwd, { withFileTypes: true }).some((entry) => entry.isDirectory() && existsSync(join(cwd, entry.name, 'node_modules')));
}

/** Whether an ancestor of `cwd`, up to and including `repoRoot` but never above it, holds the `node_modules` a workspace hoists. */
function hasHoistedInstall(cwd: string, repoRoot: string): boolean {
  const root = resolve(repoRoot);
  for (let at = dirname(resolve(cwd)); ; at = dirname(at)) {
    const inside = relative(root, at);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false;
    if (existsSync(join(at, 'node_modules'))) return true;
    if (at === root || at === dirname(at)) return false;
  }
}

function classify(
  code: number | null, ended: 'timed_out' | 'stopped' | null, spawnError: NodeJS.ErrnoException | null,
  { text, tap, cwd }: { text: string; tap: OutputTap; cwd: string },
): CommandClassification {
  if (ended === 'timed_out') return 'timed_out';
  if (ended === 'stopped' || spawnError !== null) return 'did_not_run';
  if (code === 0) return 'passed';
  if (code === 126 || code === 127) return 'did_not_run';
  if (tap.failures() > 0) return 'tests_failed';
  return missingToolOrDependency(text, cwd) ? 'did_not_run' : 'tests_failed';
}

/** A command, package, toolchain or service is missing; an import of the project's own source that fails is a code fault instead. */
function missingToolOrDependency(text: string, cwd: string): boolean {
  if (MISSING_COMMAND.test(text) || MISSING_ENVIRONMENT.test(text)) return true;
  if ([...text.matchAll(MISSING_PYTHON_MODULE)].some(([, module = '']) => !ownPythonModule(cwd, module))) return true;
  const specifiers = [...text.matchAll(MISSING_MODULE)].map(([, specifier = '']) => specifier);
  if (specifiers.length === 0) return text.includes('ERR_MODULE_NOT_FOUND');
  return specifiers.some((specifier) => !OWN_SOURCE.test(specifier));
}

/** Whether the module's top package is in the project: in `cwd`, a folder of it, or either one's `src`. */
function ownPythonModule(cwd: string, module: string): boolean {
  const [top = ''] = module.split('.');
  if (!existsSync(cwd)) return false;
  const folders = readdirSync(cwd, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map((entry) => join(cwd, entry.name));
  return [cwd, ...folders].some((folder) => [folder, join(folder, 'src')].some((at) => existsSync(join(at, top)) || existsSync(join(at, `${top}.py`))));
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

/** The run's lease wait and checked CPU budget beside what its tree used. */
function telemetryOf(options: Pick<CommandOptions, 'budget' | 'leaseWaitMs'>, metrics: ProcMetrics): CommandTelemetry {
  const wait = options.leaseWaitMs;
  return {
    leaseWaitMs: wait === undefined || !Number.isFinite(wait) ? null : Math.max(0, Math.round(wait)),
    cpuBudget: checkBudget(options.budget).cpuCores ?? null,
    ...metrics,
  };
}

/** A box denial leads the output, so it is the first thing read. */
const withDenial = (output: string, denied: string | null): string => (denied === null ? output : `${denialMessage(denied)}\n\n${output}`);

function notRun(summary: string, started: number, options: Pick<CommandOptions, 'budget' | 'leaseWaitMs'> = {}): CommandResult {
  return {
    passed: false, classification: 'did_not_run', exitCode: null, signal: null, output: summary, outputTail: summary, counts: null, logPath: null,
    durationMs: Date.now() - started, summary, telemetry: telemetryOf(options, NO_METRICS),
  };
}

/** The first `HEAD_CHARS` and last `keptChars` of the output, so the first error and the final summary both survive until the run ends. */
class HeadTail {
  private head = '';
  /** The latest chunks, the oldest dropped once the rest alone fill `keptChars`: adding one never copies what is held. */
  private readonly chunks: string[] = [];
  private held = 0;
  private dropped = 0;

  constructor(private readonly keptChars: number) {}

  add(chunk: string): void {
    const room = HEAD_CHARS - this.head.length;
    if (room > 0) {
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (chunk === '') return;
    this.chunks.push(chunk);
    this.held += chunk.length;
    while (this.held - (this.chunks[0]?.length ?? 0) >= this.keptChars) {
      const oldest = this.chunks.shift()?.length ?? 0;
      this.held -= oldest;
      this.dropped += oldest;
    }
  }

  text(): string {
    const last = this.chunks.join('').slice(-this.keptChars);
    const cut = this.dropped + this.held - last.length;
    return cut === 0 ? this.head + last : `${this.head}\n… ${cut} characters cut …\n${last}`;
  }

  tail(): string {
    return (this.head + this.chunks.join('').slice(-TAIL_CHARS)).slice(-TAIL_CHARS);
  }
}

/** The detached child's process group: SIGTERM to all of it, then SIGKILL after a grace period. */
export class ProcessGroup {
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

  /** Ends the group and resolves once none of it is left: a kill is only delivered, not done, when it returns. */
  async ended(): Promise<void> {
    this.end();
    const deadline = Date.now() + GONE_WAIT_MS;
    while (this.send(0) && Date.now() < deadline) await delay(5);
  }

  /** Signals the group (0 only looks); false when it no longer exists. */
  private send(signal: NodeJS.Signals | 0): boolean {
    if (this.pid === undefined) return false;
    try {
      process.kill(-this.pid, signal);
      return true;
    } catch {
      return false; // ESRCH: every member of the group has already exited.
    }
  }
}
