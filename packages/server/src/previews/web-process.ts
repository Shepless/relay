// The local web-process preview adapter: a plain, non-Docker web app run straight from the project's folder (or a
// branch's worktree). Its config's entry service is the shell command that serves it on `$PORT`. It is tracked strictly by the
// direct child process the server spawned and an HTTP health probe of the port it was given: no `lsof`, no port scan.
import { ADAPTER_CAPABILITIES, type PreviewAdapter, type PreviewConfig, type PreviewStart } from '@relay-v3/contract';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { PreviewError } from './errors';
import { snapshotPage } from './snapshot';

type Adapter = PreviewAdapter;
type Status = Awaited<ReturnType<Adapter['status']>>;
type LogsQuery = Parameters<Adapter['logs']>[1];

/** The one service a web process has. */
const SERVICE = 'web';
/** The most log lines kept per preview: older ones are dropped as new ones come. */
const LOG_LINES = 1_000;
/** How long a started process has to answer on its port before it is reported still starting. */
const START_MS = 60_000;
const PROBE_MS = 100;
/** How long a stopped process has to exit before it is killed. */
const STOP_MS = 5_000;

/** How a child ended: its exit code (null when killed by a signal or never spawned) and why, in words. */
interface Exit {
  readonly code: number | null;
  readonly reason: string;
}

/** One project's process: the direct child, what it was started with, its port's address and its recent output. */
interface Run {
  readonly child: ChildProcess;
  readonly request: PreviewStart;
  readonly upstream: string;
  readonly logs: string[];
  /** Resolves once the child has exited (or failed to spawn). */
  readonly exited: Promise<Exit>;
  /** How it ended; undefined while it runs. */
  exit: Exit | undefined;
  /** Set once it is stopped on purpose (asked to, or replaced by a newer start): its exit is then no failure. */
  stopping: boolean;
}

export class WebProcessAdapter implements PreviewAdapter {
  readonly kind = 'web-process';
  readonly surface = ADAPTER_CAPABILITIES['web-process'].surface;
  readonly capabilities: PreviewAdapter['capabilities'] = ADAPTER_CAPABILITIES['web-process'].capabilities;
  private readonly processes = new Map<string, Run>();
  /** Each project's last queued launch or stop: they run one at a time per project, never overlapping. */
  private readonly lanes = new Map<string, Promise<void>>();

  /** Where the project's running process answers, or null when it is not running. */
  async upstream(projectId: string): Promise<string | null> {
    const run = this.processes.get(projectId);
    return run && run.exit === undefined ? run.upstream : null;
  }

  /**
   * Runs the config's entry service in `folder` on a free loopback port, replacing any process the project had, and resolves once the
   * port answers, the process exits, or `START_MS` passes. A process stopped or replaced while it starts is no failure.
   */
  async start(projectId: string, request: PreviewStart): Promise<Status> {
    // refused before the running preview is halted, so a bad config never takes down a live one
    const service = entryOf(request.config);
    const cwd = folderOf(request.folder, service.cwd);
    const run = await this.serial(projectId, async () => {
      await this.halt(projectId);
      const launched = await launch(request, service, cwd);
      this.processes.set(projectId, launched);
      return launched;
    });
    await waitHealthy(run);
    if (run.exit !== undefined && !run.stopping) {
      throw new PreviewError('failed', `The preview ${run.exit.reason}: ${run.logs.slice(-5).join(' / ')}`);
    }
    return this.status(projectId);
  }

  async stop(projectId: string): Promise<Status> {
    await this.serial(projectId, () => this.halt(projectId));
    return { state: 'stopped', services: [] };
  }

  /** Running and answering on its port, starting while it does not yet, failed once it exited of itself. */
  async status(projectId: string): Promise<Status> {
    const run = this.processes.get(projectId);
    if (!run) return { state: 'stopped', services: [] };
    let state: Status['state'];
    if (run.exit !== undefined) state = run.stopping || run.exit.code === 0 ? 'stopped' : 'failed';
    else state = (await answers(run.upstream)) ? 'running' : 'starting';
    return { state, services: [{ name: SERVICE, state }] };
  }

  /** A plain process cannot reload in place: it is restarted with what it was started with. */
  async refresh(projectId: string): Promise<Status> {
    const run = this.processes.get(projectId);
    if (!run) throw new PreviewError('conflict', 'The preview is not running');
    return this.start(projectId, run.request);
  }

  async logs(projectId: string, query: LogsQuery): Promise<{ lines: string[] }> {
    if (query.service !== undefined && query.service !== SERVICE) throw new PreviewError('notFound', `The preview has no service ${query.service}`);
    const logs = this.processes.get(projectId)?.logs ?? [];
    return { lines: logs.slice(-(query.lines ?? LOG_LINES)) };
  }

  async snapshot(projectId: string, request: { path?: string }): Promise<{ url: string; snapshot: string }> {
    return snapshotPage(await this.upstream(projectId), request.path);
  }

  /** Refused: a local process has no container to confine a command to, and the server never runs an agent's command itself. */
  exec(): Promise<{ exitCode: number; output: string }> {
    return Promise.reject(new PreviewError('invalid', 'A web-process preview has no service to run a command in; run it in your own shell'));
  }

  /** Stops every process this adapter started or is starting, as the server shuts down, so none outlives it. */
  async stopAll(): Promise<void> {
    const projects = new Set([...this.processes.keys(), ...this.lanes.keys()]);
    await Promise.all([...projects].map((projectId) => this.stop(projectId)));
  }

  /** Ends the project's process, if any; only that same run is forgotten. Called only inside the project's lane. */
  private async halt(projectId: string): Promise<void> {
    const run = this.processes.get(projectId);
    if (!run) return;
    run.stopping = true;
    await end(run);
    if (this.processes.get(projectId) === run) this.processes.delete(projectId);
  }

  /** Runs `work` after every launch or stop queued before it for the same project. */
  private serial<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.lanes.get(projectId) ?? Promise.resolve()).then(work);
    const settled = turn.then(
      () => undefined,
      () => undefined,
    );
    this.lanes.set(projectId, settled);
    void settled.then(() => {
      if (this.lanes.get(projectId) === settled) this.lanes.delete(projectId);
    });
    return turn;
  }
}

type WebProcessConfig = Extract<PreviewConfig, { kind: 'web-process' }>;
type Service = WebProcessConfig['services'][number];

/** The service the page is shown from: the one marked entry, else the first. */
function entryOf(config: PreviewConfig): Service {
  if (config.kind !== 'web-process') throw new PreviewError('invalid', `A web-process preview cannot run a ${config.kind} config`);
  const entry = config.services.find((service) => service.entry === true) ?? config.services[0];
  if (entry === undefined) throw new PreviewError('invalid', 'The preview has no service to run');
  return entry;
}

/** `cwd` (relative to `folder`, default its root) as an absolute folder, refused when it leaves `folder`. */
function folderOf(folder: string, cwd: string | undefined): string {
  const inside = resolve(folder, cwd ?? '.');
  const way = relative(folder, inside);
  if (way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way)) throw new PreviewError('invalid', `The service's folder ${cwd ?? ''} is outside the project`);
  return inside;
}

/** Spawns `service` (the request's entry) in `cwd` as its own process group, on a loopback port given as `$PORT`: a free one unless it names one. */
async function launch(request: PreviewStart, service: Service, cwd: string): Promise<Run> {
  const port = typeof service.port === 'number' ? service.port : await freePort();
  const child = spawn(service.command, {
    cwd,
    shell: true,
    // its own process group, so stopping it stops what the shell started too
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...productEnv(), ...service.env, PORT: String(port), HOST: '127.0.0.1' },
  });
  const run: Run = { child, request, upstream: `http://127.0.0.1:${port}`, logs: [], exited: exitOf(child), exit: undefined, stopping: false };
  void run.exited.then((exit) => (run.exit = exit));
  collect(child, run.logs);
  return run;
}

/** The server's environment without its own `RELAY_*` settings (tokens among them): the product never sees those. */
function productEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('RELAY_')));
}

/** A loopback port nothing listens on, as the operating system hands one out. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function exitOf(child: ChildProcess): Promise<Exit> {
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, reason: code === null ? `was ended by ${signal ?? 'a signal'}` : `exited with ${code}` }));
    // a service whose folder is missing never spawns: it is reported as exited, with why
    child.on('error', (error) => resolve({ code: null, reason: `could not be started (${error.message})` }));
  });
}

/** Keeps the child's output lines in `logs`, at most `LOG_LINES` of them. */
function collect(child: ChildProcess, logs: string[]): void {
  const keep = (lines: string[]): void => {
    logs.push(...lines);
    if (logs.length > LOG_LINES) logs.splice(0, logs.length - LOG_LINES);
  };
  for (const stream of [child.stdout, child.stderr]) {
    let partial = '';
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      keep(lines);
    });
    // a last line with no newline after it is kept too
    stream?.on('end', () => {
      if (partial !== '') keep([partial]);
    });
  }
}

async function waitHealthy(run: Run): Promise<void> {
  const deadline = Date.now() + START_MS;
  while (run.exit === undefined && Date.now() < deadline) {
    if (await answers(run.upstream)) return;
    await Promise.race([run.exited, new Promise((resolve) => setTimeout(resolve, PROBE_MS))]);
  }
}

/** Whether anything answers HTTP at `upstream`: any status counts, a redirect is not followed. */
async function answers(upstream: string): Promise<boolean> {
  try {
    const answer = await fetch(upstream, { redirect: 'manual', signal: AbortSignal.timeout(1_000) });
    await answer.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/** Ends the child's process group: asked to stop, then killed if it has not exited within `STOP_MS`. */
async function end(run: Run): Promise<void> {
  if (run.exit !== undefined) return;
  signal(run.child, 'SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), STOP_MS)));
  const outcome = await Promise.race([run.exited, late]);
  clearTimeout(timer);
  if (outcome === 'late') {
    signal(run.child, 'SIGKILL');
    await run.exited;
  }
}

/** Signals the child's whole process group, by the direct child's PID; one already gone is left alone. */
function signal(child: ChildProcess, name: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    globalThis.process.kill(-child.pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
