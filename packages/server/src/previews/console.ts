// The console preview adapter: a command-line program (a CLI, a worker, a test watcher) run from the project's folder (or a
// branch's worktree) as its own process group, with its output kept as the terminal text it printed (ANSI colour codes
// included) and a line of input writable to it while it runs. It has no page: nothing is proxied.
import { ADAPTER_CAPABILITIES, type PreviewAdapter, type PreviewConfig, type PreviewStart } from '@relay-v3/contract';
import { spawn, type ChildProcess } from 'node:child_process';
import { PreviewError } from './errors';
import { collectLines, endGroup, exitOf, failureText, Lanes, productEnv, Ring, stopEach, vettedFolder, type Exit } from './local-process';

type Adapter = PreviewAdapter;
type Status = Awaited<ReturnType<Adapter['status']>>;
type LogsQuery = Parameters<Adapter['logs']>[1];
type ConsoleConfig = Extract<PreviewConfig, { kind: 'console' }>;

/** The most output lines kept: older ones are dropped as new ones come. */
const LOG_LINES = 2_000;
/** The most recent standard-error lines kept, to say why the program failed. */
const ERROR_LINES = 20;
/** The most bytes one write to the program's standard input carries. */
const STDIN_MAX_BYTES = 4_096;

/** One project's program: the child, what it was started with and what it printed. */
interface Run {
  readonly config: ConsoleConfig;
  readonly request: PreviewStart;
  readonly child: ChildProcess;
  readonly startedAt: number;
  readonly logs: Ring;
  readonly errors: Ring;
  /** Resolves once the child has exited (or failed to spawn). */
  readonly exited: Promise<Exit>;
  /** How it ended; undefined while it runs. */
  exit: Exit | undefined;
  /** Set once it is ended on purpose (asked to, or replaced by a newer start): its exit is then no failure. */
  stopping: boolean;
}

export class ConsoleAdapter implements PreviewAdapter {
  readonly kind = 'console';
  readonly surface = ADAPTER_CAPABILITIES.console.surface;
  readonly capabilities: PreviewAdapter['capabilities'] = ADAPTER_CAPABILITIES.console.capabilities;
  private readonly runs = new Map<string, Run>();
  /** The code each project's program last ended with of itself, kept over later runs and stops. */
  private readonly lastExits = new Map<string, number>();
  private readonly lanes = new Lanes();

  /** A console has no page to proxy. */
  async upstream(): Promise<null> {
    return null;
  }

  /**
   * Runs the config's command (with `request.args`, else the config's) in `folder`, replacing any program the project
   * had. A config that cannot run is refused before the running program is touched.
   */
  async start(projectId: string, request: PreviewStart): Promise<Status> {
    const planned = plan(request);
    await this.lanes.run(projectId, async () => {
      await this.halt(projectId);
      this.runs.set(projectId, await this.launch(projectId, planned, request));
    });
    return this.status(projectId);
  }

  async stop(projectId: string): Promise<Status> {
    await this.lanes.run(projectId, () => this.halt(projectId));
    return this.status(projectId);
  }

  /** The program's state and, once it failed, why; the code it last ended with of itself is kept over runs. */
  async status(projectId: string): Promise<Status> {
    const lastExitCode = this.lastExits.get(projectId) ?? null;
    const run = this.runs.get(projectId);
    if (!run) return { state: 'stopped', services: [], lastExitCode };
    const state = stateOf(run);
    const lastError = state === 'failed' ? failureOf(run) : null;
    return {
      state,
      services: [{ name: run.config.name, state, pid: run.child.pid ?? null, exitCode: run.exit?.code ?? null, detail: lastError }],
      startedAt: run.startedAt,
      lastExitCode,
      lastError,
    };
  }

  /** Runs the program again with what it was started with. */
  async refresh(projectId: string): Promise<Status> {
    const run = this.runs.get(projectId);
    if (!run) throw new PreviewError('conflict', 'The console is not running');
    return this.start(projectId, run.request);
  }

  /** The program's latest output lines; none once it is stopped. */
  async logs(projectId: string, query: LogsQuery): Promise<{ lines: string[] }> {
    const run = this.runs.get(projectId);
    if (!run) return { lines: [] };
    if (query.service !== undefined && query.service !== run.config.name) throw new PreviewError('notFound', `The preview has no service ${query.service}`);
    return { lines: run.logs.tail(query.lines ?? LOG_LINES) };
  }

  async clearLogs(projectId: string): Promise<void> {
    const run = this.runs.get(projectId);
    run?.logs.clear();
    run?.errors.clear();
  }

  /** Writes `data` and a newline (unless it ends with one) to the running program's standard input. */
  async writeStdin(projectId: string, data: string): Promise<void> {
    if (Buffer.byteLength(data, 'utf8') > STDIN_MAX_BYTES) throw new PreviewError('invalid', `At most ${STDIN_MAX_BYTES} bytes can be written at once`);
    const run = this.runs.get(projectId);
    const stdin = run?.child.stdin;
    if (!run || run.stopping || run.exit !== undefined || !stdin || stdin.destroyed || !stdin.writable) throw new PreviewError('conflict', 'Console process is not running');
    // a program that stopped reading fills the pipe: refuse rather than queue input without bound
    if (stdin.writableNeedDrain) throw new PreviewError('conflict', 'The console is not reading its input');
    stdin.write(data.endsWith('\n') ? data : `${data}\n`);
  }

  async snapshot(): Promise<{ url: string; snapshot: string }> {
    throw new PreviewError('invalid', 'A console preview has no page to read; read its logs');
  }

  async exec(): Promise<{ exitCode: number; output: string }> {
    throw new PreviewError('invalid', 'A console preview has no service to run a command in; run it in your own shell');
  }

  /** Stops every program this adapter started or is starting, as the server shuts down, so none outlives it. */
  async stopAll(): Promise<void> {
    await stopEach([...this.runs.keys(), ...this.lanes.busy()], (projectId) => this.stop(projectId));
  }

  /** Spawns the program as its own process group, resolving once it has started; one that cannot start fails the start. */
  private async launch(projectId: string, { config, cwd, command }: Planned, request: PreviewStart): Promise<Run> {
    const child = spawn(command, {
      cwd,
      shell: true,
      // its own process group, so stopping it stops what the shell started too
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...productEnv(), FORCE_COLOR: '1', ...config.env },
    });
    // a program that exits without reading its input would otherwise crash the server with EPIPE; its exit is what is reported
    child.stdin?.on('error', () => undefined);
    const run: Run = { config, request, child, startedAt: Date.now(), logs: new Ring(LOG_LINES), errors: new Ring(ERROR_LINES), exited: exitOf(child), exit: undefined, stopping: false };
    void run.exited.then((exit) => {
      run.exit = exit;
      if (!run.stopping && exit.code !== null) this.lastExits.set(projectId, exit.code);
    });
    collectLines(child, (line, stream) => {
      run.logs.push(line);
      if (stream === 'stderr') run.errors.push(line);
    });
    await new Promise<void>((resolve) => {
      child.once('spawn', resolve);
      void run.exited.then(() => resolve());
    });
    if (child.pid === undefined) throw new PreviewError('failed', `The command ${run.exit?.reason ?? 'could not be started'}`);
    return run;
  }

  /** Ends the project's program, if any, and its whole process group; only that same run is forgotten. Called only inside the lane. */
  private async halt(projectId: string): Promise<void> {
    const run = this.runs.get(projectId);
    if (!run) return;
    if (run.exit === undefined) run.stopping = true;
    await endGroup(run.child, run.exited);
    if (this.runs.get(projectId) === run) this.runs.delete(projectId);
  }
}

/** Running while the program runs; stopped once it exited with 0 or was stopped; failed once it exited otherwise. */
function stateOf(run: Run): Status['state'] {
  if (run.exit === undefined) return 'running';
  return run.stopping || run.exit.code === 0 ? 'stopped' : 'failed';
}

/** How an exited program failed, in words, with what it last said on standard error. */
const failureOf = (run: Run): string => failureText(`The command ${run.exit?.reason ?? 'failed'}`, run.errors.tail());

interface Planned {
  readonly config: ConsoleConfig;
  /** The real folder to run in. */
  readonly cwd: string;
  /** The shell command line: the command followed by its quoted arguments. */
  readonly command: string;
}

/** The program of a start, refused when it cannot run. Nothing is started or stopped here. */
function plan({ config, folder, args }: PreviewStart): Planned {
  if (config.kind !== 'console') throw new PreviewError('invalid', `A console preview cannot run a ${config.kind} config`);
  if (config.name.trim() === '') throw new PreviewError('invalid', 'The console has no name');
  if (config.command.trim() === '') throw new PreviewError('invalid', 'The console has no command');
  const given = args ?? config.args ?? [];
  if ([config.command, ...given].some((text) => text.includes('\0'))) throw new PreviewError('invalid', 'A command and its arguments cannot contain a NUL character');
  return { config, cwd: vettedFolder(folder, config.cwd), command: [config.command, ...given.map(quoted)].join(' ') };
}

/** `text` as one shell word, whatever it holds. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;
