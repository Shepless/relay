// The `relay-server` program: one per host. It opens `global.db`, supervises the project engines, and serves the
// HTTP routes and the `/ws` multiplexer behind the host's sign-in.
import { normalizeRegistry, WORKER_JOBS_FOLDER, type RpcOutput, type ServerLifecycle } from '@relay-v3/contract';
import { openGlobalStore, snoozeTimer, type GlobalStore } from '@relay-v3/storage';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statfsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { cpus, freemem, homedir, loadavg, totalmem } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthFlowManager } from './control/auth-flows';
import { engineArgs, pushMcp } from './control/engines';
import { coreOverridesOf, ResourceGovernor } from './control/governor';
import { effectiveAccess, HostAccessService, MutableAuthProvider, SIGNED_OUT, type EnvOverrides } from './control/host-access';
import { HostProbe, probeEnvOf, serviceStateOf } from './control/host-probe';
import { cliInstallerOf } from './control/cli-installer';
import { IntegrationsService } from './control/integrations';
import { LeaseArbiter } from './control/leases';
import { HOST_INBOX_TABLES, HostInbox, type InboxAlert } from './control/host-inbox';
import { HostPressureMonitor, nodeHostReadings, usableCpus } from './control/pressure';
import { projectIconRoutes, publicProjectIcon, publicProjectIconPath } from './http/project-icon';
import { answerHostCall, globalHandlers, hostAccessHandlers, hostEnvironmentHandlers, hostInfoReader, integrationHandlers, mcpBindingServices, mcpHandlers, serverHandlers } from './control/rpcs';
import { McpServersService } from './control/mcp-servers';
import { McpOAuth } from './mcp/oauth-flows';
import { resolveForProject } from './mcp/resolve';
import { SecretBox, loadIntegrationKey } from './control/secret-box';
import { dockerEndpointOf, endpointRunner } from './control/docker-endpoint';
import { LocalDockerReleases } from './control/local-docker-releases';
import { NativeSelfUpdater, type HostUpdater } from './control/native-updater';
import { ProjectBackups, UpdaterClient } from './control/server-ops';
import { backupHostRules } from './control/standards-backup';
import { SubscriptionService } from './control/subscriptions';
import { TriggerWake } from './control/trigger-wake';
import { GithubOwnership } from './external/github-ownership';
import { GithubWebhooks } from './external/github-webhooks';
import { GithubWatcher, runGh } from './external/github-watcher';
import { updateStatusWatch } from './control/update-status-watch';
import { detectInstallMode, layoutOf, portOf, realProbe, type InstallMode } from './cli/runtime';
import { execRun, restartService, serviceContextOf } from './cli/service';
import { fileRoute } from './http/files';
import { handoverRoutes, recoverImports } from './http/handover';
import { LiveHttpServer } from './http/live-server';
import { ENVIRONMENTS_FOLDER } from '@relay-v3/storage/machine-probe';
import { projectDataDir } from './http/layout';
import { githubWebhookRoutes } from './http/github-webhook';
import { mcpOAuthRoutes } from './http/mcp-oauth';
import { NotificationService } from './http/notifications';
import { loadVapidKeys, pushRoutes, WebPush } from './http/push';
import { router } from './http/router';
import { spaFallback, spaRoutes } from './http/spa';
import { uploadRoutes } from './http/uploads';
import { guardedHandler, guardedUpgrade } from './index';
import { LocalComposeBackend, dockerEnvOf } from './previews/local-compose';
import { PreviewBrowserManager } from './previews/browser';
import { ConsoleAdapter } from './previews/console';
import { ExternalAdapter } from './previews/external';
import { PreviewManager } from './previews/manager';
import { PreviewRouteProber } from './previews/route-probe';
import { withoutHostSecrets } from './providers/launch';
import { nodeProviderTools } from './providers/registry';
import { previewServices } from './previews/served';
import { gitWorktrees, headCommit } from './previews/targets';
import { WebComposeAdapter } from './previews/web-compose';
import { WebProcessAdapter } from './previews/web-process';
import { Handoffs } from './supervisor/handoffs';
import { EngineSupervisor } from './supervisor/supervisor';
import { Multiplexer } from './ws/multiplexer';
import { acceptWebSocket } from './ws/socket';
import { pullSummaryProject, pullSummaryView, type ProjectServices } from './ws/project-served';
import { PolledViewService } from './ws/server-view';
import { createWorkerSignIns } from './worker/auth';
import { createJobRelay } from './worker/jobs';
import { createWorkerLink } from './worker/link';
import { ensureRelaySshPublicKey } from './worker/ssh-key';
import { createLocalHost, machineNameOf } from './control/local-host';
import { createCliVersions } from './control/cli-versions';
import { createWorkerControl } from './control/workers';
import { createWorkerFiles } from './http/worker-files';
import { systemViews, viewOfTable } from './ws/system-views';
import { workflowServices } from './ws/workflows-served';

/** Replaced by esbuild's `define` in scripts/build.mjs; undefined when run unbundled (tests). */
declare const __RELAY_BUILD_VERSION__: string | undefined;
const VERSION = typeof __RELAY_BUILD_VERSION__ === 'string' ? __RELAY_BUILD_VERSION__ : '0.0.0-dev';
const GB = 1024 ** 3;
/** `value` when it is a positive finite number (an unset or invalid setting is NaN), else `fallback`. */
const positiveOr = (value: number, fallback: number): number => (Number.isFinite(value) && value > 0 ? value : fallback);
/** How often previews are health-checked and idle ones stopped, and due triggers' cold engines woken. */
const PREVIEW_SWEEP_MS = 60_000;

/**
 * Runs `steps` sequentially on each tick, skipping any tick that arrives while the previous sweep is still in flight.
 * Each step's failure is logged via `onError` and never skips the rest or leaves the guard stuck.
 */
export function createSweepRunner(
  steps: readonly (() => Promise<unknown>)[],
  onError: (error: unknown) => void = (error) => console.error('relay-server: a sweep step failed:', error),
): () => Promise<boolean> {
  let running = false;
  return async () => {
    if (running) return false;
    running = true;
    try {
      for (const step of steps) {
        try {
          await step();
        } catch (error) {
          onError(error);
        }
      }
    } finally {
      running = false;
    }
    return true;
  };
}

/**
 * Server boot recovery: purges stale `concurrency_leases` left by a prior server instance, then wakes every project
 * whose last synced summary shows active, queued, or release-ready work. Returns the woken project ids.
 */
export function bootRecover(
  store: Pick<GlobalStore, 'leases' | 'projects'>,
  supervisor: Pick<EngineSupervisor, 'wake'>,
): string[] {
  store.leases.purgeAll();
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

/** A comma-separated setting as its trimmed, non-empty items. */
export function parseCsv(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');
}

/** A listening port from `vars`, first of `names` that is set; one that is no port is logged and left out. */
function portOverride(vars: EnvVars): EnvOverrides['port'] {
  for (const name of ['RELAY_PORT', 'PORT', 'RELAY_SERVER_PORT']) {
    const raw = vars[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= 1 && value <= 65_535) return { value, name };
    console.error(`relay-server: ignoring ${name}: ${raw} is not a port`);
  }
  return null;
}

/**
 * The settings the environment fixes, which the Access screen then shows read-only. Cloudflare Access needs a team
 * domain and at least one audience (`RELAY_CF_ALLOWED_EMAILS` narrows it). A v2 host's compose file sets
 * `RELAY_SERVER_PORT` and `RELAY_PREVIEW_HOST`, so each is read when its v3 name is unset.
 */
export function accessOverrides(vars: EnvVars): EnvOverrides {
  // hostnames are case-insensitive and validated lowercase, so an env-managed one is lowercased like a stored one
  const teamDomain = vars['RELAY_CF_TEAM_DOMAIN']?.trim().toLowerCase();
  const audience = parseCsv(vars['RELAY_CF_AUDIENCE']);
  const host = vars['RELAY_HOST']?.trim();
  const previewDomain = vars['RELAY_PREVIEW_DOMAIN']?.trim()
    ? { value: vars['RELAY_PREVIEW_DOMAIN'].trim().toLowerCase(), name: 'RELAY_PREVIEW_DOMAIN' }
    : legacyPreviewDomain(vars['RELAY_PREVIEW_HOST'])
      ? { value: legacyPreviewDomain(vars['RELAY_PREVIEW_HOST']), name: 'RELAY_PREVIEW_HOST' }
      : null;
  return {
    port: portOverride(vars),
    host: host ? { value: host, name: 'RELAY_HOST' } : null,
    previewDomain,
    cloudflare: teamDomain && audience.length > 0 ? { value: { teamDomain, audience, allowedEmails: parseCsv(vars['RELAY_CF_ALLOWED_EMAILS']) }, name: 'RELAY_CF_TEAM_DOMAIN' } : null,
  };
}

/**
 * The server's settings read from `vars`; how it listens and who it lets in is {@link accessOverrides} over the stored choice.
 */
export function resolveServerEnv(vars: EnvVars) {
  const or = (key: string, fallback: string): string => vars[key] || fallback;
  const globalDbPath = or('RELAY_GLOBAL_DB', join(homedir(), '.relay-v3', 'global.db'));
  return {
    globalDbPath,
    home: dirname(globalDbPath),
    access: accessOverrides(vars),
    webDir: or('RELAY_WEB_DIR', join(dirname(fileURLToPath(import.meta.url)), 'web')),
    updaterUrl: vars['RELAY_DOCKER_URL'] || or('RELAY_UPDATER_URL', 'http://127.0.0.1:4179'),
    updaterToken: vars['RELAY_DOCKER_TOKEN'] || (vars['RELAY_UPDATER_TOKEN'] ?? ''),
    vapidSubject: vapidSubjectOf(vars['RELAY_VAPID_SUBJECT']),
    previewIdleMs: positiveOr(Number(vars['RELAY_PREVIEW_IDLE_MS']), 30 * 60_000),
    version: or('RELAY_VERSION', VERSION),
    localRegistry: localRegistryOf(vars['RELAY_REGISTRY']),
    // the compose default, so a host that never set it still has one folder clones may land in
    projectsDir: vars['RELAY_PROJECTS_DIR'] || vars['RELAY_PROJECTS_ROOT'] || join(homedir(), 'projects'),
  };
}

/**
 * A v2 `RELAY_PREVIEW_HOST` is `preview.<domain>` and its previews were `<id>.preview.<domain>`; v3 serves
 * `preview-<app>.<domain>`, one label under the domain, so the leading `preview.` goes. A single label after it
 * (`preview.localhost`) is the domain itself and stays.
 */
function legacyPreviewDomain(host: string | undefined): string {
  const trimmed = host?.trim().toLowerCase() ?? '';
  const rest = trimmed.slice('preview.'.length);
  return trimmed.startsWith('preview.') && rest.includes('.') ? rest : trimmed;
}

/** `RELAY_REGISTRY` as `host[:port]`; unset or blank is none, and one that is no registry is logged and left out. */
function localRegistryOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    return normalizeRegistry(raw);
  } catch (error) {
    console.error(`relay-server: ignoring RELAY_REGISTRY: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** RFC 8292's `sub` claim: a `mailto:` address or an `https:` URL. */
const VAPID_SUBJECT = /^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/i;

/**
 * `RELAY_VAPID_SUBJECT`; unset or blank is none. One that is no RFC 8292 subject is logged and left out, so pushes fall
 * back to the default contact rather than signing a claim every push service refuses.
 */
function vapidSubjectOf(raw: string | undefined): string | undefined {
  const subject = raw?.trim() ?? '';
  if (subject === '') return undefined;
  if (VAPID_SUBJECT.test(subject)) return subject;
  console.error('relay-server: ignoring RELAY_VAPID_SUBJECT: it must be a mailto: address or an https: URL');
  return undefined;
}

/**
 * The environment a forked `relay-engine` runs with: the server's own, less the sidecar's token under any of its four names.
 * Non-secret settings such as `RELAY_REGISTRY` and `RELAY_REGISTRY_NAMESPACE` pass through unchanged.
 */
export function engineEnv(vars: EnvVars): Record<string, string> {
  return withoutHostSecrets(vars);
}

function serverEnv() {
  return resolveServerEnv(process.env);
}

/** Opens `global.db` and adds any built-in workflow the host lacks, so fresh and upgraded hosts both have them all. */
export async function openStoreOrExit(globalDbPath: string, home: string) {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    await backupHostRules(home);
    const opened = openGlobalStore(globalDbPath);
    opened.store.workflows.seedDefaults();
    return opened;
  } catch (error) {
    process.stderr.write(`relay-server: cannot start with ${globalDbPath}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

/**
 * Restarts a native install from inside. A user service is restarted through its manager: a clean exit would read as an
 * intentional stop to `Restart=on-failure` and `SuccessfulExit: false`, leaving Relay down for good. If the manager
 * refuses, exiting non-zero makes it revive Relay; a run no manager owns has nothing to revive it and simply stops.
 */
export async function restartNative(mode: InstallMode, restart: () => Promise<void>, stop: (exitCode: number) => Promise<void>): Promise<void> {
  if (mode !== 'native-systemd' && mode !== 'native-launchd') return stop(0);
  try {
    await restart();
  } catch (error) {
    console.error(`relay-server: the service manager could not restart Relay, exiting for it to: ${error instanceof Error ? error.message : String(error)}`);
    await stop(1);
  }
}

async function startServer(): Promise<void> {
const env = serverEnv();
const { home, webDir, updaterUrl, updaterToken } = env;
const { conn, store } = await openStoreOrExit(env.globalDbPath, home);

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
// With a `relay-docker` sidecar configured everything goes through it, as before; without one this process does the
// same work itself: GitHub Releases for updates, local Docker for release jobs and Compose previews.
const sidecar = updaterToken === '' ? null : new UpdaterClient({ baseUrl: updaterUrl, token: updaterToken, now: Date.now, statusTtlMs: 300_000 });
const projectPath = (projectId: string): string | null => store.projects.get(projectId)?.path ?? null;
const worktreesRoot = (projectId: string): string => join(projectDataDir(home, projectId), 'worktrees');
const cliPath = join(dirname(fileURLToPath(import.meta.url)), 'relay-cli.mjs');
const installMode = detectInstallMode(realProbe(cliPath));
const installLayout = layoutOf(process.env, homedir());
// before any runner below copies the environment, so every child (probes, engines, workers) finds the CLIs Relay installs
process.env['PATH'] = [installLayout.toolsBinDir, join(installLayout.toolsDir, 'cargo', 'bin'), process.env['PATH']].filter(Boolean).join(delimiter);
// one source of the daemon every Docker command below talks to; it follows a Docker context activated while Relay runs
const dockerEndpoint = dockerEndpointOf(process.env);
const dockerRun = endpointRunner(dockerEndpoint, dockerEnvOf);
const updater: HostUpdater =
  sidecar ??
  new NativeSelfUpdater({
    layout: installLayout,
    mode: installMode,
    version: env.version,
    cliPath,
    nodePath: process.execPath,
    port: () => portOf(process.env, () => store.hostAccess.get().port),
    fetchFn: fetch,
    exec: execRun,
    now: Date.now,
    docker: dockerRun,
  });
/** Compose previews start only where Docker has Compose installed and its daemon answers (`compose version` alone passes with the daemon stopped). */
const composeReady = async (): Promise<boolean> =>
  (await dockerRun('docker', ['compose', 'version', '--short'], 5_000)).code === 0 && (await dockerRun('docker', ['info', '--format', '{{.ServerVersion}}'], 5_000)).code === 0;
const releases = sidecar ?? (await LocalDockerReleases.boot({ projectPath, worktreesRoot, endpoint: dockerEndpoint }));
// integration and subscription secrets are sealed with this host-local key, which backups never copy
const hostKey = await loadIntegrationKey(home);
const integrations = new IntegrationsService(store, new SecretBox(hostKey));
const subscriptionSecrets = new SecretBox(hostKey, 1, 'subscription_secret');
const mcpBox = new SecretBox(hostKey, 1, 'mcp_secret');
const mcpOAuth = new McpOAuth(store, mcpBox);
const mcpServers = new McpServersService(store, mcpBox, { version: env.version, bearerFor: (serverId) => mcpOAuth.ensureFresh(serverId, 60_000) });

/** Unseals a project's MCP servers for its engine's host call, with OAuth tokens refreshed to the session's headroom. */
const githubWatcher = new GithubWatcher({ store, run: runGh, now: Date.now, onPendingPulls: () => void runHandoffs() });
const githubPulls = new GithubOwnership({ store, watcher: githubWatcher });
const githubWebhooks = new GithubWebhooks({ store, box: new SecretBox(hostKey, 1, 'github_webhook'), run: runGh, now: Date.now });
const mcpResolver = { resolve: (projectId: string, serverIds: readonly string[]) => resolveForProject({ store, box: mcpBox, ensureFresh: (id, minTtlMs) => mcpOAuth.ensureFresh(id, minTtlMs) }, projectId, serverIds) };

// one governor for every hosted project: live host pressure sizes each kind's cap and each grant's budget
const hostCpus = usableCpus();
const pressure = new HostPressureMonitor({
  readings: nodeHostReadings(home, hostCpus),
  cpus: hostCpus,
  minFreeMemoryBytes: 0.5 * GB,
  minFreeDiskBytes: 1 * GB,
  now: Date.now,
});
const governor = new ResourceGovernor({ cpus: hostCpus, pressure, vars: process.env, overrides: coreOverridesOf(store.settings.get()) });
const leases = new LeaseArbiter(store, {
  governor,
  ttlMs: 120_000,
  send: (projectId, answer) => supervisor.send(projectId, answer),
  waiting: (anyone) => pressure.setDemand('waiters', anyone),
  placementEnded: (leaseId) => jobRelay.leaseEnded(leaseId),
  telemetries: () => workerLink.telemetries(),
  provisioning: (workerId) => workerLink.isProvisioning(workerId),
  now: Date.now,
});
/** Re-reads the Inbox's host items and sends what is now due; set once notifications can go out. */
let sweepInbox = (): void => undefined;
/** Sends the Inbox items that now alert; set with {@link sweepInbox}. */
let sendAlerts: (alerts: readonly InboxAlert[]) => void = () => undefined;
pressure.onSample(() => leases.tick());
const hostInbox = new HostInbox({ store, joinRequests: () => workerControl.joinRequests() });

const enginePath = join(dirname(fileURLToPath(import.meta.url)), 'relay-engine.mjs');
const supervisor: EngineSupervisor = new EngineSupervisor({
  store,
  leases,
  // Frames only relayed to browsers are checked by type alone in production; dev and tests check them in full.
  checkInFull: process.env['NODE_ENV'] !== 'production',
  catalog: () => subscriptions.catalog(),
  subscriptions: () => subscriptions.forEngines(),
  secrets: () => subscriptions.resolveAllSecrets(),
  maxParallelSlices: () => leases.maxParallelSlices(),
  receiveHandoff: (projectId, ack) => handoffs.receiveHandoff(projectId, ack),
  receiveHead: (projectId, head) => sendAlerts(hostInbox.receiveHead(projectId, head)),
  spawn: (project) => {
    const dataDir = projectDataDir(home, project.id);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const child = fork(enginePath, engineArgs(dataDir, project.path), { env: engineEnv(process.env), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    watchEngine(project.id, child);
    return child;
  },
  route: (projectId, message) => {
    if (message.type === 'sync.triggers') triggerWake.hint(projectId, message);
    else if (message.type === 'subscription.authFailed') subscriptions.reportAuthFailure(message.subscriptionId, message.reason);
    else if (message.type === 'preview.command') void previews.answer(projectId, message).then((reply) => supervisor.send(projectId, reply));
    else if (message.type === 'host.call') void answerHostCall({ handlers, project: served, releases, integrations, mcp: mcpResolver, githubPulls, githubWebhooks, hostInbox, tokenUsage: store.tokenUsage, onReleasePushed: refreshUpdateStatus }, projectId, message).then((reply) => supervisor.send(projectId, reply));
    else if (message.type === 'worker.job') jobRelay.receive(projectId, message);
    else if (!mux.fromEngine(projectId, message)) console.error(`relay-server: ${message.type} from an engine is not served yet`);
  },
});
const handoffs = new Handoffs({ pending: store.pendingHandoffs, engines: supervisor, diagnose: (message) => console.warn(message) });
const runHandoffs = createSweepRunner([() => handoffs.sweep()]);
/** Wakes hibernated engines for due schedules and (only those that watch for it) failed previews, from the hints they last sent. */
const triggerWake = new TriggerWake({ engines: supervisor, exists: (projectId) => store.projects.get(projectId) !== undefined, now: Date.now, persistence: store.triggerHints });
/**
 * The `projects` and `server` views show each engine's state, which no `global.db` write marks: they are re-read as an
 * engine starts, becomes ready and exits. These listeners are added before the supervisor's own, so the multiplexer ends what the
 * engine owed its tabs before anything wakes a new one.
 */
function watchEngine(projectId: string, child: ChildProcess): void {
  const engineChanged = (): void => {
    mux.changed('projects');
    serverView.changed();
  };
  engineChanged();
  // host pressure is sampled only while an engine runs (or a request waits)
  pressure.setDemand(`engine:${projectId}`, true);
  child.on('exit', () => pressure.setDemand(`engine:${projectId}`, false));
  child.on('message', (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === 'lifecycle.ready') engineChanged();
  });
  child.on('exit', () => {
    mux.engineStopped(projectId);
    serverView.changed();
  });
  // a drained engine is `cold` only once its channel closes, which can follow its exit
  child.on('disconnect', engineChanged);
}

/**
 * A preview runs on the adapter its config's kind names: in Compose by the `relay-updater` sidecar, as plain local web
 * processes or a console program (which also run any of the project's branches/worktrees), or as an external page shown
 * as is. Pages (and their WebSockets) are served on `preview-<project>.<RELAY_PREVIEW_DOMAIN>` or at `/preview/<project>/`.
 */
const webProcesses = new WebProcessAdapter();
const consoles = new ConsoleAdapter();
const bootAccess = effectiveAccess(store.hostAccess.get(), env.access);
// the listener is not bound yet: `HostAccessService.listen` tells the manager the port it actually got
const previewNetwork = { domain: bootAccess.previewDomain, listenMode: bootAccess.listenMode, relayPort: bootAccess.port, bindHost: bootAccess.bindHost };
// the Preview Browser lives here, not in an engine: it outlives an engine's hibernation, and each tab's capture is answered while the POST waits
const previewBrowsers = new PreviewBrowserManager({
  profileDirOf: (projectId) => join(projectDataDir(home, projectId), 'preview-browser'),
  onChange: (projectId) => mux.projectChanged('preview', projectId),
});
const previews = new PreviewManager({
  store,
  browser: previewBrowsers,
  adapters: [
    sidecar
      ? new WebComposeAdapter({ baseUrl: updaterUrl, token: updaterToken })
      : new WebComposeAdapter({ mode: 'local', backend: new LocalComposeBackend({ projectPath, worktreesRoot, isReady: composeReady, run: dockerRun }) }),
    webProcesses,
    consoles,
    new ExternalAdapter(store),
  ],
  targets: gitWorktrees,
  headCommit,
  ...previewNetwork,
  idleMs: env.previewIdleMs,
  now: Date.now,
  onUnhealthy: (projectId, detail) => triggerWake.unhealthy(projectId, detail),
  // typed here: `mux` is built from this manager, so its type cannot be inferred into this initializer
  annotate: (projectId, input): Promise<RpcOutput<'preview.annotate'>> => mux.callEngine(projectId, 'preview.annotate', input),
  // a merge into a running preview's checkout writes no `previews` row, so open tabs are told here
  onSourceChanged: (projectId) => mux.projectChanged('preview', projectId),
  // `hostView` is built below; this runs only on a later request or setting change
  onHostsChanged: () => hostView.changed(),
});
const runPreviewSweep = createSweepRunner([() => previews.checkActive(), () => previews.stopIdle(), () => triggerWake.sweep(), async () => void store.tokenUsage.prune()]);
const previewSweep = setInterval(() => {
  // in order, so a crash is reported before the idle sweep stops that preview; one step's failure never skips the rest
  void runHandoffs();
  void runPreviewSweep();
}, PREVIEW_SWEEP_MS);
previewSweep.unref();

let notifySubscriptions = (): void => undefined;
const authFlows = new AuthFlowManager({ now: Date.now, onChange: () => notifySubscriptions() });
const subscriptions = new SubscriptionService(store, supervisor, nodeProviderTools(), Date.now, subscriptionSecrets, authFlows, () => leases.holdIdleWork());
/** One shared, cached scan of the host's tools: the `host` view, `global.server.status` and `global.host.environment` all read it. */
const probeRun = endpointRunner(dockerEndpoint, probeEnvOf);
const hostProbe = new HostProbe({
  run: probeRun,
  subscriptions,
  labelOf: (providerKey) => store.subscriptions.builtIn(providerKey)?.label,
  sidecarConfigured: sidecar !== null,
  service: () => serviceStateOf(installMode, serviceContextOf(installLayout, cliPath)),
  now: Date.now,
});
const environment = hostEnvironmentHandlers({
  probe: hostProbe,
  store,
  installMode,
  initialPath: process.env['RELAY_INITIAL_PROJECT_PATH'] || null,
  installCli: cliInstallerOf({ run: probeRun, toolsDir: installLayout.toolsDir, mkdir: (dir) => mkdir(dir, { recursive: true }) }),
  now: Date.now,
  changed: () => {
    hostView.changed();
    serverView.changed();
  },
});
const bootId = randomUUID();
let announcedStop = false;
/** Tells every open tab the server is stopping, once; the multiplexer is built below, before any call can run this. */
const announceStop = (event: ServerLifecycle): void => {
  announcedStop = true;
  mux.broadcastLifecycle(event);
};
/** What the `host` view and `global.server.status` both say of the host: its version, update check and local registry. */
const hostPlane = {
  updater,
  updateAuth: () => integrations.resolveUpdateAuth(store.settings.get().updateConnectionId),
  version: env.version,
  localRegistry: env.localRegistry,
  projectsDir: env.projectsDir,
  hostFacts: environment.facts,
};
// One shared reader keeps `host`, `server` and push checks on the same cached update answer and `checkedAt`.
const hostInfo = hostInfoReader(hostPlane, () => {
  hostView.changed();
  serverView.changed();
});
/** Looks for a newer release, whether or not any device is subscribed: Home lists it. */
const readUpdate = (): void => {
  void hostInfo({ waitForUpdate: true }).catch(logNotifyFailure);
};
const workerLink = createWorkerLink({ workers: store.workers });
// a worker leaves placement while it provisions; when that ends nothing may be written, so placement is told directly
workerLink.onProvisioningEnded(() => leases.workersChanged());
const workerSignIns = createWorkerSignIns({ link: workerLink });
const MB = 1024 ** 2;
const localHost = createLocalHost({
  toolsDir: installLayout.toolsDir,
  run: probeRun,
  version: env.version,
  environmentRoots: () => store.projects.list().map((project) => ({ root: join(projectDataDir(home, project.id), ENVIRONMENTS_FOLDER), projectId: project.id, projectName: project.name })),
  telemetry: () => {
    const { cpuPercent, load1m, memAvailableBytes, memTotalBytes } = pressure.current();
    const memTotalMb = Math.max(1, Math.floor(memTotalBytes / MB));
    return { cpuPercent: Math.min(100, cpuPercent), memUsedMb: Math.max(0, memTotalMb - Math.floor(memAvailableBytes / MB)), memTotalMb, load1m };
  },
  load: () => {
    const agent = leases.status().leases.find((lease) => lease.kind === 'agent');
    return { running: agent?.active ?? 0, slots: Math.max(1, agent?.cap ?? 1) };
  },
  changed: () => hostView.changed(),
});
const cliVersions = createCliVersions(nodeProviderTools(), Date.now, () => hostView.changed());
const workerControl = createWorkerControl({
  link: workerLink, localHost, sshPublicKey: () => ensureRelaySshPublicKey(),
  hostStats: () => ({
    uptimeMs: Math.floor(process.uptime() * 1000), activeEngines: supervisor.active().length, totalEngines: store.projects.list().length, disk: diskSpace(),
  }), cliVersions,
  // `mux` is made below; these run only on a later request
  fleet: {
    jobs: () => mux.liveJobs(supervisor.active()),
    overruled: () => mux.overruledChecks(supervisor.active()),
    projectName: (projectId) => store.projects.get(projectId)?.name ?? projectId,
  },
  localLimit: () => {
    const { baseSlots, throttleReason } = leases.localLimit();
    return { baseSlots, ...(throttleReason ? { throttleReason } : {}) };
  },
  workers: store.workers, load: () => leases.workerLoad(), signIns: workerSignIns, version: env.version, onJoinRequests: () => sweepInbox(),
});
const handlers = {
  ...globalHandlers({ store, engines: supervisor, subscriptions, governor: leases, projectsDir: env.projectsDir, home }),
  ...serverHandlers({
    store,
    engines: supervisor,
    ...hostPlane,
    hostInfo,
    backups: new ProjectBackups({ home, now: Date.now }),
    home,
    bootId,
    now: Date.now,
    announce: announceStop,
    onProjectRenamed: (projectId, rename) => previews.renameProject(projectId, rename),
    onProjectRemoved: (projectId) => previews.removeProject(projectId),
    uptimeMs: () => Math.floor(process.uptime() * 1000),
    cpu: cpuTimes,
    memory: () => ({ totalBytes: totalmem(), freeBytes: freemem(), rssBytes: process.memoryUsage.rss() }),
    disk: diskSpace,
    governor: () => leases.status(),
    // without the sidecar, this process restarts itself once this answer is sent (the service manager is asked to, since a clean exit would leave Relay stopped)
    restart: async () =>
      sidecar
        ? sidecar.restart()
        : void setImmediate(() => void restartNative(installMode, () => restartService(serviceContextOf(installLayout, cliPath)), stop)),
    // the views are made below, once the handlers they read exist; this runs only on a later request
    onUpdateChecked: () => {
      hostView.changed();
      serverView.changed();
      readUpdate();
    },
    hostInbox,
  }),
  ...integrationHandlers(integrations, mcpServers),
  ...mcpHandlers(mcpServers, mcpOAuth),
  ...hostAccessHandlers(() => access, () => ({ store: store.githubWebhooks, recheckAll: () => githubWebhooks.recheckAll() })),
  ...environment.handlers,
  ...workerControl.handlers,
};
// every tool is probed and its usage read in the background: the server listens at once, and a tool that cannot be asked is logged
subscriptions.warmUp();
// the first tab's `host` view reads the cached scan instead of waiting on a cold CLI scan
void hostProbe.probe().catch(() => undefined);

/** Repeats `run` every `ms` without keeping the process alive. */
const repeat = (ms: number, run: () => void): (() => void) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/** The preview procedures, view and stream the server serves itself, for tabs and for engines' host calls alike. */
const previewServed = previewServices(previews, repeat);
/** The host's live telemetry, read only while a tab follows it (Home, Server & Updates). */
const serverView = new PolledViewService({ name: 'server', read: () => handlers['global.server.status']({}), intervalMs: 5_000, repeat });
/** The host's version, update, local registry and preview hosts, read only while a tab follows it; its update check is the updater's 5-minute cached status. */
const hostView = new PolledViewService({ name: 'host', read: async () => ({ ...(await hostInfo()), ...previews.hostNames(), machineName: machineNameOf() }), intervalMs: 300_000, repeat, retainWhenIdle: true });
const served: ProjectServices = {
  ...previewServed,
  rpcs: { ...previewServed.rpcs, ...mcpBindingServices(mcpServers) },
  views: { ...previewServed.views, ...workflowServices(store).views, pullSummary: pullSummaryView(conn, store) },
};
const mux = new Multiplexer({
  global: handlers,
  engines: supervisor,
  readView: systemViews(store, (projectId) => supervisor.state(projectId), () => subscriptions.list(), () => mcpServers.list(), Date.now, hostInbox),
  project: served,
  polled: { server: serverView, host: hostView },
});
notifySubscriptions = () => mux.changed('subscriptions');
/** The cached update status went stale (new credentials, or a newly published release): drop it and refresh any open host views. */
const refreshUpdateStatus = (): void => {
  updater.invalidateStatusCache();
  hostView.changed();
  serverView.changed();
};
const logNotifyFailure = (error: unknown): void => console.error('relay-server: a notification could not be sent:', error);
const stopUpdateChecks = repeat(15 * 60_000, readUpdate);
// quotas stay current without anyone pressing Refresh; a read still running when the next tick comes is joined, not repeated
const stopUsageRefresh = repeat(15 * 60_000, () => void subscriptions.refreshIdleUsage());
/** The bridge publishes only complete generations to global.db. The watcher can keep using the last one while an engine sleeps. */
githubWatcher.start();
githubWebhooks.start();
const watchUpdateStatus = updateStatusWatch(() => store.settings.get().updateConnectionId, refreshUpdateStatus);
const workerFiles = createWorkerFiles({ workers: store.workers });
const jobRelay = createJobRelay({
  link: workerLink,
  files: workerFiles,
  placement: (projectId, leaseId) => leases.placementOf(projectId, leaseId),
  dirOf: (projectId, jobId) => join(projectDataDir(home, projectId), WORKER_JOBS_FOLDER, jobId),
  send: (projectId, message) => supervisor.send(projectId, message),
});
const PLACEMENT_TABLES: ReadonlySet<string> = new Set(['workers', 'worker_projects', 'projects']);
const MCP_TABLES: ReadonlySet<string> = new Set(['mcp_servers', 'mcp_oauth']);
const vapid = await loadVapidKeys(home);
const push = new WebPush(store, vapid, undefined, Date.now, env.vapidSubject);
const notifications = new NotificationService({
  settings: () => store.settings.get(),
  isWatched: (projectId, sessionId) => mux.isWatched(projectId, sessionId),
  push,
  onToast: (toast) => mux.broadcastToast(toast),
  projectName: (projectId) => store.projects.get(projectId)?.name ?? null,
  projectIconPath: (projectId) => publicProjectIconPath(projectId, store.projects.get(projectId)?.icon ?? null),
});
sendAlerts = (alerts) => {
  for (const { projectId, item } of alerts) notifications.alert(projectId, item).catch(logNotifyFailure);
};
const snoozes = snoozeTimer(hostInbox, () => sweepInbox());
let sweepQueued = false;
let stopping = false;
// one sweep per turn, however many writes asked for it, and after the write that asked has finished
sweepInbox = () => {
  if (sweepQueued) return;
  sweepQueued = true;
  queueMicrotask(() => {
    sweepQueued = false;
    if (stopping) return;
    try {
      sendAlerts(hostInbox.sweep());
    } catch (error) {
      logNotifyFailure(error);
    }
    mux.changed('globalInbox');
    snoozes.arm();
  });
};
function refreshInboxAndPullSummary(table: string, entityId: string | number): void {
  // removing a project takes its Inbox rows with it, by cascade; its other writes (each summary) leave the Inbox as it was
  const removed = table === 'projects' && store.projects.get(String(entityId)) === undefined;
  if (HOST_INBOX_TABLES.has(table) || removed) sweepInbox();
  const pullProject = removed ? String(entityId) : pullSummaryProject(table, entityId);
  if (pullProject !== undefined) mux.projectChanged('pullSummary', pullProject);
}
const WEBHOOK_TABLES: ReadonlySet<string> = new Set(['github_project_repos', 'projects', 'host_access']);
conn.onChange((change) => {
  const { table, entityId } = change;
  refreshInboxAndPullSummary(table, entityId);
  // a preview's row is keyed by its project
  if (table === 'previews') return mux.projectChanged('preview', String(entityId));
  if (table === 'workers') {
    workerLink.recheck(String(entityId));
    workerFiles.recheck(String(entityId));
  }
  // who is connected, what they may work for and how a project routes all change where waiting work can run
  if (PLACEMENT_TABLES.has(table)) leases.workersChanged();
  // a workflow row may be a global default or any project's override: every followed project's list is re-read
  if (table === 'workflows') mux.projectChangedAll('projectWorkflows');
  watchUpdateStatus(change);
  // what is watched, and the address GitHub is told to deliver to, decide which hooks should exist
  if (WEBHOOK_TABLES.has(table)) githubWebhooks.reconcileSoon();
  // a binding is one project's; any other MCP write may change what every active engine can attach
  if (table === 'project_mcp_servers') pushMcp(store, supervisor, String(entityId));
  else if (MCP_TABLES.has(table)) pushMcp(store, supervisor);
  const view = viewOfTable(table);
  if (view) mux.changed(view);
});
// snoozes that ran out and alerts that arose while the server was down
sweepInbox();
readUpdate();

await recoverImports(home);
/** Folder `name` of a known project's data folder; null for an unknown project. */
const projectFolder = (projectId: string, name: string): string | null =>
  (store.projects.get(projectId) === undefined ? null : join(projectDataDir(home, projectId), name));
const routes = router(
  {
    ...uploadRoutes(home, (projectId) => store.projects.get(projectId) !== undefined),
    ...workerFiles.routes,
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
    ...projectIconRoutes(store.projects, home),
    ...mcpOAuthRoutes(mcpOAuth),
    ...githubWebhookRoutes({ webhooks: githubWebhooks, store, watcher: githubWatcher, now: Date.now }),
    ...workerControl.routes,
    '/preview/:id/*': previews.pathRoute,
    ...spaRoutes(webDir),
  },
  spaFallback(webDir),
);

const auth = new MutableAuthProvider();
const routeProber = new PreviewRouteProber();
const handle = guardedHandler({
  db: conn.db, auth, authGate: auth.gate, routeProber, version: env.version, bootId,
  serve: previews.serve(routes),
  publicAssets: {
    serve: routes,
    isPreviewHost: (host) => previews.isPreviewHost(host),
    isProjectIcon: (path) => publicProjectIcon(store.projects, path) !== null,
  },
});
const upgrade = guardedUpgrade(auth, (req, socket, head, sessionId) => acceptWebSocket(req, socket, head, (peer) => mux.connect(peer, sessionId)), previews.upgrades, workerLink);
const server = new LiveHttpServer((req, res) => void handle(req, res), (req, socket, head) => void upgrade(req, socket, head));
const access: HostAccessService = new HostAccessService({ store: store.hostAccess, box: new SecretBox(hostKey, 1, 'host_access'), env: env.access, auth, sessions: {
  revocations: store.revokedSessions,
  onLogout: (sessionId) => {
    mux.disconnectSession(sessionId, SIGNED_OUT, 'Signed out');
    upgrade.endSession(sessionId);
  },
}, live: server, previews, mux, previewSockets: upgrade, routeProber });
try {
  await access.listen();
} catch (error) {
  process.stderr.write(`relay-server: cannot listen: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
process.stdout.write(`relay-server listening on ${server.address()?.host}:${server.address()?.port}\n`);
bootRecover(store, supervisor);
void runHandoffs();

const stop = async (exitCode = 0): Promise<void> => {
  if (stopping) return;
  stopping = true;
  clearInterval(previewSweep);
  pressure.dispose();
  stopUpdateChecks();
  stopUsageRefresh();
  await githubWatcher.stop();
  await githubWebhooks.stop();
  snoozes.close();
  workerControl.close();
  await workerSignIns.close();
  workerLink.close();
  await server.close();
  // one teardown failing never keeps the others, or the database, from being closed
  for (const result of await Promise.allSettled([supervisor.shutdown(), releases instanceof LocalDockerReleases ? releases.shutdown() : undefined, subscriptions.close(), webProcesses.stopAll(), consoles.stopAll(), previews.closeAll()])) {
    if (result.status === 'rejected') console.error('relay-server: shutdown step failed:', result.reason);
  }
  conn.db.close();
  process.exit(exitCode);
};
process.on('SIGTERM', () => {
  // a stop nobody asked the server for through its own update or restart (an operator, the sidecar's swap) still tells the tabs
  if (!announcedStop) announceStop({ type: 'server.lifecycle', mode: 'restarting', fromVersion: env.version, toVersion: env.version, startedAt: Date.now(), fromBootId: bootId });
  void stop();
});
process.on('SIGINT', () => void stop());
}

const isEntry = (): boolean => {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(arg)); }
  catch { return fileURLToPath(import.meta.url) === resolve(arg); }
};
if (isEntry()) void startServer();
