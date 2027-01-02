// The one runner for shell checks: spawns `sh -c <command>` as its own process group, keeps the failure blocks and end of its
// output (`log-excerpt`), reads the test runners' verdicts and pass/fail counts as it streams (`output-tap`), and says how the run ended — passed, tests failed, the command could not run
// (a missing command; a broken import or missing package is a failure that Check repair can fix), or it timed out. Stopping or timing out kills the whole group, so no subshell or
// background process outlives the run. Given a lease's budget, the shell is contained (`containment`: `taskset`, `nice`,
// `ionice`, concurrency hints, `shell: false` wrappers) and its process tree sampled (`proc-metrics`) for `check_runs`.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { checkBudget, contain, type ContainmentEnvironment, type ResourceBudget } from './containment';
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
  /** Where the run keeps its whole output, passed or not, written as it arrives (up to `LOG_CHARS`, said in the file). */
  readonly logPath?: string | undefined;
  /** Each chunk of output as it arrives. */
  readonly onOutput?: (chunk: string) => void;
  /** Called as the process is launched; what it answers is called once the process is over, before its log is written. */
  readonly onLaunch?: (pid: number | undefined) => () => void;
  /** The lease's budget: the run is contained by it (`containment`) and given its concurrency hints. */
  readonly budget?: ResourceBudget | undefined;
  /** How long the run waited for its lease, kept with its telemetry. */
  readonly leaseWaitMs?: number | undefined;
  /** Where containment looks (tests replace it). */
  readonly containment?: ContainmentEnvironment;
  /** How the process tree is sampled (tests replace it). */
  readonly sampling?: SamplerOptions;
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
/** What a log file may grow to, so a check that never stops printing cannot fill the disk. */
const LOG_CHARS = 256 * 1024 * 1024;
/** An escape sequence cut off by the end of a chunk: held back until the rest arrives, so it can be stripped whole. */
const PARTIAL_ANSI = /\u001b(?:\[[0-9;?]*)?$/;
/** What `output` may hold, and what `outputTail` is. */
const OUTPUT_CHARS = 12_000;
const TAIL_CHARS = 8_000;
/** How long the group has after SIGTERM before it is sent SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** How long a killed group is waited for: one stuck in the kernel, or never reaped by its container's init, holds nobody up longer. */
const GONE_WAIT_MS = 1_000;

/** Output that means the shell could not find the command itself. */
const MISSING_COMMAND = /command not found|: not found/;

/** Runs `command` and resolves however it ends; it never rejects. */
export function runCommand(options: CommandOptions): Promise<CommandResult> {
  const started = Date.now();
  if (options.signal?.aborted === true) return Promise.resolve(notRun('The command was stopped before it started', started, options));
  return new Promise((resolve) => spawnRun(options, started, resolve));
}

function spawnRun(options: CommandOptions, started: number, resolve: (result: CommandResult) => void): void {
  const output = new HeadTail(KEPT_CHARS);
  const log = options.logPath === undefined ? null : new LogFile(options.logPath);
  const tap = new OutputTap();
  let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
  let ended: 'timed_out' | 'stopped' | null = null;
  let spawnError: NodeJS.ErrnoException | null = null;

  const contained = contain('sh', ['-c', options.command], commandEnv(options.env), options.budget, options.containment);
  const child = spawn(contained.file, contained.args, {
    cwd: options.cwd, env: contained.env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const over = options.onLaunch?.(child.pid);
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

  const take = (source: Readable | null, read: (chunk: string) => void) => (chunk: string): void => {
    output.add(chunk);
    if (source) log?.add(chunk, source);
    read(chunk);
    armIdle();
    options.onOutput?.(chunk);
  };
  child.stdout?.setEncoding('utf8').on('data', take(child.stdout, tap.stream()));
  child.stderr?.setEncoding('utf8').on('data', take(child.stderr, tap.stream()));
  child.once('error', (error: NodeJS.ErrnoException) => {
    spawnError = error;
  });
  // The group leader is gone: whatever it left running in its group is ended too, so `close` (all pipes shut) follows.
  child.once('exit', (code, signal) => {
    exit = { code, signal };
    group.kill();
  });
  child.once('close', () => {
    over?.();
    clearTimeout(wall);
    clearTimeout(idle);
    group.end();
    options.signal?.removeEventListener('abort', onAbort);
    if (spawnError !== null) output.add(`\n${spawnError.message}`);
    tap.end();
    const text = output.text();
    const classification = classify(exit.code, ended, spawnError, { text, tap });
    const passed = classification === 'passed';
    const durationMs = Date.now() - started;
    const kept = log === null ? Promise.resolve(null) : log.close();
    const gone = ended === null ? undefined : group.ended();
    void Promise.all([sampler.stop(), kept, gone]).then(([metrics, logPath]) => {
      contained.cgroup?.release();
      resolve({
        passed,
        classification,
        exitCode: exit.code,
        signal: exit.signal,
        output: passed ? excerptFailures(text, OUTPUT_CHARS) : excerptWithVerdicts(text, tap.verdicts(), OUTPUT_CHARS),
        outputTail: output.tail(),
        counts: tap.counts(exit.code),
        logPath,
        durationMs,
        summary: summarise(classification, exit, ended, spawnError),
        telemetry: telemetryOf(options, metrics),
      });
    });
  });
}

/**
 * The run's whole output on disk, without terminal colours, written as it arrives: a slow disk pauses the command's
 * pipe rather than piling output up in memory. A write that fails costs only the log, never the run's result.
 */
class LogFile {
  private readonly stream: WriteStream | null = null;
  private written = 0;
  private held = '';
  private failed = false;
  private readonly paused = new Set<Readable>();

  constructor(private readonly path: string) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      this.stream = createWriteStream(path);
      this.stream.on('error', (error) => this.fail(error));
      this.stream.on('drain', () => this.resume());
    } catch (error) {
      this.fail(error);
    }
  }

  add(chunk: string, source: Readable): void {
    if (this.failed || this.written >= LOG_CHARS) return;
    let text = this.held + chunk;
    const partial = PARTIAL_ANSI.exec(text.slice(-32));
    this.held = partial ? partial[0] : '';
    if (partial) text = text.slice(0, -this.held.length);
    this.written += text.length;
    const note = this.written >= LOG_CHARS ? `\n… output past ${LOG_CHARS} characters was not kept …\n` : '';
    if (this.stream?.write(stripAnsi(text) + note) === false) {
      source.pause();
      this.paused.add(source);
    }
  }

  /** Resolves with the log's path once it is all on disk, or null when it could not be written. */
  close(): Promise<string | null> {
    const stream = this.stream;
    if (stream === null || this.failed) return Promise.resolve(null);
    return new Promise((resolve) => {
      stream.once('close', () => resolve(this.failed ? null : this.path));
      stream.end(this.held);
    });
  }

  private fail(error: unknown): void {
    this.failed = true;
    this.resume();
    console.error(`relay-engine: writing the check log ${this.path}:`, error);
  }

  private resume(): void {
    for (const source of this.paused) source.resume();
    this.paused.clear();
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

function classify(
  code: number | null, ended: 'timed_out' | 'stopped' | null, spawnError: NodeJS.ErrnoException | null,
  { text, tap }: { text: string; tap: OutputTap },
): CommandClassification {
  if (ended === 'timed_out') return 'timed_out';
  if (ended === 'stopped' || spawnError !== null) return 'did_not_run';
  if (code === 0) return 'passed';
  if (code === 126 || code === 127) return 'did_not_run';
  if (tap.failures() > 0) return 'tests_failed';
  return MISSING_COMMAND.test(text) ? 'did_not_run' : 'tests_failed';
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
  if (classification === 'did_not_run') return `The command could not run (a command is missing): it ${how}`;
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
