import { DEFAULT_WORKFLOW_TEMPLATES, isNewerVersion, type EngineToServer, type ReleaseJobOutput, type RpcHandler, type RpcInput, type RpcOutput, type ServerLifecycle, type ServerToEngine, type ViewPatch } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { projectDataDir } from '../http/layout';
import { CodedError, type ProjectServices } from '../ws/project-served';
import { integrationsListing } from '../ws/system-views';
import { coreOverridesOf, type CoreOverrides, type GovernorStatus } from './governor';
import { pushAgents, pushTo, pushWorkflows, type ActiveEngines } from './engines';
import type { IntegrationsService } from './integrations';
import { checkRepository, initRepository, listFolder, makeFolder } from './projects';
import { MediaToolProbe, type MediaToolsStatus, type ProjectBackups, type UpdateSource, type UpdaterClient, type UpdaterStatus } from './server-ops';
import type { SubscriptionService } from './subscriptions';

/** The `global.*` procedures this server answers straight from `global.db`, without waking an engine. */
type GlobalName =
  | 'global.workflows.list'
  | 'global.workflows.change'
  | 'global.workflows.replaceModel'
  | 'global.projects.add'
  | 'global.projects.browse'
  | 'global.agents.list'
  | 'global.agents.read'
  | 'global.agents.change'
  | 'global.settings.get'
  | 'global.settings.set'
  | 'global.subscriptions.list'
  | 'global.subscriptions.registry'
  | 'global.subscriptions.change'
  | 'global.subscriptions.probe'
  | 'global.subscriptions.signIn';

type GlobalHandlers = { readonly [N in GlobalName]: RpcHandler<N> };

interface ControlPlane {
  readonly store: GlobalStore;
  readonly engines: ActiveEngines;
  readonly subscriptions: SubscriptionService;
  /** The live resource governor (the `LeaseArbiter`), re-partitioned the moment a governor setting is saved. */
  readonly governor?: { reconfigure(overrides: CoreOverrides): void };
}

const DONE = { ok: true } as const;

/** The `global.*` procedures that run the host itself: its sidecar, its engines' processes and their files. */
type ServerName = 'global.server.status' | 'global.server.act' | 'global.projects.remove' | 'global.projects.restartEngine' | 'global.projects.backups' | 'global.rules';

/** What `serverHandlers` needs of the engine supervisor. */
interface EngineControl {
  active(): readonly string[];
  restart(projectId: string): Promise<void>;
  whileStopped<T>(projectId: string, work: () => Promise<T>): Promise<T>;
}

interface ServerPlane {
  readonly store: GlobalStore;
  readonly engines: EngineControl;
  readonly updater: Pick<UpdaterClient, 'status' | 'backup' | 'dockerPrune' | 'apply'>;
  /** The registry and credentials of the chosen update connection (`settings.updateConnectionId`); undefined for the configured registry, anonymously. Throws when they cannot be had. */
  readonly updateAuth: () => UpdateSource | undefined;
  readonly backups: ProjectBackups;
  /** Relay's home: each project's data under `projects/<id>/`, its snapshots under `project-backups/<id>/`. */
  readonly home: string;
  readonly version: string;
  /** The host's local Docker registry as `host[:port]` (normalized `RELAY_REGISTRY`); undefined when none is configured. */
  readonly localRegistry?: string | undefined;
  /** This process's `/api/health` boot id: what a tab compares to know the restarted server is a new one. */
  readonly bootId: string;
  readonly now: () => number;
  /** Tells every open tab the server is about to stop, once an update or restart has been accepted. */
  readonly announce: (event: ServerLifecycle) => void;
  readonly uptimeMs: () => number;
  /** CPU time every core has spent, and of it idle, since boot (ms), with the core count and 1-minute load average. */
  readonly cpu: () => { readonly idleMs: number; readonly totalMs: number; readonly cores: number; readonly load1m: number };
  readonly memory: () => { readonly totalBytes: number; readonly freeBytes: number; readonly rssBytes: number };
  readonly disk: () => { readonly freeBytes: number; readonly totalBytes: number };
  /** Host media-inspection CLI availability; defaults to a cached `MediaToolProbe` when omitted. */
  readonly mediaTools?: () => Promise<MediaToolsStatus>;
  /** The resource governor's state: pressure, core partition, lease load and the last hour by project (in memory only). */
  readonly governor?: () => GovernorStatus;
  /** Restarts this server: through the sidecar when there is one, else by stopping (its supervisor starts it again). */
  readonly restart: () => Promise<void>;
}

/** Every `global.*` handler over one control plane. A change pushes the matching snapshot to the engines it affects. */
export function globalHandlers(plane: ControlPlane): GlobalHandlers {
  return { ...workflowHandlers(plane), ...projectHandlers(plane), ...agentHandlers(plane), ...settingsHandlers(plane), ...subscriptionHandlers(plane) };
}

function workflowHandlers({ store, engines, subscriptions }: ControlPlane) {
  const push = (projectId?: string): void => pushWorkflows(store, engines, subscriptions.catalog(), projectId);
  return {
    'global.workflows.list': async ({ projectId }: RpcInput<'global.workflows.list'>) => ({ workflows: store.workflows.list(projectId) }),
    'global.workflows.change': async (input: RpcInput<'global.workflows.change'>) => {
      if (input.op === 'save') store.workflows.save(input.workflow, input.projectId);
      else if (input.op === 'remove') store.workflows.remove(input.slug, input.projectId);
      else resetWorkflow(store, input.slug, input.projectId);
      push(input.projectId);
      return DONE;
    },
    /** One transaction across the host's workflows and every override: cold projects read the result when they wake. */
    'global.workflows.replaceModel': async ({ from, to, projectId }: RpcInput<'global.workflows.replaceModel'>) => {
      const replaced = store.workflows.replaceModel(from, to, projectId);
      if (replaced.updatedSlots > 0) push(projectId);
      return replaced;
    },
  };
}

/** A project's override is dropped (it runs the host's again); a built-in host workflow goes back to its template. */
function resetWorkflow(store: GlobalStore, slug: string, projectId: string | undefined): void {
  if (projectId !== undefined) {
    store.workflows.remove(slug, projectId);
    return;
  }
  const template = Object.hasOwn(DEFAULT_WORKFLOW_TEMPLATES, slug) ? DEFAULT_WORKFLOW_TEMPLATES[slug as keyof typeof DEFAULT_WORKFLOW_TEMPLATES] : undefined;
  if (!template) throw new Error(`Workflow ${slug} is not built in: it has no defaults to reset to`);
  store.workflows.save(template);
}

function projectHandlers({ store }: ControlPlane) {
  const register = (path: string, name: string): RpcOutput<'global.projects.add'> => {
    const projects = store.projects.list();
    const existing = projects.find((project) => project.path === path);
    if (existing) throw new CodedError('conflict', `${path} is already a project (${existing.name}): open it from the project list instead of adding it again`);
    const projectId = randomUUID();
    // TODO(storage): the store picks MAX(position) + 1 in the INSERT once the storage lane allows it
    const last = projects.at(-1);
    store.projects.add({ id: projectId, name, path, position: last === undefined ? 0 : last.position + 1 });
    return { projectId, said: `Added ${name}` };
  };
  return {
    'global.projects.add': async (input: RpcInput<'global.projects.add'>) => {
      if (input.op === 'folder') {
        const top = await checkRepository(input.path);
        return register(top, basename(top));
      }
      if (input.op === 'init') {
        const real = await initRepository(input.path);
        return register(real, input.name ?? basename(real));
      }
      throw new Error(`Adding a project by ${input.op} is not served yet`);
    },
    'global.projects.browse': async (input: RpcInput<'global.projects.browse'>) => {
      if (input.op === 'mkdir') await makeFolder(input.path);
      return { path: input.path, entries: await listFolder(input.path) };
    },
  };
}

/**
 * Busy CPU percent between one reading of the cores' summed times and the next (the first, since boot): what the host
 * did while the owner watched, not a lifetime average.
 */
function cpuSampler(): (idleMs: number, totalMs: number) => number {
  let last = { idleMs: 0, totalMs: 0, percent: 0 };
  return (idleMs, totalMs) => {
    const [idle, total] = [idleMs - last.idleMs, totalMs - last.totalMs];
    // asked again within the same OS tick, the cores have not moved: the last reading still stands
    if (total <= 0) return last.percent;
    last = { idleMs, totalMs, percent: Math.round(Math.min(100, Math.max(0, (1 - idle / total) * 100)) * 10) / 10 };
    return last.percent;
  };
}

/** What an update would install: the release's real version, else a digest prefix. */
const targetOf = (sidecar: UpdaterStatus | null): string | undefined => sidecar?.latestVersion ?? sidecar?.latestDigest?.slice(0, 19);

type HostInfo = Extract<ViewPatch['view'], { name: 'host' }>['value'];

/**
 * What seldom changes about the host (its version, an update to install, its local registry), read without any
 * telemetry. The update check still answers when the update connection cannot be used: none is offered, saying why in the log.
 */
export function hostInfoReader(plane: Pick<ServerPlane, 'updater' | 'updateAuth' | 'version' | 'localRegistry'>): () => Promise<HostInfo> {
  const sidecarStatus = (): Promise<UpdaterStatus | null> => {
    let source: UpdateSource | undefined;
    try {
      source = plane.updateAuth();
    } catch (error) {
      console.error(`relay-server: cannot check for updates: ${error instanceof Error ? error.message : String(error)}`);
      return Promise.resolve(null);
    }
    return plane.updater.status(source);
  };
  return async () => {
    const sidecar = await sidecarStatus();
    return {
      version: plane.version,
      updateAvailable: sidecar?.updateAvailable && isNewerVersion(sidecar.latestVersion, plane.version, true) ? targetOf(sidecar) || sidecar.image || null : null,
      ...(plane.localRegistry === undefined ? {} : { localRegistry: plane.localRegistry }),
    };
  };
}

/** The host's own operations; nothing here reads more than the one project it names. */
export function serverHandlers(plane: ServerPlane): { readonly [N in ServerName]: RpcHandler<N> } {
  const { store, engines, updater, backups, home } = plane;
  const cpuPercent = cpuSampler();
  const hostInfo = hostInfoReader(plane);
  const mediaProbe = plane.mediaTools ? null : new MediaToolProbe();
  const announce = (mode: ServerLifecycle['mode'], toVersion: string): void =>
    plane.announce({ type: 'server.lifecycle', mode, fromVersion: plane.version, toVersion, startedAt: plane.now(), fromBootId: plane.bootId });
  const projectOf = (projectId: string) => {
    const project = store.projects.get(projectId);
    if (!project) throw new CodedError('notFound', `No project ${projectId}`);
    return project;
  };
  return {
    'global.server.status': async () => {
      const [info, mediaTools] = await Promise.all([
        hostInfo(),
        plane.mediaTools ? plane.mediaTools() : mediaProbe!.status(),
      ]);
      const [cpu, memory, disk] = [plane.cpu(), plane.memory(), plane.disk()];
      return {
        ...info,
        uptimeMs: plane.uptimeMs(),
        diskFreeBytes: disk.freeBytes,
        cpu: { percent: cpuPercent(cpu.idleMs, cpu.totalMs), load1m: Math.max(0, cpu.load1m), cores: cpu.cores },
        memory: { usedBytes: Math.max(0, memory.totalBytes - memory.freeBytes), totalBytes: memory.totalBytes, rssBytes: memory.rssBytes },
        disk: { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes, usedBytes: Math.max(0, disk.totalBytes - disk.freeBytes) },
        engines: { active: engines.active().length, total: store.projects.count() },
        mediaTools,
        ...(plane.governor ? { governor: plane.governor() } : {}),
      };
    },
    'global.rules': (input: RpcInput<'global.rules'>) => appRules(home, input),
    'global.server.act': async ({ action }: RpcInput<'global.server.act'>) => {
      if (action === 'backup') await updater.backup();
      else if (action === 'dockerPrune') await updater.dockerPrune();
      else if (action === 'update') {
        // read before the swap starts: afterwards the sidecar is busy and this server about to stop
        const source = plane.updateAuth();
        // fresh: a cached answer may predate a newly pushed (or rolled-back) image
        const status = await updater.status(source, { fresh: true });
        if (status === null) throw new CodedError('failed', 'relay-updater could not say what the registry holds, so nothing was applied: try again shortly.');
        // `:latest` can hold an older or equal release (a rollback or a re-tag): never apply it as an "update"
        if (!isNewerVersion(status.latestVersion, plane.version, true)) throw new CodedError('conflict', `The registry's ${status.latestVersion} is not newer than the running ${plane.version}.`);
        const next = targetOf(status) || plane.version;
        await updater.apply(source);
        announce('updating', next);
      } else {
        await plane.restart();
        announce('restarting', plane.version);
      }
      return DONE;
    },
    /** The engine is stopped and kept stopped while the project is unregistered, so nothing wakes it half-removed. */
    'global.projects.remove': async ({ projectId, deleteFiles }: RpcInput<'global.projects.remove'>) => {
      const project = projectOf(projectId);
      await engines.whileStopped(projectId, async () => store.projects.remove(projectId));
      await Promise.all([
        rm(projectDataDir(home, projectId), { recursive: true, force: true }),
        rm(join(home, 'project-backups', projectId), { recursive: true, force: true }),
        deleteFiles ? rm(project.path, { recursive: true, force: true }) : undefined,
      ]);
      return DONE;
    },
    'global.projects.restartEngine': async ({ projectId }: RpcInput<'global.projects.restartEngine'>) => {
      projectOf(projectId);
      await engines.restart(projectId);
      return DONE;
    },
    'global.projects.backups': async (input: RpcInput<'global.projects.backups'>) => {
      projectOf(input.projectId);
      if (input.op === 'list') return { backups: await backups.list(input.projectId) };
      if (input.op === 'create') return { backups: await backups.create(input.projectId) };
      return { backups: await backups.restore(input.projectId, input.backupId, (install) => engines.whileStopped(input.projectId, install)) };
    },
  };
}

/**
 * `integrations.connections`: every op answers the listing as it now stands, which the `integrations` view also pushes
 * once the write commits. A test of a saved connection records its outcome on the connection, so the listing shows it.
 */
export function integrationHandlers(integrations: IntegrationsService): { readonly 'integrations.connections': RpcHandler<'integrations.connections'> } {
  const listing = () => integrationsListing(integrations.list());
  return {
    'integrations.connections': async (input) => {
      switch (input.op) {
        case 'list':
          return listing();
        case 'add':
          return { connection: integrations.add(input), ...listing() };
        case 'edit':
          return { connection: integrations.edit(input), ...listing() };
        case 'remove':
          integrations.remove(input.id);
          return listing();
        case 'test':
          return { testResult: await integrations.test(input), ...listing() };
      }
    },
  };
}

function agentHandlers({ store, engines }: ControlPlane) {
  return {
    'global.agents.list': async () => ({ agents: store.agents.list() }),
    'global.agents.read': async ({ name }: RpcInput<'global.agents.read'>) => {
      const agent = store.agents.read(name);
      if (!agent) throw new Error(`No agent ${name}`);
      return agent;
    },
    'global.agents.change': async (input: RpcInput<'global.agents.change'>) => {
      // An agent is saved under its trimmed name, so it is found, removed and reset by that name too.
      const name = input.name.trim();
      const stored = store.agents.read(name);
      if (input.op === 'save') store.agents.save(agentToSave({ ...input, name }, stored));
      else if (input.op === 'remove') removeAgent(store, name, stored);
      else resetAgent(store, name);
      pushAgents(store, engines);
      return DONE;
    },
  };
}

type Agent = RpcOutput<'global.agents.read'>;

/** Only a custom agent can be removed: a built-in one is part of every workflow. */
function removeAgent(store: GlobalStore, name: string, stored: Agent | undefined): void {
  if (!stored) throw new Error(`No agent ${name}`);
  if (!stored.custom) throw new Error(`${name} cannot be removed: it is built in`);
  store.agents.remove(name);
}

/** A built-in agent goes back to the definition Relay ships; a custom one has none to go back to. */
function resetAgent(store: GlobalStore, name: string): void {
  const shipped = store.agents.defaultFor(name);
  if (!shipped) throw new Error(`${name} cannot be reset: it is not built in`);
  store.agents.save(shipped);
}

/** The saved agent: what the change gives, the stored definition for what it leaves out, and plain defaults for a new one. */
function agentToSave(input: Extract<RpcInput<'global.agents.change'>, { op: 'save' }>, stored: Agent | undefined): Agent {
  const base = stored ?? { role: input.name, tools: [], custom: true };
  return {
    name: input.name,
    role: input.role ?? base.role,
    instructions: input.instructions,
    tools: input.tools ?? base.tools,
    custom: base.custom,
  };
}

function settingsHandlers({ store, engines, governor }: ControlPlane) {
  return {
    'global.settings.get': async () => ({ settings: store.settings.get() }),
    'global.settings.set': async ({ changes }: RpcInput<'global.settings.set'>) => {
      store.settings.set(changes);
      const settings = store.settings.get();
      const overrides = coreOverridesOf(changes);
      if (Object.values(overrides).some((value) => value !== undefined)) governor?.reconfigure(coreOverridesOf(settings));
      const config = { settings };
      pushTo(engines, undefined, () => ({ type: 'snapshot.config', config }));
      return DONE;
    },
  };
}

function subscriptionHandlers({ subscriptions }: ControlPlane) {
  const change = async (input: RpcInput<'global.subscriptions.change'>): Promise<void> => {
    switch (input.op) {
      case 'add': return subscriptions.add(input);
      case 'edit': return subscriptions.edit(input);
      case 'remove': return subscriptions.remove(input.id);
      case 'refreshUsage': return subscriptions.refreshUsage(input.id, input.force ?? false);
      case 'checkUpdates': return subscriptions.checkUpdates(input.id);
      case 'update': return subscriptions.update(input.id, input.targetVersion);
      case 'carryOn': return subscriptions.carryOn(input.id);
    }
  };
  return {
    'global.subscriptions.list': async () => ({ subscriptions: subscriptions.list() }),
    'global.subscriptions.registry': ({ refresh }: RpcInput<'global.subscriptions.registry'>) => subscriptions.registry(refresh ?? false),
    'global.subscriptions.change': async (input: RpcInput<'global.subscriptions.change'>) => {
      await change(input);
      return DONE;
    },
    'global.subscriptions.probe': ({ id, force }: RpcInput<'global.subscriptions.probe'>) => subscriptions.probe(id, force ?? false),
    'global.subscriptions.signIn': ({ id, methodId }: RpcInput<'global.subscriptions.signIn'>) => subscriptions.signIn(id, methodId),
  };
}

type HostCall = Extract<EngineToServer, { type: 'host.call' }>['call'];
type HostReply = Extract<ServerToEngine, { type: 'host.answer' | 'host.error' }>;
type HostAnswer = Extract<HostReply, { type: 'host.answer' }>['answer'];
/** The `global.*` procedures an engine may call: the IPC contract has already refused every other. */
type HostGlobalName = Exclude<HostCall['name'], 'host.release.job' | 'preview.saveRecipe' | 'preview.backup'>;

/** What answering an engine's `host.call` reaches: the host's own handlers and the server-served preview procedures. */
export interface HostRoutes {
  readonly handlers: { readonly [N in HostGlobalName]: RpcHandler<N> };
  readonly project: ProjectServices;
  /** The `relay-updater` sidecar's release jobs: a release image is built and pushed by it alone. */
  readonly releases: Pick<UpdaterClient, 'startReleaseJob' | 'pollReleaseJob' | 'cancelReleaseJob'>;
  /** Resolves a release job's `connectionId` to credentials, here alone: the engine only ever names the connection. */
  readonly integrations: Pick<IntegrationsService, 'resolveRegistryAuth'>;
  /** Called whenever a push job is seen succeeded: a newly published image makes the update status cache stale. */
  readonly onReleasePushed?: () => void;
}

/**
 * Answers an engine's `host.call` for that engine's project alone: a procedure naming a project is pinned to it (or
 * refused when it names another), so no engine reaches another project's data, backups or workflows.
 */
export async function answerHostCall(routes: HostRoutes, projectId: string, { callId, call }: Extract<EngineToServer, { type: 'host.call' }>): Promise<HostReply> {
  try {
    return { type: 'host.answer', callId, answer: await runHostCall(routes, projectId, call) };
  } catch (error) {
    const code = error instanceof CodedError ? error.code : 'failed';
    return { type: 'host.error', callId, error: { code, message: error instanceof Error ? error.message : String(error) } };
  }
}

async function runHostCall(routes: HostRoutes, projectId: string, call: HostCall): Promise<HostAnswer> {
  switch (call.name) {
    case 'host.release.job':
      return { name: call.name, output: await observedReleaseJob(routes, projectId, call.input) };
    case 'preview.saveRecipe':
      return { name: call.name, output: await servedPreview(routes, call.name, 'Saving a run recipe')(projectId, call.input) };
    case 'preview.backup':
      return { name: call.name, output: await servedPreview(routes, call.name, "Backing up the product's data")(projectId, call.input) };
    case 'global.projects.remove':
      return { name: call.name, output: await routes.handlers[call.name]({ ...call.input, projectId }) };
    case 'global.workflows.list':
    case 'global.workflows.change':
      if (call.input.projectId !== undefined && call.input.projectId !== projectId) {
        throw new CodedError('invalid', `An engine may only reach its own project's workflows, not ${call.input.projectId}`);
      }
      return answerGlobal(routes, call);
    case 'global.server.status':
      return { name: call.name, output: await ownStatus(routes, projectId, call.input) };
    default:
      return answerGlobal(routes, call);
  }
}

/** The server-served preview procedure `name` an engine reaches, refused when this server does not serve previews. */
function servedPreview<N extends 'preview.saveRecipe' | 'preview.backup'>(
  routes: HostRoutes, name: N, what: string,
): (projectId: string, input: RpcInput<N>) => Promise<RpcOutput<N>> {
  const served = routes.project.rpcs[name];
  if (!served) throw new CodedError('notFound', `${what} is not served by this server`);
  return served;
}

/**
 * The host's status as an engine sees it: the host-wide figures, and of the governor's per-project lines only its own
 * project's, never another project's telemetry. The owner's screens call the procedure directly and see every project.
 */
async function ownStatus(routes: HostRoutes, projectId: string, input: RpcInput<'global.server.status'>): Promise<RpcOutput<'global.server.status'>> {
  const status = await routes.handlers['global.server.status'](input);
  if (status.governor === undefined) return status;
  return { ...status, governor: { ...status.governor, projects: status.governor.projects.filter((entry) => entry.projectId === projectId) } };
}

/** A host procedure that names no project, answered by its handler as the owner's screens are. */
async function answerGlobal(routes: HostRoutes, call: Extract<HostCall, { name: HostGlobalName }>): Promise<HostAnswer> {
  const handler = routes.handlers[call.name] as (input: typeof call.input) => Promise<unknown>;
  return { name: call.name, output: await handler(call.input) } as HostAnswer;
}

/** Runs `releaseJob`, telling `onReleasePushed` whenever the answer shows a push job succeeded. */
async function observedReleaseJob(
  routes: HostRoutes,
  projectId: string,
  input: Extract<HostCall, { name: 'host.release.job' }>['input'],
): Promise<ReleaseJobOutput> {
  const output = await releaseJob(routes, projectId, input);
  if (output.phase === 'push' && output.status === 'succeeded') routes.onReleasePushed?.();
  return output;
}

/**
 * A release job for the calling engine's project alone: the project is the one the IPC channel belongs to, and the
 * fields sent on are named one by one, so nothing the engine sends can point the sidecar at another project. A named
 * connection's credentials are resolved here, only for the registry it was saved for.
 */
async function releaseJob(
  { releases, integrations }: Pick<HostRoutes, 'releases' | 'integrations'>,
  projectId: string,
  input: Extract<HostCall, { name: 'host.release.job' }>['input'],
): Promise<ReleaseJobOutput> {
  switch (input.op) {
    case 'start': {
      const { idempotencyKey, phase, registry, image, version, commitId, dockerfile, context, connectionId } = input;
      return releases.startReleaseJob(projectId, {
        idempotencyKey, phase, registry, image, version, commitId,
        ...(dockerfile === undefined ? {} : { dockerfile }),
        ...(context === undefined ? {} : { context }),
        ...(connectionId === undefined ? {} : { auth: integrations.resolveRegistryAuth(connectionId, registry) }),
      });
    }
    case 'poll':
      return releases.pollReleaseJob(projectId, input.jobId);
    case 'cancel':
      return releases.cancelReleaseJob(projectId, input.jobId);
  }
}

/**
 * The host's own house rules, `<home>/rules.md`: none yet reads as empty. A save writes a sibling temp file and renames
 * it over the rules, so a crash mid-write never leaves them truncated; the temp file is removed when the save fails.
 */
async function appRules(home: string, input: RpcInput<'global.rules'>): Promise<RpcOutput<'global.rules'>> {
  const file = join(home, 'rules.md');
  if (input.op === 'set') {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, input.content, 'utf8');
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    return { content: input.content };
  }
  try {
    return { content: await readFile(file, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: '' };
    throw error;
  }
}
