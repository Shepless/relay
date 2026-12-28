// Worker machines as the owner manages them (`global.workers`), and the ways a new machine joins: a pairing code, a join
// request the owner approves, or setup over SSH. Codes, requests and setups live only in this process's memory: a
// restart simply voids them.
import { AI_TOOL_LABELS, compareSemver, isLoopbackUrl, parseSemver, problem, WORKER_PATHS, type RpcHandler, type RpcInput, type RpcOutput, type WorkerCapabilities, type WorkerId } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomBytes, randomUUID } from 'node:crypto';
import { HttpError, type RouteHandlers } from '../http/router';
import type { WorkerSignIns } from '../worker/auth';
import type { WorkerLink } from '../worker/link';
import { bootstrapOverSsh, normalizeSshTarget, runSsh, SSH_STEPS, workerOrigin, type RunSsh } from '../worker/ssh-bootstrap';
import type { ActiveJob, Overruled } from '../ws/fleet-work';
import { CodedError } from '../ws/project-served';
import { machineNameOf, type createLocalHost } from './local-host';
import type { CliVersions } from './cli-versions';
import { createJoinRequests } from './worker-joins';
import { workerSlots } from './worker-pool';

const CODE_TTL_MS = 10 * 60_000;
/** Codes that may be waiting at once; issuing past this voids the oldest. */
const MAX_CODES = 8;
const DEFAULT_NAME = 'Remote worker';
/** Log lines read when none are asked for. */
const DEFAULT_LOG_LINES = 200;
/** SSH setups running at once, and how many finished or running ones are kept to show. */
const MAX_RUNNING_SETUPS = 4;
const MAX_SETUPS = 8;
/** An automatic update that could not go yet (release still publishing, jobs running) is tried again this often, for this long; time spent busy does not count. */
const UPDATE_RETRY_MS = 2 * 60_000;
const UPDATE_GIVE_UP_MS = 20 * 60_000;
/** The Workers panel polls every few seconds: running jobs are re-read at most this often, and the slower Check Health counts less often still. */
const JOBS_FRESH_MS = 5_000;
const RELIABILITY_FRESH_MS = 60_000;

/** An AI tool as the owner knows it; the base tools (git, node, ...) are already named plainly. */
const toolLabel = (tool: string): string => (Object.hasOwn(AI_TOOL_LABELS, tool) ? AI_TOOL_LABELS[tool as keyof typeof AI_TOOL_LABELS] : tool);

type CachedEnv = NonNullable<WorkerCapabilities['cachedEnvs']>[number];

/** `env` with its project and name filled in from its own marker, else from the same key's cached copy on this computer; a name that is only the ID is no name. */
function namedEnv(env: CachedEnv, local: CachedEnv | undefined, nameOf: ((projectId: string) => string) | undefined): CachedEnv {
  const known = env.projectId === undefined ? local : undefined;
  const projectId = env.projectId ?? known?.projectId;
  const resolved = projectId === undefined ? undefined : nameOf?.(projectId);
  const projectName = env.projectName ?? known?.projectName ?? (resolved === projectId ? undefined : resolved);
  return { ...env, ...(projectId ? { projectId } : {}), ...(projectName ? { projectName } : {}) };
}

type Pairing = NonNullable<RpcOutput<'global.workers'>['pairing']>;
type LiveJob = NonNullable<NonNullable<RpcOutput<'global.workers'>['workers'][number]['liveJobs']>[number]>;
type Setup = RpcOutput<'global.workers'>['setups'][number];
type SshSetup = Extract<RpcInput<'global.workers'>, { op: 'sshSetup' }>;

interface WorkerControlOptions {
  readonly workers: GlobalStore['workers'];
  /** The jobs each worker is running now, as the lease arbiter holds them. */
  readonly load?: () => ReadonlyMap<string, number>;
  readonly signIns?: WorkerSignIns;
  readonly link?: Pick<WorkerLink, 'reprobe' | 'logs' | 'installTool' | 'provision' | 'dropAdmin' | 'isProvisioning' | 'telemetry' | 'update' | 'channel' | 'onSignedIn'>;
  readonly now?: () => number;
  /** Runs `run` once after `ms`; returns the call that cancels it. */
  readonly schedule?: (run: () => void, ms: number) => () => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly ssh?: RunSsh;
  /** This server's release, which an SSH setup installs on the worker. */
  readonly version?: string;
  /** This computer as a worker: its load, capabilities and one-click installs. */
  readonly localHost?: ReturnType<typeof createLocalHost>;
  /** Relay's public SSH key (null when none can be made); read once, then kept. */
  readonly sshPublicKey?: () => Promise<string | null>;
  /** This server's uptime, its awake and total project engines, and its disk. */
  readonly hostStats?: () => Pick<NonNullable<RpcOutput<'global.workers'>['localHost']>, 'uptimeMs' | 'activeEngines' | 'totalEngines' | 'disk'>;
  /** What the open project engines know of the fleet: the jobs running now, the workers whose checks were overruled, and project names. */
  readonly fleet?: {
    readonly jobs: () => Promise<readonly ActiveJob[]>;
    readonly overruled: () => Promise<Overruled>;
    readonly projectName: (projectId: string) => string;
  };
  /** This computer's job limit when unpressed, and why it is lower now. */
  readonly localLimit?: () => { readonly baseSlots: number; readonly throttleReason?: 'cpu' | 'memory' | 'pressure' };
  /** The newest published version of each AI CLI workers install. */
  readonly cliVersions?: CliVersions;
  /** The machines waiting to join changed. */
  readonly onJoinRequests?: () => void;
}

type SignInOp = Extract<RpcInput<'global.workers'>, { op: 'signIn' | 'signInCode' | 'signInCancel' | 'signOut' }>;
const isSignInOp = (input: RpcInput<'global.workers'>): input is SignInOp =>
  input.op === 'signIn' || input.op === 'signInCode' || input.op === 'signInCancel' || input.op === 'signOut';

type LocalOp = Extract<RpcInput<'global.workers'>, { op: 'provisionLocal' | 'reprobeLocal' }>;
const isLocalOp = (input: RpcInput<'global.workers'>): input is LocalOp => input.op === 'provisionLocal' || input.op === 'reprobeLocal';

/** The ops the worker machine itself answers. */
type MachineOp = Extract<RpcInput<'global.workers'>, { op: 'reprobe' | 'logs' | 'installTool' | 'provision' | 'dropAdmin' | 'update' }>;
const isMachineOp = (input: RpcInput<'global.workers'>): input is MachineOp =>
  input.op === 'reprobe' || input.op === 'logs' || input.op === 'installTool' || input.op === 'provision' || input.op === 'dropAdmin' || input.op === 'update';
type MachineAnswer = Pick<RpcOutput<'global.workers'>, 'logs' | 'installResult' | 'provisionResult' | 'adminResult' | 'updateResult'>;

/** Refuses an op the worker's daemon is too old to answer: it would drop its connection on it. */
function assertAnswers({ name, capabilities: can }: { readonly name: string; readonly capabilities: WorkerCapabilities | null }, input: Exclude<MachineOp, { op: 'update' }>): void {
  if (!can?.diagnostics || (input.op === 'installTool' && !can.toolInstall)) {
    throw new CodedError('conflict', `Update ${name} to re-probe it, read its logs or install tools on it from here`);
  }
  if ((input.op === 'provision' || (input.op === 'installTool' && (input.tool === 'agy' || input.tool === 'copilot'))) && !can.provision) {
    throw new CodedError('conflict', `Update ${name} to install Gemini, Copilot or every missing tool on it from here`);
  }
  if (input.op === 'dropAdmin' && can.admin === undefined) throw new CodedError('conflict', `Update ${name} to remove its admin rights from here`);
}

/** Whether release `worker` is older than `server`; a version that is not a release (a source build) is never. */
function isBehind(worker: string | undefined, server: string): boolean {
  const have = worker === undefined ? null : parseSemver(worker);
  const want = parseSemver(server);
  return have !== null && want !== null && compareSemver(have, want) < 0;
}

const scheduleTimeout = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
};
const sleepFor = (ms: number): Promise<void> => new Promise((done) => void setTimeout(done, ms).unref());

function originOf(serverUrl: string): string {
  const origin = workerOrigin(serverUrl);
  if (origin === null) throw new CodedError('invalid', 'The server address must be an http:// or https:// address');
  return origin;
}

const joinCommand = (serverUrl: string | undefined): string => `relay worker pair ${serverUrl === undefined ? '<server-url>' : originOf(serverUrl)}`;

export function createWorkerControl({
  workers, load = () => new Map<string, number>(), signIns, link, now = Date.now, schedule = scheduleTimeout, sleep = sleepFor, ssh = runSsh,
  version = '', localHost, sshPublicKey, hostStats, cliVersions, fleet, localLimit, onJoinRequests = () => undefined,
}: WorkerControlOptions) {
  /** Unredeemed codes, oldest first. */
  const codes = new Map<string, { readonly name: string; readonly expiresAt: number; readonly redeemed?: (workerId: WorkerId) => void }>();
  /** SSH setups, oldest first. */
  const setups = new Map<string, Setup>();
  const stopping = new AbortController();
  /** What an update frame asks for: workers put their own `v` before it in release URLs, and installed ones do not strip one. */
  const release = version.replace(/^v+/, '');
  /** Cancels the automatic update still waiting to be tried for each worker. */
  const updating = new Map<string, () => void>();

  const issue = (name = DEFAULT_NAME, serverUrl?: string, redeemed?: (workerId: WorkerId) => void): Pairing => {
    const command = joinCommand(serverUrl);
    for (const [code, pending] of codes) if (pending.expiresAt <= now()) codes.delete(code);
    const oldest = codes.keys().next().value;
    if (codes.size >= MAX_CODES && oldest !== undefined) codes.delete(oldest);
    const code = randomBytes(12).toString('base64url');
    const expiresAt = now() + CODE_TTL_MS;
    codes.set(code, { name, expiresAt, ...(redeemed ? { redeemed } : {}) });
    return { code, expiresAt, command };
  };

  /** Trades a live code for a new worker's identity; the code is spent whether or not anything after it succeeds. */
  const redeem = (code: string): { workerId: WorkerId; credential: string } => {
    const pending = codes.get(code);
    codes.delete(code);
    if (!pending || pending.expiresAt <= now()) throw new HttpError(401, 'That pairing code is wrong, used or expired');
    const identity = admit(pending.name);
    pending.redeemed?.(identity.workerId);
    return identity;
  };

  const admit = (name: string): { workerId: WorkerId; credential: string } => {
    const workerId = randomUUID() as WorkerId;
    const credential = randomBytes(32).toString('base64url');
    workers.create({ id: workerId, name, credential });
    return { workerId, credential };
  };

  const joins = createJoinRequests({ admit, now, schedule, onChange: onJoinRequests });

  /** Starts a setup and returns at once; its steps are read back from `list`. */
  const startSetup = ({ host, name, serverUrl }: SshSetup): void => {
    const origin = originOf(serverUrl);
    if (isLoopbackUrl(origin)) throw new CodedError('invalid', 'That server address only works on the Relay computer itself; give one the new machine can reach');
    // the owner's own text stays the setup's identity so the dialog finds its progress; bootstrap adds the default user itself
    if (normalizeSshTarget(host) === null) throw new CodedError('invalid', 'Give the machine as an IP address, user@host or an SSH alias');
    const running = [...setups.values()].filter((setup) => setup.status === 'running');
    if (running.some((setup) => setup.host === host)) throw new CodedError('conflict', `${host} is already being set up`);
    if (running.length >= MAX_RUNNING_SETUPS) throw new CodedError('conflict', 'Too many machines are being set up; wait for one to finish');
    const finished = [...setups.values()].find((setup) => setup.status !== 'running');
    if (setups.size >= MAX_SETUPS && finished) setups.delete(finished.id);

    const id = randomUUID();
    let at = 0;
    const save = (status: Setup['status'], error: string | null): void => {
      const stepStatus = (index: number): Setup['steps'][number]['status'] => {
        if (status === 'ready' || index < at) return 'done';
        if (index > at) return 'pending';
        return status === 'failed' ? 'failed' : 'running';
      };
      setups.set(id, { id, host, status, error, steps: SSH_STEPS.map((label, index) => ({ label, status: stepStatus(index) })) });
    };
    save('running', null);
    let workerId: WorkerId | undefined;
    let code: string | undefined;
    const pairing = () => {
      ({ code } = issue(name ?? host.slice(host.indexOf('@') + 1).slice(0, 64), undefined, (id) => void (workerId = id)));
      return { code, online: () => workers.list().some((worker) => worker.id === workerId && worker.status === 'online') };
    };
    /** Undoes this attempt's pairing, so a retry leaves no second worker behind. */
    const unpair = (): void => {
      if (stopping.signal.aborted) return; // shutting down: codes go with the process, and the store may be closed
      if (code !== undefined) codes.delete(code);
      if (workerId !== undefined) workers.revoke(workerId);
    };
    void bootstrapOverSsh({
      host, origin, version, pairing, run: ssh, sleep, signal: stopping.signal,
      onStep: (index) => { at = index; save('running', null); },
    }).then(
      () => save('ready', null),
      (error: unknown) => {
        save('failed', error instanceof Error ? error.message : String(error));
        unpair();
      },
    );
  };

  const find = (workerId: WorkerId) => {
    const worker = workers.list().find((each) => each.id === workerId);
    if (!worker) throw new CodedError('notFound', 'That computer is no longer paired with this Relay. Refresh the list.');
    return worker;
  };

  const signIn = async (input: SignInOp): Promise<void> => {
    const worker = find(input.workerId);
    if (worker.status === 'revoked') throw new CodedError('conflict', 'That worker has been revoked; pair the machine again');
    if (!signIns) throw new CodedError('notFound', 'This server cannot sign workers in');
    if (input.op === 'signInCode') return signIns.submit(worker.id, input.tool, input.code);
    if (input.op === 'signInCancel') return signIns.cancel(worker.id, input.tool);
    if (input.op === 'signOut') return signIns.signOut(worker, input.tool);
    const probed = worker.capabilities?.tools.find((each) => each.name === input.tool);
    if (!probed?.ready) throw new CodedError('conflict', `${AI_TOOL_LABELS[input.tool]} isn’t ready on ${worker.name}. Install it there first.`);
    if (probed.signedIn === undefined) throw new CodedError('conflict', `Update ${worker.name} before signing it in from here`);
    return signIns.start(worker, input.tool, input.methodId);
  };

  /** Has a worker switch to this server's release now; only a release build reports a version and can. */
  const updateNow = async (worker: ReturnType<typeof find>, reaches: NonNullable<typeof link>): Promise<MachineAnswer> => {
    if (worker.capabilities?.version === undefined) throw new CodedError('conflict', `${worker.name} runs a build that cannot update itself; reinstall it by hand`);
    const { ok, error } = await reaches.update(worker.id, release);
    return { updateResult: { workerId: worker.id, ok, error } };
  };

  /** Re-probes a worker, answers its recent log, or has it install an AI tool or whatever it is missing. */
  const askMachine = async (input: MachineOp): Promise<MachineAnswer> => {
    const worker = find(input.workerId);
    if (worker.status === 'revoked') throw new CodedError('conflict', 'That worker has been revoked; pair the machine again');
    if (!link) throw new CodedError('notFound', 'This server cannot reach workers');
    if (worker.status !== 'online') throw new CodedError('conflict', `${worker.name} is offline; try again once it has reconnected`);
    if (input.op === 'update') return updateNow(worker, link);
    assertAnswers(worker, input);
    if (input.op === 'provision') return { provisionResult: { workerId: worker.id, ...(await link.provision(worker.id, input.tools)) } };
    if (input.op === 'dropAdmin') {
      if (worker.capabilities?.admin !== 'relay_rule') throw new CodedError('conflict', `${worker.name} has no leftover Relay admin rights to remove`);
      return { adminResult: { workerId: worker.id, ...(await link.dropAdmin(worker.id)) } };
    }
    if (input.op === 'reprobe') {
      await link.reprobe(worker.id);
      return {};
    }
    if (input.op === 'installTool') return { installResult: { workerId: worker.id, tool: input.tool, ...(await link.installTool(worker.id, input.tool)) } };
    return { logs: { workerId: worker.id, ...(await link.logs(worker.id, input.lines ?? DEFAULT_LOG_LINES)), fetchedAt: now() } };
  };

  /** A per-machine setting: this computer's when `id` is left out, else the worker's, which must not be revoked. */
  const setMachine = (id: WorkerId | undefined, local: () => void, remote: (id: WorkerId) => boolean): void => {
    if (id === undefined) return local();
    find(id);
    if (!remote(id)) throw new CodedError('conflict', 'That worker has been revoked; pair the machine again');
  };

  /** Applies a change; a revoked worker's socket is then closed by the server's watch on the `workers` table. */
  const apply = (input: Exclude<RpcInput<'global.workers'>, SignInOp | MachineOp | LocalOp>): Pairing | undefined => {
    switch (input.op) {
      case 'list':
        return undefined;
      case 'pair':
        return issue(input.name, input.serverUrl);
      case 'revoke':
        find(input.workerId);
        workers.revoke(input.workerId); // revoking one already revoked changes nothing
        return undefined;
      case 'setPaused':
        find(input.workerId);
        if (!workers.setPaused(input.workerId, input.paused)) throw new CodedError('conflict', 'That worker has been revoked; pair the machine again');
        return undefined;
      case 'setLabels':
        setMachine(input.workerId, () => workers.setLocalLabels(input.labels), (id) => workers.setLabels(id, input.labels));
        return undefined;
      case 'setIgnoredTools':
        setMachine(input.workerId, () => workers.setLocalIgnoredTools(input.tools), (id) => workers.setIgnoredTools(id, input.tools));
        return undefined;
      case 'sshSetup':
        startSetup(input);
        return undefined;
      case 'approveJoin':
        joins.decide(input.requestId, 'approved');
        return undefined;
      case 'denyJoin':
        joins.decide(input.requestId, 'denied');
        return undefined;
    }
  };

  /** Keeps what `read` answered for `ttlMs`; a failed read is not kept, and the last good answer stands in for it. */
  const cached = <T>(read: () => Promise<T>, empty: T, ttlMs: number): (() => Promise<T>) => {
    let last: { readonly at: number; readonly value: T } | undefined;
    return async () => {
      if (last && now() - last.at < ttlMs) return last.value;
      try {
        last = { at: now(), value: await read() };
      } catch {
        // a project engine that cannot answer must not blank the machines list
      }
      return last?.value ?? empty;
    };
  };
  const liveJobs = fleet ? cached(fleet.jobs, [], JOBS_FRESH_MS) : async () => [];
  const overruled = fleet ? cached(fleet.overruled, new Map() as Overruled, RELIABILITY_FRESH_MS) : async () => new Map() as Overruled;

  /** The jobs running on one machine (`null`: this computer), as the owner reads them. */
  const jobsOn = (jobs: readonly ActiveJob[], workerId: string | null): LiveJob[] =>
    jobs.filter((job) => job.workerId === workerId).map(({ projectId, title, step, startedAt }) => ({ projectId, projectName: fleet?.projectName(projectId) ?? projectId, title, step, startedAt }));

  /**
   * Names a remote machine's saved tools: a marker that records its project gets the project's name, and one that does not
   * (cached before markers recorded it) takes the owner of the same key on this computer, whose project folder is known.
   */
  const namedEnvs = (envs: WorkerCapabilities['cachedEnvs']): WorkerCapabilities['cachedEnvs'] => {
    if (!envs) return envs;
    const here = new Map((localHost?.snapshot().capabilities?.cachedEnvs ?? []).map((each) => [each.key, each]));
    return envs.map((env) => namedEnv(env, here.get(env.key), fleet?.projectName));
  };

  const namedCapabilities = (found: WorkerCapabilities | null): { capabilities?: WorkerCapabilities } => {
    const cachedEnvs = namedEnvs(found?.cachedEnvs);
    return found && cachedEnvs ? { capabilities: { ...found, cachedEnvs } } : {};
  };

  const listed = async () => {
    const running = load();
    const [jobs, strikes] = await Promise.all([liveJobs(), overruled()]);
    return workers.list().map((worker) => {
      const slots = worker.capabilities ? workerSlots(worker.capabilities) : 0;
      const struck = strikes.get(worker.id);
      return {
        ...worker,
        ...namedCapabilities(worker.capabilities),
        running: running.get(worker.id) ?? 0,
        slots,
        baseSlots: slots,
        liveJobs: jobsOn(jobs, worker.id),
        ...(struck ? { reliability: { overruledSlices: struck.slices, lastSeenAt: worker.lastSeenAt } } : {}),
        signIns: signIns?.list(worker.id) ?? [],
        telemetry: link?.telemetry?.(worker.id) ?? null,
        provisioning: link?.isProvisioning(worker.id) ?? false,
      };
    });
  };

  /** Updates an older worker once it is idle, trying again while the release is still being published or it is busy; ends with its connection. */
  const autoUpdate = (workerId: string): void => {
    updating.get(workerId)?.();
    const channel = link?.channel(workerId);
    if (!link || !channel) return;
    let deadline = now() + UPDATE_GIVE_UP_MS;
    let cancelTimer = (): void => undefined;
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      cancelTimer();
      channel.signal.removeEventListener('abort', stop);
      if (updating.get(workerId) === stop) updating.delete(workerId);
    };
    updating.set(workerId, stop);
    if (channel.signal.aborted) return stop();
    channel.signal.addEventListener('abort', stop, { once: true });
    const retry = (): void => {
      if (stopped) return;
      if (now() + UPDATE_RETRY_MS > deadline) return stop();
      cancelTimer = schedule(attempt, UPDATE_RETRY_MS);
    };
    const attempt = (): void => {
      if (stopped) return;
      // a busy worker is not giving up on the release: long jobs must not use up the wait for it to be published
      if ((load().get(workerId) ?? 0) > 0) {
        deadline += UPDATE_RETRY_MS;
        return retry();
      }
      link.update(workerId, release).then(
        (answer) => (answer.ok || !answer.retryable ? stop() : retry()),
        () => stop(), // the worker left, or did not answer: its next connection tries again
      );
    };
    attempt();
  };
  const stopWatchingSignIns = link?.onSignedIn((workerId, workerVersion) => {
    if (isBehind(workerVersion, version)) autoUpdate(workerId);
  });

  const availableVersions = (): NonNullable<RpcOutput<'global.workers'>['availableVersions']> => cliVersions?.() ?? [];

  const localView = (jobs: readonly ActiveJob[]): RpcOutput<'global.workers'>['localHost'] => {
    if (!localHost) return undefined;
    const { running, slots, telemetry, capabilities, provisioning } = localHost.snapshot();
    return { name: machineNameOf(), version, running, slots, telemetry, capabilities, provisioning, labels: workers.localLabels(), ignoredTools: workers.localIgnoredTools(), liveJobs: jobsOn(jobs, null), baseSlots: slots, ...localLimit?.(), ...hostStats?.() };
  };

  /** Asked once per process; a key that cannot be read or made is not retried on every poll. */
  let publicKey: Promise<string | null> | undefined;
  const readPublicKey = (): Promise<string | null> => (publicKey ??= (sshPublicKey?.() ?? Promise.resolve(null)).catch(() => null));

  /** Installs on this computer, or scans it again; the answer is the state as it then stands. */
  const askLocal = async (input: LocalOp): Promise<void> => {
    if (!localHost) throw new CodedError('notFound', 'This server cannot manage this computer');
    if (input.op === 'reprobeLocal') return localHost.reprobe();
    const failed = (await localHost.provision(input.tools)).filter((each) => each.error !== null);
    if (failed.length > 0) throw problem('tool_install_failed', { tool: failed.map((each) => toolLabel(each.tool)).join(', ') }, failed.map((each) => `${each.tool}: ${each.error}`).join('; '));
  };

  const manage: RpcHandler<'global.workers'> = async (input) => {
    let pairing: Pairing | undefined;
    let answered: MachineAnswer = {};
    if (isLocalOp(input)) await askLocal(input);
    else if (isSignInOp(input)) await signIn(input);
    else if (isMachineOp(input)) answered = await askMachine(input);
    else pairing = apply(input);
    const key = await readPublicKey();
    const local = localView(await liveJobs());
    return {
      serverVersion: version, sshPublicKey: key, workers: await listed(), availableVersions: availableVersions(), ...(local ? { localHost: local } : {}), requests: joins.waiting(), setups: [...setups.values()],
      ...(pairing ? { pairing } : {}), ...answered,
    };
  };

  return {
    handlers: { 'global.workers': manage },
    routes: {
      [WORKER_PATHS.pair]: async ({ code }) => redeem(code),
      [WORKER_PATHS.join]: async (input) => joins.answer(input),
    } satisfies RouteHandlers,
    /** The machines waiting for the owner, for the host's Inbox. */
    joinRequests: () => joins.waiting(),
    /** Kills running SSH setups and forgets join requests; run at shutdown. */
    close(): void {
      stopping.abort();
      stopWatchingSignIns?.();
      for (const stop of [...updating.values()]) stop();
      joins.close();
    },
  };
}
