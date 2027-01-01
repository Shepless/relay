// The local web-process preview adapter: plain, non-Docker services (1 to 8) run straight from the project's folder (or a
// branch's worktree), each as its own process group. The entry service is shown; each is given `$PORT`. Every service is
// tracked strictly by the direct child the server spawned and an HTTP or TCP probe of its port: no `lsof`, no port scan.
import { ADAPTER_CAPABILITIES, withDetails, type PreviewAdapter, type PreviewConfig, type PreviewStart, type ProblemReason } from '@relay-v3/contract';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { problemArgs } from '../ws/project-served';
import { PreviewError } from './errors';
import { collectLines, endGroup, exitOf, failureText, freePorts, Lanes, productEnv, Ring, stopEach, vettedFolder, type Exit } from './local-process';
import { snapshotPage } from './snapshot';

type Adapter = PreviewAdapter;
type Status = Awaited<ReturnType<Adapter['status']>>;
type RunState = Status['state'];
type LogsQuery = Parameters<Adapter['logs']>[1];
type WebProcessConfig = Extract<PreviewConfig, { kind: 'web-process' }>;
type ServiceConfig = WebProcessConfig['services'][number];

/** The most log lines kept per service, and for all of them merged: older ones are dropped as new ones come. */
const LOG_LINES = 1_000;
const SERVICES_MAX = 8;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** How long started services have to answer on their ports before they are reported still starting. */
const START_MS = 60_000;
const PROBE_MS = 100;
/** How long a service may answer on `::1` alone, in case it binds IPv4 just after, before that is reported. */
const IPV6_GRACE_MS = 3_000;

/** What is known of a service before it runs: its config and the real folder it runs in. */
interface Spec {
  readonly config: ServiceConfig;
  readonly cwd: string;
}

/** A service as vetted for a start: the port it names, or null when the host picks one. */
interface Planned extends Spec {
  readonly port: number | null;
}

/** One running service: the direct child, its port and its own recent output. */
interface Service extends Spec {
  readonly name: string;
  readonly port: number;
  readonly child: ChildProcess;
  readonly startedAt: number;
  readonly logs: Ring;
  /** Resolves once the child has exited (or failed to spawn). */
  readonly exited: Promise<Exit>;
  /** How it ended; undefined while it runs. */
  exit: Exit | undefined;
  /** Set once it is ended on purpose (asked to, or replaced): its exit is then no failure. */
  stopping: boolean;
  /** How long after it started it was first ready, undefined until then. */
  readyMs: number | undefined;
  /** Whether another program already listened on `::1` at this port before the service was spawned: `::1` then says nothing of it. */
  readonly ipv6Taken: boolean;
  /** When it was first seen listening on IPv6 loopback but not IPv4. */
  ipv6Since?: number;
  /** Set once that has lasted: Relay cannot reach it, so it has failed though its process runs. */
  ipv6Only?: boolean;
}

/** One project's preview: its services, what it was started with and the output of all of them. */
interface Run {
  readonly request: PreviewStart;
  /** The name of the service the page is shown from. */
  readonly entry: string;
  readonly services: Service[];
  readonly merged: Ring;
  readonly startedAt: number;
  /** Set once a service failed to start and the others were ended; it stays readable until it is stopped or started again. */
  halted: boolean;
}

export class WebProcessAdapter implements PreviewAdapter {
  readonly kind = 'web-process';
  readonly surface = ADAPTER_CAPABILITIES['web-process'].surface;
  readonly capabilities: PreviewAdapter['capabilities'] = ADAPTER_CAPABILITIES['web-process'].capabilities;
  private readonly processes = new Map<string, Run>();
  private readonly lanes = new Lanes();

  constructor(private readonly ipv6GraceMs: number = IPV6_GRACE_MS) {}

  /** Where the project's entry service answers, or null when it is not running. */
  async upstream(slotKey: string): Promise<string | null> {
    const run = this.processes.get(slotKey);
    const entry = run?.services.find((service) => service.name === run.entry);
    return run && !run.halted && entry && entry.exit === undefined ? upstreamOf(entry) : null;
  }

  /**
   * Runs the config's services in `folder`, replacing any the project had, and resolves once they are ready, one has
   * exited, or `START_MS` passes. A config that cannot run is refused before the running preview is touched; services
   * stopped or replaced while they start are no failure.
   */
  async start(slotKey: string, request: PreviewStart): Promise<Status> {
    const planned = plan(request);
    const run = await this.lanes.run(slotKey, async () => {
      await this.halt(slotKey);
      const launched = await launch(planned, request);
      this.processes.set(slotKey, launched);
      return launched;
    });
    await waitReady(run, run.services, this.ipv6GraceMs);
    const crashed = run.services.find((service) => crashedIn(run, service));
    if (crashed) throw await abandon(run, crashed);
    return this.status(slotKey);
  }

  async stop(slotKey: string): Promise<Status> {
    await this.lanes.run(slotKey, () => this.halt(slotKey));
    return { state: 'stopped', services: [] };
  }

  /** Each service's state, and the preview's: failed when one failed, starting while one does, running once all do. */
  async status(slotKey: string): Promise<Status> {
    const run = this.processes.get(slotKey);
    if (!run) return { state: 'stopped', services: [] };
    const rows = await Promise.all(run.services.map(async (service) => ({ service, state: await stateOf(run, service) })));
    const failed = rows.find((row) => row.state === 'failed');
    return {
      state: run.halted || failed ? 'failed' : overall(rows.map((row) => row.state)),
      services: rows.map(({ service, state }) => ({
        name: service.name,
        state,
        port: service.port,
        pid: service.child.pid ?? null,
        exitCode: service.exit?.code ?? null,
        entry: service.name === run.entry,
        detail: state === 'failed' ? describeFailure(service) : null,
      })),
      startedAt: run.startedAt,
      steps: stepsOf(run),
      ...(failed ? { lastError: describeFailure(failed.service) } : {}),
    };
  }

  /** A plain process cannot reload in place: the services are restarted with what they were started with. */
  async refresh(slotKey: string): Promise<Status> {
    return this.start(slotKey, this.live(slotKey).request);
  }

  /** Restarts one service in place, on its own port, and leaves the others as they are. */
  async restartService(slotKey: string, name: string): Promise<Status> {
    const run = this.live(slotKey);
    const spawned = await this.lanes.run(slotKey, async () => {
      const index = run.services.findIndex((service) => service.name === name);
      const previous = run.services[index];
      if (previous === undefined) throw new PreviewError('notFound', `The preview has no service ${name}`);
      if (this.processes.get(slotKey) !== run || run.halted) throw new PreviewError('conflict', 'The preview changed while the service was restarting');
      await endService(previous);
      const next = spawnService(run, previous, { port: previous.port, ipv6Taken: await listening(previous.port, '::1') }, previous.logs);
      run.services[index] = next;
      return next;
    });
    await waitReady(run, [spawned], this.ipv6GraceMs);
    if (crashedIn(run, spawned)) throw new PreviewError('failed', ...failureOf(spawned));
    return this.status(slotKey);
  }

  /** The service's lines, or the merged lines of all of them (each tagged with its service) when none is named. */
  async logs(slotKey: string, query: LogsQuery): Promise<{ lines: string[] }> {
    const run = this.processes.get(slotKey);
    if (!run) return { lines: [] };
    const ring = query.service === undefined ? run.merged : run.services.find((service) => service.name === query.service)?.logs;
    if (!ring) throw new PreviewError('notFound', `The preview has no service ${query.service}`);
    return { lines: ring.tail(query.lines ?? LOG_LINES) };
  }

  async clearLogs(slotKey: string): Promise<void> {
    const run = this.processes.get(slotKey);
    run?.merged.clear();
    for (const service of run?.services ?? []) service.logs.clear();
  }

  async snapshot(slotKey: string, request: { path?: string }): Promise<{ url: string; snapshot: string }> {
    return snapshotPage(await this.upstream(slotKey), request.path);
  }

  /** Refused: a local process has no container to confine a command to, and the server never runs an agent's command itself. */
  exec(): Promise<{ exitCode: number; output: string }> {
    return Promise.reject(new PreviewError('invalid', 'A web-process preview has no service to run a command in; run it in your own shell'));
  }

  /** Stops every process this adapter started or is starting, as the server shuts down, so none outlives it. */
  async stopAll(): Promise<void> {
    await stopEach([...this.processes.keys(), ...this.lanes.busy()], (slotKey) => this.stop(slotKey));
  }

  /** The project's preview that can still be acted on: one that is not running, or was abandoned after a failed start, cannot. */
  private live(slotKey: string): Run {
    const run = this.processes.get(slotKey);
    if (!run) throw new PreviewError('conflict', 'The preview is not running');
    if (run.halted) throw new PreviewError('conflict', 'The preview failed to start; start it again');
    return run;
  }

  /** Ends the project's services, if any; only that same run is forgotten. Called only inside the project's lane. */
  private async halt(slotKey: string): Promise<void> {
    const run = this.processes.get(slotKey);
    if (!run) return;
    await endAll(run);
    if (this.processes.get(slotKey) === run) this.processes.delete(slotKey);
  }
}

/** The vetted services of a start, refused when they cannot run together. Nothing is started or stopped here. */
function plan(request: PreviewStart): { services: Planned[]; entry: string } {
  const { config, folder } = request;
  if (config.kind !== 'web-process') throw new PreviewError('invalid', `A web-process preview cannot run a ${config.kind} config`);
  const { services } = config;
  if (services.length < 1 || services.length > SERVICES_MAX) throw new PreviewError('invalid', `A preview runs 1 to ${SERVICES_MAX} services, not ${services.length}`);
  const names = new Set<string>();
  const ports = new Map<number, string>();
  const planned = services.map((service) => {
    if (!SERVICE_NAME.test(service.name)) throw new PreviewError('invalid', `${service.name} is not a service name (letters, digits, "_", "." or "-", at most 64 characters)`);
    if (names.has(service.name)) throw new PreviewError('invalid', `Two services are named ${service.name}`);
    names.add(service.name);
    if (service.command.trim() === '') throw new PreviewError('invalid', `The ${service.name} service has no command`);
    return { config: service, cwd: vettedFolder(folder, service.cwd), port: portOf(service, ports) };
  });
  const entries = services.filter((service) => service.entry === true);
  if (entries.length > 1) throw new PreviewError('invalid', 'At most one service may be the entry');
  return { services: planned, entry: (entries[0] ?? services[0])?.name ?? '' };
}

/** The port `service` names (null: the host picks one), recorded in `taken` and refused when another service has it. */
function portOf(service: ServiceConfig, taken: Map<number, string>): number | null {
  const { port } = service;
  if (typeof port !== 'number') return null;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new PreviewError('invalid', `${port} is not a port (1 to 65535)`);
  const other = taken.get(port);
  if (other !== undefined) throw new PreviewError('invalid', `Port ${port} is already used by ${other} — use $PORT or another port.`);
  taken.set(port, service.name);
  return port;
}

/** Spawns every planned service on its port, a free one unless it names one; any failure ends those already spawned. */
async function launch(planned: { services: Planned[]; entry: string }, request: PreviewStart): Promise<Run> {
  const named = new Set(planned.services.flatMap((service) => (service.port === null ? [] : [service.port])));
  const free = await freePorts(planned.services.length - named.size, named);
  const run: Run = { request, entry: planned.entry, services: [], merged: new Ring(LOG_LINES), startedAt: Date.now(), halted: false };
  const slots = await Promise.all(planned.services.map(async (service) => {
    const port = service.port ?? free.shift();
    if (port === undefined) throw new PreviewError('failed', 'No free port was found for the preview');
    return { service, slot: { port, ipv6Taken: await listening(port, '::1') } };
  }));
  try {
    for (const { service, slot } of slots) run.services.push(spawnService(run, service, slot, new Ring(LOG_LINES)));
  } catch (error) {
    await endAll(run);
    throw error;
  }
  return run;
}

/** Spawns one service as its own process group, on loopback port `port` given as `$PORT`. */
function spawnService(run: Run, { config, cwd }: Spec, { port, ipv6Taken }: Pick<Service, 'port' | 'ipv6Taken'>, logs: Ring): Service {
  const child = spawn(config.command, {
    cwd,
    shell: true,
    // its own process group, so stopping it stops what the shell started too
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...productEnv(), ...config.env, PORT: String(port), HOST: '127.0.0.1' },
  });
  const service: Service = { name: config.name, config, cwd, port, ipv6Taken, child, startedAt: Date.now(), logs, exited: exitOf(child), exit: undefined, stopping: false, readyMs: undefined };
  void service.exited.then((exit) => (service.exit = exit));
  collectLines(child, (line) => {
    logs.push(line);
    run.merged.push(`[${service.name}] ${line}`);
  });
  return service;
}

const upstreamOf = (service: Service): string => `http://127.0.0.1:${service.port}`;

/** Whether the service has exited of itself and that is a failure: its entry exiting at all, any other exiting non-zero. */
const crashedIn = (run: Run, service: Service): boolean =>
  service.ipv6Only === true || (service.exit !== undefined && !service.stopping && (service.name === run.entry || service.exit.code !== 0));

/** Whether the service is up: the entry answers HTTP, one with a named port accepts connections, any other is up while it runs. */
async function isReady(run: Run, service: Service): Promise<boolean> {
  if (service.name === run.entry) return answers(upstreamOf(service));
  return typeof service.config.port === 'number' ? listening(service.port) : true;
}

/** Readiness is a startup fact: once up, a live child stays running however slowly its page answers. */
async function stateOf(run: Run, service: Service): Promise<RunState> {
  if (service.exit !== undefined) return crashedIn(run, service) ? 'failed' : 'stopped';
  if (service.readyMs !== undefined) return 'running';
  if (!(await isReady(run, service))) return service.ipv6Only ? 'failed' : 'starting';
  service.ipv6Only = false;
  service.readyMs = Date.now() - service.startedAt;
  return 'running';
}

const overall = (states: readonly RunState[]): RunState => {
  if (states.every((state) => state === 'stopped')) return 'stopped';
  return states.includes('starting') ? 'starting' : 'running';
};

/** The startup steps: the folder, then each service until it is ready. */
function stepsOf(run: Run): NonNullable<Status['steps']> {
  const services = run.services.map((service) => {
    const state = service.readyMs !== undefined ? ('done' as const) : crashedIn(run, service) ? ('failed' as const) : ('running' as const);
    return { label: `${service.name} ${service.readyMs === undefined ? 'starting' : 'listening'}`, state, durationMs: service.readyMs ?? null };
  });
  return [{ label: 'Worktree ready', state: 'done' }, ...services];
}

/** The exit codes a shell answers when the command cannot be executed (126) or is not found (127), or when a signal ended what it ran (128 + the signal). */
const UNRUNNABLE = new Set([126, 127]);
const SIGNALLED = new Set([130, 137, 143]);

function reasonFor({ exit, ipv6Only }: Service): ProblemReason {
  if (ipv6Only) return 'preview_ipv6_only';
  if (exit?.unstarted || UNRUNNABLE.has(exit?.code ?? 0)) return 'preview_command_missing';
  return exit?.signal || SIGNALLED.has(exit?.code ?? 0) ? 'preview_service_killed' : 'preview_service_crashed';
}

/** Why a service failed, in plain words; its exit and last output ride along as technical detail. */
function failureOf(service: Service): ReturnType<typeof problemArgs> {
  const raw = `The ${service.name} service ${failureText(service.ipv6Only ? `listens only on [::1]:${service.port}` : (service.exit?.reason ?? 'failed'), service.logs.tail())}`;
  return problemArgs(reasonFor(service), { service: service.name, port: service.port }, raw);
}

const describeFailure = (service: Service): string => {
  const [sentence, { detail }] = failureOf(service);
  return withDetails(sentence, detail);
};

/** Ends what a failed start left running, keeps the run to read, and returns the failure to report. */
async function abandon(run: Run, crashed: Service): Promise<PreviewError> {
  run.halted = true;
  const failure = new PreviewError('failed', ...failureOf(crashed));
  await endAll(run);
  return failure;
}

/** Resolves once every target is ready or has exited, as soon as one has crashed, or after `START_MS`. */
async function waitReady(run: Run, targets: readonly Service[], ipv6GraceMs: number): Promise<void> {
  const deadline = Date.now() + START_MS;
  for (;;) {
    await Promise.all(
      targets.map(async (service) => {
        if (service.exit !== undefined || service.readyMs !== undefined) return;
        if (await isReady(run, service)) service.readyMs = Date.now() - service.startedAt;
        else if (!service.ipv6Taken) await watchIpv6(service, ipv6GraceMs);
      }),
    );
    const settled = targets.every((service) => service.exit !== undefined || service.readyMs !== undefined);
    if (settled || targets.some((service) => crashedIn(run, service)) || Date.now() >= deadline) return;
    // Only still-running services: an exited one's promise is already settled and would spin this loop.
    await Promise.race([...targets.filter((service) => service.exit === undefined).map((service) => service.exited), sleep(PROBE_MS)]);
  }
}

/** Marks a service that has been listening on `::1` but not `127.0.0.1` for `graceMs`. */
async function watchIpv6(service: Service, graceMs: number): Promise<void> {
  if ((await listening(service.port)) || !(await listening(service.port, '::1'))) {
    delete service.ipv6Since;
    return;
  }
  service.ipv6Since ??= Date.now();
  service.ipv6Only = Date.now() - service.ipv6Since >= graceMs;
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

/** Whether something accepts connections on loopback `port`. */
function listening(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host });
    const finish = (up: boolean): void => {
      socket.destroy();
      done(up);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Ends one service's whole process group, also when its shell has exited and left what it started running. */
async function endService(service: Service): Promise<void> {
  if (service.exit === undefined) service.stopping = true;
  await endGroup(service.child, service.exited);
}

const endAll = async (run: Run): Promise<void> => {
  await Promise.all(run.services.map(endService));
};
