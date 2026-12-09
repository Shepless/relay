// The `relay-server` program: one per host. It opens `global.db`, supervises the project engines, and serves the
// HTTP routes and the `/ws` multiplexer behind the host's sign-in.
import type { RpcOutput } from '@relay-v3/contract';
import { openGlobalStore, type GlobalStore, type SqlConnection } from '@relay-v3/storage';
import { fork, type ChildProcess } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync, statfsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { cpus, freemem, homedir, loadavg, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareAccessProvider } from './auth/cloudflare';
import { localProvider } from './auth/provider';
import { engineArgs } from './control/engines';
import { ResourceGovernor } from './control/governor';
import { LeaseArbiter } from './control/leases';
import { HostPressureMonitor, nodeHostReadings, usableCpus } from './control/pressure';
import { answerHostCall, globalHandlers, serverHandlers } from './control/rpcs';
import { ProjectBackups, UpdaterClient } from './control/server-ops';
import { SubscriptionService } from './control/subscriptions';
import { fileRoute } from './http/files';
import { handoverRoutes, recoverImports } from './http/handover';
import { projectDataDir } from './http/layout';
import { NotificationService } from './http/notifications';
import { loadVapidKeys, pushRoutes, WebPush } from './http/push';
import { router } from './http/router';
import { spaFallback, spaRoutes } from './http/spa';
import { uploadRoutes } from './http/uploads';
import { guardedHandler, guardedUpgrade } from './index';
import { PreviewManager } from './previews/manager';
import { nodeProviderTools } from './providers/registry';
import { previewServices } from './previews/served';
import { gitWorktrees } from './previews/targets';
import { WebComposeAdapter } from './previews/web-compose';
import { WebProcessAdapter } from './previews/web-process';
import { EngineSupervisor } from './supervisor/supervisor';
import { Multiplexer } from './ws/multiplexer';
import { acceptWebSocket } from './ws/socket';
import { systemViews, viewOfTable } from './ws/system-views';

const VERSION = '3.0.0';
const GB = 1024 ** 3;
/** `value` when it is a positive finite number (an unset or invalid setting is NaN), else `fallback`. */
const positiveOr = (value: number, fallback: number): number => (Number.isFinite(value) && value > 0 ? value : fallback);
/** How often idle previews are looked for. */
const PREVIEW_SWEEP_MS = 60_000;

/**
 * Server boot recovery: purges stale `concurrency_leases` left by a prior server instance, then wakes every project
 * whose last synced summary shows active, queued, or release-ready work. Returns the woken project ids.
 */
export function bootRecover(
  conn: Pick<SqlConnection, 'prepare' | 'transaction' | 'changed'>,
  store: Pick<GlobalStore, 'projects'>,
  supervisor: Pick<EngineSupervisor, 'wake'>,
): string[] {
  conn.transaction(() => {
    const stale = conn.prepare('DELETE FROM concurrency_leases RETURNING id').all() as { id: number }[];
    for (const { id } of stale) conn.changed('concurrency_leases', id);
  });
  const woken: string[] = [];
  for (const project of store.projects.list()) {
    const { active, queued, releaseReady } = project.summary;
    if (active + queued + releaseReady <= 0) continue;
    woken.push(project.id);
    void supervisor.wake(project.id).catch((error: unknown) => {
      console.error(`relay-server: could not wake project ${project.id} on boot:`, error);
    });
  }
  return woken;
}

type EnvVars = Readonly<Record<string, string | undefined>>;

/** Whether the server signs in whoever reaches it from this machine (`localProvider()`), rather than at an edge. */
const usesLocalAuth = (vars: EnvVars): boolean => !(vars['RELAY_CF_TEAM_DOMAIN'] && vars['RELAY_CF_AUDIENCE']);

function authProvider() {
  const teamDomain = process.env['RELAY_CF_TEAM_DOMAIN'];
  const audience = process.env['RELAY_CF_AUDIENCE'];
  return teamDomain && audience ? cloudflareAccessProvider({ teamDomain, audience }) : localProvider();
}

/**
 * The server's settings read from `vars`. A v2 host's compose file sets `RELAY_SERVER_PORT` and `RELAY_PREVIEW_HOST`,
 * so each is read when its v3 name (`PORT`, `RELAY_PREVIEW_DOMAIN`) is unset, and the image drops onto it unchanged.
 */
export function resolveServerEnv(vars: EnvVars) {
  const or = (key: string, fallback: string): string => vars[key] || fallback;
  const globalDbPath = or('RELAY_GLOBAL_DB', join(homedir(), '.relay-v3', 'global.db'));
  return {
    globalDbPath,
    home: dirname(globalDbPath),
    port: Number(vars['PORT'] || or('RELAY_SERVER_PORT', '8080')),
    webDir: or('RELAY_WEB_DIR', join(dirname(fileURLToPath(import.meta.url)), 'web')),
    updaterUrl: or('RELAY_UPDATER_URL', 'http://127.0.0.1:4179'),
    updaterToken: updaterTokenOf(vars),
    previewDomain: vars['RELAY_PREVIEW_DOMAIN']?.trim() || vars['RELAY_PREVIEW_HOST']?.trim() || null,
    previewIdleMs: positiveOr(Number(vars['RELAY_PREVIEW_IDLE_MS']), 30 * 60_000),
    version: or('RELAY_VERSION', VERSION),
  };
}

/** System roots confined builders and checks can read: a secret handoff file must never sit under one. */
const SYSTEM_READ_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/proc', '/sys', '/dev'];

const underSystemReadRoot = (path: string): boolean =>
  SYSTEM_READ_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));

/** Reads at most 4 KB from a single-link regular file (`O_NOFOLLOW`) outside system roots, then unlinks it. */
function consumeOneShotTokenFile(file: string): string {
  const parent = realpathSync(dirname(resolve(file)));
  if (underSystemReadRoot(parent)) throw new Error('must not live under a system read-only directory');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let text = '';
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) {
      throw new Error('must be a regular single-link file of at most 4096 bytes');
    }
    const buffer = Buffer.alloc(stat.size);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, bytes).toString('utf8').trim();
  } finally {
    closeSync(fd);
  }
  unlinkSync(file);
  return text;
}

/**
 * The sidecar's token: `RELAY_UPDATER_TOKEN` (protected in `/proc/<pid>/environ` from every Landlock-confined same-UID
 * runner or check by Landlock's ptrace domain scoping, and withheld from engines by `engineEnv`), or a one-shot startup
 * file `RELAY_UPDATER_TOKEN_FILE` names. Because look-only sessions read `/` and fallback hosts run without Landlock, a
 * persistent `relay`-readable file on disk would be less safe than the environment variable: the server reads only a
 * single-link regular file outside system roots (`O_NOFOLLOW`, `nlink === 1`) and unlinks it before any engine is
 * forked, giving no token (never falling back to the environment) if it cannot read or unlink it.
 */
export function updaterTokenOf(vars: EnvVars): string {
  const file = vars['RELAY_UPDATER_TOKEN_FILE']?.trim();
  if (!file) return vars['RELAY_UPDATER_TOKEN'] ?? '';
  try {
    return consumeOneShotTokenFile(file);
  } catch (error) {
    process.stderr.write(`relay-server: cannot consume RELAY_UPDATER_TOKEN_FILE ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    return '';
  }
}

/** The host's secrets an engine never holds: only `relay-server` asks the sidecar, so the Docker socket stays out of agents' reach. */
const ENGINE_WITHHELD = new Set(['RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN', 'RELAY_UPDATER_TOKEN_FILE']);

/**
 * The environment a forked `relay-engine` runs with: the server's own, less the updater's token under either name.
 * Non-secret settings such as `RELAY_REGISTRY` and `RELAY_REGISTRY_NAMESPACE` pass through unchanged.
 */
export function engineEnv(vars: EnvVars): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined && !ENGINE_WITHHELD.has(key.toUpperCase())) env[key] = value;
  }
  // the engine's sandbox detection keeps bash on the allowlist while local sign-in is on; only the server may say it is off
  env['RELAY_LOCAL_AUTH'] = usesLocalAuth(vars) ? '1' : '0';
  return env;
}

function serverEnv() {
  return { ...resolveServerEnv(process.env), auth: authProvider() };
}

function openStoreOrExit(globalDbPath: string, home: string) {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return openGlobalStore(globalDbPath);
  } catch (error) {
    process.stderr.write(`relay-server: cannot open ${globalDbPath}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

async function startServer(): Promise<void> {
const env = serverEnv();
const { home, port, webDir, auth, updaterUrl, updaterToken } = env;
const { conn, store } = openStoreOrExit(env.globalDbPath, home);

const diskSpace = () => {
  const disk = statfsSync(home);
  return { freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize };
};
/** Every core's busy and idle time since boot, summed: the server takes the percent from the change between two asks. */
const cpuTimes = () => {
  const cores = cpus();
  const sum = (pick: (times: (typeof cores)[number]['times']) => number) => cores.reduce((total, core) => total + pick(core.times), 0);
  return { idleMs: sum((t) => t.idle), totalMs: sum((t) => t.user + t.nice + t.sys + t.idle + t.irq), cores: cores.length, load1m: loadavg()[0] ?? 0 };
};
const updater = new UpdaterClient({ baseUrl: updaterUrl, token: updaterToken, now: Date.now });

// one governor for every hosted project: live host pressure sizes each kind's cap and each grant's budget
const hostCpus = usableCpus();
const pressure = new HostPressureMonitor({
  readings: nodeHostReadings(home, hostCpus),
  cpus: hostCpus,
  minFreeMemoryBytes: 0.5 * GB,
  minFreeDiskBytes: 1 * GB,
  now: Date.now,
});
const governor = new ResourceGovernor({ cpus: hostCpus, pressure, vars: process.env });
const leases = new LeaseArbiter(store, {
  governor,
  ttlMs: 120_000,
  send: (projectId, answer) => supervisor.send(projectId, answer),
  waiting: (anyone) => pressure.setDemand('waiters', anyone),
  now: Date.now,
});
pressure.onSample(() => leases.tick());

const enginePath = join(dirname(fileURLToPath(import.meta.url)), 'relay-engine.mjs');
/**
 * The host's sandbox as an engine last detected it (engines re-detect every few minutes). Until one has run, the
 * fail-closed answer: the allowlist, saying why, so `relay_health` on a fresh host never shows no sandbox at all.
 */
let sandbox: RpcOutput<'global.server.status'>['sandbox'] = {
  mode: 'fallback',
  landlockAbi: null,
  unrestrictedExecute: false,
  reasons: ['Not detected yet: no project engine has run since the server started'],
};
const supervisor: EngineSupervisor = new EngineSupervisor({
  store,
  leases,
  // Frames only relayed to browsers are checked by type alone in production; dev and tests check them in full.
  checkInFull: process.env['NODE_ENV'] !== 'production',
  catalog: () => subscriptions.catalog(),
  spawn: (project) => {
    const dataDir = projectDataDir(home, project.id);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const child = fork(enginePath, engineArgs(dataDir, project.path), { env: engineEnv(process.env), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    watchEngine(project.id, child);
    return child;
  },
  route: (projectId, message) => {
    if (message.type === 'preview.command') void previews.answer(projectId, message).then((reply) => supervisor.send(projectId, reply));
    else if (message.type === 'host.call') void answerHostCall({ handlers, project: served, home, releases: updater }, projectId, message).then((reply) => supervisor.send(projectId, reply));
    else if (message.type === 'sync.sandbox') sandbox = message.sandbox;
    else if (message.type === 'notify.event') notifications.notify(projectId, message).catch((error: unknown) => console.error('relay-server: a notification could not be sent:', error));
    else if (!mux.fromEngine(projectId, message)) console.error(`relay-server: ${message.type} from an engine is not served yet`);
  },
});
/**
 * The `projects` view shows each engine's state, which no `global.db` write marks: it is re-read as an engine starts,
 * becomes ready and exits. These listeners are added before the supervisor's own, so the multiplexer ends what the
 * engine owed its tabs before anything wakes a new one.
 */
function watchEngine(projectId: string, child: ChildProcess): void {
  mux.changed('projects');
  // host pressure is sampled only while an engine runs (or a request waits)
  pressure.setDemand(`engine:${projectId}`, true);
  child.on('exit', () => pressure.setDemand(`engine:${projectId}`, false));
  child.on('message', (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === 'lifecycle.ready') mux.changed('projects');
  });
  child.on('exit', () => mux.engineStopped(projectId));
}

/**
 * Previews run in Compose by the `relay-updater` sidecar when the project's run recipe uses Docker Compose, else as a
 * plain local web process (which also runs any of the project's branches/worktrees), served on `<project>.preview.<RELAY_PREVIEW_DOMAIN>` or at `/preview/<project>/`.
 */
const webProcesses = new WebProcessAdapter();
const previews = new PreviewManager({
  store,
  adapters: [
    new WebComposeAdapter({ baseUrl: updaterUrl, token: updaterToken }),
    webProcesses,
  ],
  targets: gitWorktrees,
  domain: env.previewDomain,
  idleMs: env.previewIdleMs,
  now: Date.now,
});
const previewSweep = setInterval(() => void previews.stopIdle(), PREVIEW_SWEEP_MS);
previewSweep.unref();

const subscriptions = new SubscriptionService(store, supervisor, nodeProviderTools());
const handlers = {
  ...globalHandlers({ store, engines: supervisor, subscriptions }),
  ...serverHandlers({
    store,
    engines: supervisor,
    updater,
    backups: new ProjectBackups({ home, now: Date.now }),
    home,
    version: env.version,
    uptimeMs: () => Math.floor(process.uptime() * 1000),
    cpu: cpuTimes,
    memory: () => ({ totalBytes: totalmem(), freeBytes: freemem(), rssBytes: process.memoryUsage.rss() }),
    disk: diskSpace,
    governor: () => leases.status(),
    sandbox: () => sandbox,
    // without the sidecar, the server stops once this answer is sent, and whatever runs it starts it again
    restart: async () => (updaterToken === '' ? void setImmediate(() => void stop()) : updater.restart()),
  }),
};
// every tool is probed and its usage read in the background: the server listens at once, and a tool that cannot be asked is logged
subscriptions.warmUp();

/** Repeats `run` every `ms` without keeping the process alive. */
const repeat = (ms: number, run: () => void): (() => void) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/** The preview procedures, view and stream the server serves itself, for tabs and for engines' host calls alike. */
const served = previewServices(previews, repeat);
const mux = new Multiplexer({
  global: handlers,
  engines: supervisor,
  readView: systemViews(store, (projectId) => supervisor.state(projectId)),
  project: served,
});
conn.onChange(({ table, entityId }) => {
  // a preview's row is keyed by its project
  if (table === 'previews') return mux.projectChanged('preview', String(entityId));
  const view = viewOfTable(table);
  if (view) mux.changed(view);
});

const vapid = await loadVapidKeys(home);
const push = new WebPush(store, vapid);
const notifications = new NotificationService({ settings: () => store.settings.get(), isWatched: (projectId, sessionId) => mux.isWatched(projectId, sessionId), push });
await recoverImports(home);
/** Folder `name` of a known project's data folder; null for an unknown project. */
const projectFolder = (projectId: string, name: string): string | null =>
  (store.projects.get(projectId) === undefined ? null : join(projectDataDir(home, projectId), name));
const routes = router(
  {
    ...uploadRoutes(home, (projectId) => store.projects.get(projectId) !== undefined),
    '/api/file/*': fileRoute((projectId) => store.projects.get(projectId)?.path ?? null, {
      uploads: (projectId) => projectFolder(projectId, 'uploads'),
      records: (projectId) => projectFolder(projectId, 'records'),
    }),
    ...handoverRoutes({
      home,
      project: (projectId) => store.projects.get(projectId) ?? null,
      isCold: (projectId) => supervisor.state(projectId) === 'cold',
      register: async (path) => {
        const { projectId } = await handlers['global.projects.add']({ op: 'folder', path });
        if (projectId === null) throw new Error(`${path} could not be added`);
        return projectId;
      },
      unregister: (projectId) => store.projects.remove(projectId),
    }),
    ...pushRoutes(store, push, vapid.publicKey),
    '/preview/:id/*': previews.pathRoute,
    ...spaRoutes(webDir),
  },
  spaFallback(webDir),
);

const server = createServer(guardedHandler({ db: conn.db, auth, version: env.version, serve: previews.serve(routes) }));
const upgrade = guardedUpgrade(auth, (req, socket, head) => acceptWebSocket(req, socket, head, (peer) => mux.connect(peer)));
server.on('upgrade', (req, socket, head) => void upgrade(req, socket, head));
server.listen(port, () => process.stdout.write(`relay-server listening on ${port}\n`));
bootRecover(conn, store, supervisor);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  clearInterval(previewSweep);
  server.close();
  await Promise.all([supervisor.shutdown(), webProcesses.stopAll()]);
  conn.db.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
}

const isEntry = (): boolean => {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(arg)); }
  catch { return fileURLToPath(import.meta.url) === resolve(arg); }
};
if (isEntry()) void startServer();
