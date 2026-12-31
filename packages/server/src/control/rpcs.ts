import { DEFAULT_WORKFLOW_TEMPLATES, githubWebhookUrl, isNewerVersion, type EngineToServer, type ReleaseJobOutput, type ResolvedMcpServer, type RpcHandler, type RpcInput, type RpcOutput, type ServerLifecycle, type ServerToEngine, type ViewPatch } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CodedError, replyErrorOf, type ProjectServices } from '../ws/project-served';
import { addProjectHandlers } from './add-project';
import { HostInbox } from './host-inbox';
import { projectIconHandlers } from './project-icon';
import { projectOpsHandlers, type ProjectOpsName, type ProjectOpsPlane } from './project-ops';
import { integrationsListing } from '../ws/system-views';
import { coreOverridesOf, type GovernorStatus } from './governor';
import type { LeaseArbiter } from './leases';
import { pushTo, pushWorkflows, type ActiveEngines, configSnapshot } from './engines';
import type { InstallMode } from '../cli/runtime';
import type { HostAccessService } from './host-access';
import type { InstallableCli, InstallResult } from './cli-installer';
import type { HostProbe } from './host-probe';
import type { McpOAuth } from '../mcp/oauth-flows';
import type { IntegrationsService } from './integrations';
import type { McpServersService } from './mcp-servers';
import { probeRegistryTags } from '../updater/registry';
import { MediaToolProbe, type MediaToolsStatus, type UpdateSource, type UpdaterClient, type UpdaterStatus } from './server-ops';
import type { SubscriptionService } from './subscriptions';
import type { GithubOwnership } from '../external/github-ownership';
import type { GithubWebhooks } from '../external/github-webhooks';

/** The `global.*` procedures this server answers straight from `global.db`, without waking an engine. */
type GlobalName =
  | 'global.workflows.list'
  | 'global.workflows.change'
  | 'global.workflows.replaceModel'
  | 'global.projects.add'
  | 'global.projects.browse'
  | 'global.projects.setIcon'
  | 'global.settings.get'
  | 'global.settings.set'
  | 'global.usage.summary'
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
  /** The live resource governor: re-partitioned the moment a governor setting is saved, and lending the slot suggested checks are tried on. */
  readonly governor?: Pick<LeaseArbiter, 'reconfigure' | 'maxParallelSlices'> ;
  /** The folder `clone` puts repositories in; without it the host refuses to clone. */
  readonly projectsDir?: string | undefined;
  /** Relay's home: where a new project's setup is written and staged clones are listed. */
  readonly home?: string | undefined;
}

const DONE = { ok: true } as const;

/** The `global.*` procedures about the host itself: its updates, rules and telemetry. */
type HostName = 'global.server.status' | 'global.server.act' | 'global.rules' | 'global.inbox.triage';

interface ServerPlane extends ProjectOpsPlane {
  readonly store: GlobalStore;
  readonly engines: ProjectOpsPlane['engines'] & { active(): readonly string[] };
  readonly updater: Pick<UpdaterClient, 'status' | 'backup' | 'dockerPrune' | 'apply'> & { readonly assertCanApply?: () => void };
  /** The host's own Inbox items, as main.ts wires them; defaults to those `global.db` alone records. */
  readonly hostInbox?: Pick<HostInbox, 'triage'>;
  /** Shared host info reader (update-check state and host facts); defaults to a private `hostInfoReader(plane)` for isolated unit tests. */
  readonly hostInfo?: HostInfoReader;
  /** Tells open tabs a fresh update check has landed, so the `host` and `server` views re-read it now, not at their next poll. */
  readonly onUpdateChecked?: () => void;
  /** The registry and credentials of the chosen update connection (`settings.updateConnectionId`); undefined for the configured registry, anonymously. Throws when they cannot be had. */
  readonly updateAuth: () => UpdateSource | undefined;
  readonly version: string;
  /** How this host is installed and what it can reach (see {@link hostEnvironmentReader}); left out where it cannot tell. */
  readonly hostFacts?: () => Promise<HostFacts>;
  /** The host's local Docker registry as `host[:port]` (normalized `RELAY_REGISTRY`); undefined when none is configured. */
  readonly localRegistry?: string | undefined;
  /** The folder new clones land in (`RELAY_PROJECTS_DIR`); undefined when none is configured. */
  readonly projectsDir?: string | undefined;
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
  return { ...workflowHandlers(plane), ...addProjectHandlers(plane), ...projectIconHandlers(plane), ...settingsHandlers(plane), ...subscriptionHandlers(plane) };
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
  // an owner's workflow may share a built-in's slug (one made before that built-in shipped): a reset never replaces it
  const owned = store.workflows.list().some(({ workflow }) => workflow.slug === slug && !workflow.builtIn);
  if (!template || owned) throw new Error(`Workflow ${slug} is not built in: it has no defaults to reset to`);
  store.workflows.save(template);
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

/** Reads the host's info; with `waitForUpdate` it first waits for the update source's current answer, else it never does. */
export type HostInfoReader = (options?: { readonly waitForUpdate?: boolean }) => Promise<HostInfo>;

/**
 * What seldom changes about the host (its version, an update to install, its local registry), read without any
 * telemetry. The update check still answers when the update connection cannot be used: none is offered, saying why in the log.
 * The update source can take seconds (a registry on the internet), so by default a read answers at once with the last
 * answer it knows (none, before the first) while the lookup runs in the background; `onUpdateChanged` is called when
 * that lookup brings a new answer, so the view re-reads. Callers that need the answer itself pass `waitForUpdate`.
 */
export function hostInfoReader(
  plane: Pick<ServerPlane, 'updater' | 'updateAuth' | 'version' | 'localRegistry' | 'projectsDir' | 'hostFacts'>,
  onUpdateChanged?: () => void,
): HostInfoReader {
  /**
   * Since when the update source has given its current answer. It moves only when that answer does, so a poll that
   * learns nothing new leaves the `host` view unchanged and it is not re-sent.
   */
  let checkedAt: number | null = null;
  let latest: UpdaterStatus | null = null;
  let lastAnswer = 'null';
  /** The lookup under way, joined by every read meanwhile so the source is asked once at a time. */
  let pending: Promise<void> | null = null;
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
  const settle = (sidecar: UpdaterStatus | null): void => {
    const answer = JSON.stringify(sidecar);
    if (answer === lastAnswer) return;
    [latest, lastAnswer] = [sidecar, answer];
    if (sidecar !== null) checkedAt = Date.now();
    onUpdateChanged?.();
  };
  const lookUp = (): Promise<void> => (pending ??= sidecarStatus().then(settle).finally(() => void (pending = null)));
  return async ({ waitForUpdate = false } = {}) => {
    const lookup = lookUp();
    // a background lookup that fails is only logged: the last answer stays shown and the next read asks again
    if (!waitForUpdate) lookup.catch((error: unknown) => console.error('relay-server: update check failed:', error));
    const [, facts] = await Promise.all([waitForUpdate ? lookup : undefined, plane.hostFacts?.()]);
    return {
      // the environment and update progress come with the host's facts; a plane that cannot read them shows neither
      ...(facts === undefined ? {} : { ...facts, updateInfo: { checkedAt, releaseNotesUrl: null, updating: latest?.busy ?? false, stage: null } }),
      version: plane.version,
      updateAvailable: availableUpdate(latest, plane.version),
      ...(plane.localRegistry === undefined ? {} : { localRegistry: plane.localRegistry }),
      ...(plane.projectsDir === undefined ? {} : { projectsDir: plane.projectsDir }),
    };
  };
}

/** The update the source offers over `version`, else null. */
function availableUpdate(sidecar: UpdaterStatus | null, version: string): string | null {
  return sidecar?.updateAvailable && isNewerVersion(sidecar.latestVersion, version, true) ? targetOf(sidecar) || sidecar.image || null : null;
}

/** The host's own operations and, from {@link projectOpsHandlers}, those on one project's engine and files. */
export function serverHandlers(plane: ServerPlane): { readonly [N in HostName | ProjectOpsName]: RpcHandler<N> } {
  const { store, engines, updater, home } = plane;
  const cpuPercent = cpuSampler();
  const hostInfo = plane.hostInfo ?? hostInfoReader(plane);
  const mediaProbe = plane.mediaTools ? null : new MediaToolProbe();
  const hostInbox = plane.hostInbox ?? new HostInbox({ store, now: plane.now });
  const announce = (mode: ServerLifecycle['mode'], toVersion: string): void =>
    plane.announce({ type: 'server.lifecycle', mode, fromVersion: plane.version, toVersion, startedAt: plane.now(), fromBootId: plane.bootId });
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
    'global.inbox.triage': async (input: RpcInput<'global.inbox.triage'>) => {
      hostInbox.triage(input);
      return DONE;
    },
    'global.server.act': async ({ action }: RpcInput<'global.server.act'>) => {
      if (action === 'backup') await updater.backup();
      else if (action === 'dockerPrune') await updater.dockerPrune();
      // asked fresh, so the next `global.server.status` and `host` view say what the source holds now
      else if (action === 'checkUpdates') {
        await updater.status(plane.updateAuth(), { fresh: true });
        plane.onUpdateChecked?.();
      } else if (action === 'update') {
        // an install that cannot update itself says why, rather than as an unanswered status
        updater.assertCanApply?.();
        // read before the swap starts: afterwards the sidecar is busy and this server about to stop
        const source = plane.updateAuth();
        // fresh: a cached answer may predate a newly pushed (or rolled-back) image
        const status = await updater.status(source, { fresh: true });
        // an unreachable registry still answers 200 with a null digest: nothing is known to apply
        if (status === null || status.latestDigest === null) throw new CodedError('failed', 'The update source could not say what it holds, so nothing was applied: try again shortly.');
        // `:latest` can hold an older or equal release (a rollback or a re-tag): never apply it as an "update"
        if (!status.updateAvailable || !isNewerVersion(status.latestVersion, plane.version, status.updateAvailable)) throw new CodedError('conflict', `The registry's ${status.latestVersion} is not newer than the running ${plane.version}.`);
        const next = targetOf(status) || plane.version;
        await updater.apply(source);
        announce('updating', next);
      } else {
        await plane.restart();
        announce('restarting', plane.version);
      }
      return DONE;
    },
    ...projectOpsHandlers(plane),
  };
}

type Environment = RpcOutput<'global.host.environment'>;
/** The part of the environment the `host` view and `global.server.status` carry. */
type HostFacts = Pick<Environment, 'installMode' | 'service' | 'onboarding'> & { readonly capabilities: Pick<Environment['capabilities'], 'gh' | 'docker'> };

interface EnvironmentPlane {
  readonly probe: Pick<HostProbe, 'probe'>;
  readonly store: Pick<GlobalStore, 'hostAccess'>;
  readonly installMode: InstallMode;
  /** `RELAY_INITIAL_PROJECT_PATH`: the folder `relay start <path>` was given, which the wizard offers first. */
  readonly initialPath: string | null;
  /** Installs the chosen AI CLIs into Relay's tools folder, one outcome each. */
  readonly installCli: (clis: readonly InstallableCli[]) => Promise<InstallResult[]>;
  readonly now: () => number;
  /** Tells open tabs the `host` view moved on: a fresh scan, or the wizard dismissed. */
  readonly changed: () => void;
}

/**
 * The first-run wizard is due until its owner dismisses it. It never reads project or subscription counts, since the
 * wizard's own steps add both; migration 026 stamps hosts that already had either, so upgrades never see it.
 */
function onboardingOf({ store, initialPath }: EnvironmentPlane): Environment['onboarding'] {
  const { onboardingDismissedAt: dismissedAt } = store.hostAccess.get();
  return { required: dismissedAt === null, dismissedAt, initialPath };
}

/** `global.host.environment`, and the slice of it the `host` view and `global.server.status` show. */
export function hostEnvironmentHandlers(plane: EnvironmentPlane): {
  readonly handlers: { readonly 'global.host.environment': RpcHandler<'global.host.environment'> };
  readonly facts: () => Promise<HostFacts>;
} {
  const read = async (options: { readonly refresh?: boolean; readonly autoAdd?: boolean }): Promise<Environment> => {
    const { probedAt, capabilities, service } = await plane.probe.probe(options);
    return { probedAt, capabilities, installMode: plane.installMode, service, onboarding: onboardingOf(plane) };
  };
  return {
    handlers: {
      'global.host.environment': async (input) => {
        if (input.op === 'dismissOnboarding') {
          if (plane.store.hostAccess.get().onboardingDismissedAt === null) plane.store.hostAccess.dismissOnboarding(plane.now());
          plane.changed();
          return read({});
        }
        if (input.op === 'installCli') {
          const installResults = await plane.installCli(input.clis);
          // the fresh scan finds what was just installed and signs up the ones already signed in
          const environment = await read({ refresh: true, autoAdd: true });
          plane.changed();
          return { ...environment, installResults };
        }
        const environment = await read(input);
        if (input.refresh === true || input.autoAdd === true) plane.changed();
        return environment;
      },
    },
    facts: async () => {
      const { installMode, service, onboarding, capabilities } = await read({});
      return { installMode, service, onboarding, capabilities: { gh: capabilities.gh, docker: capabilities.docker } };
    },
  };
}

type HostAccessView = RpcOutput<'global.host.access'>['access'];

/** The part of {@link HostAccessService} the procedure runs. */
type HostAccessApi = Pick<HostAccessService, 'get' | 'set' | 'revealToken' | 'rotateToken' | 'testCertificates' | 'testPreviewRoute'>;

/** The host-wide webhook figures: the store's counts and pages, and the "Check again" that reads every unverified hook back. */
export interface HostWebhooksApi {
  readonly store: Pick<GlobalStore['githubWebhooks'], 'summary' | 'listConnected'>;
  recheckAll(): Promise<number>;
}

type HostWebhooksView = HostAccessView['webhooks'];

/** One overall state for the panel's headline: off until a repository is watched, then the worst thing wrong. */
function webhooksView(publicUrl: string | null, { store }: HostWebhooksApi): HostWebhooksView {
  const { totalCount, verifiedCount, attentionCount, attention } = store.summary();
  const state: HostWebhooksView['state'] = publicUrl === null ? 'no_public_url' : totalCount === 0 ? 'off'
    : attentionCount === 0 ? 'verified' : attention.every((row) => row.state === 'blocked') ? 'blocked' : 'pending';
  return {
    url: publicUrl === null ? null : githubWebhookUrl(publicUrl), bypassPath: githubWebhookUrl(''), state, totalCount, verifiedCount, attentionCount,
    attention: attention.map((row) => ({ repo: row.repo, state: row.state, problem: row.problem, detail: row.problemDetail, lastResponseCode: row.lastResponseCode, lastDeliveryAt: row.lastDeliveryAt, sharedProjects: row.projectCount })),
  };
}

type ConnectedWebhooksInput = Extract<RpcInput<'global.host.access'>, { op: 'connectedWebhooks' }>;

/** One page of healthy connected repositories, filtered and paged by the store rather than in memory. */
function connectedWebhooksPage({ store }: HostWebhooksApi, input: ConnectedWebhooksInput): NonNullable<RpcOutput<'global.host.access'>['connectedWebhooks']> {
  const { total, rows } = store.listConnected({
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.offset === undefined ? {} : { offset: input.offset }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  });
  return { total, repos: rows.map((row) => ({ repo: row.repo, sharedProjects: row.projectCount, lastDeliveryAt: row.lastDeliveryAt })) };
}

/** What the Access panel shows of the host's access: the token only as a hint, and never what the panel does not show. */
function accessView(access: ReturnType<HostAccessService['get']>, webhooks: HostWebhooksApi): HostAccessView {
  const { listenMode, bindHost, port, authMode, tokenHint, activeSessionCount, previewDomain, publicUrl, envManaged } = access;
  const cloudflare = access.cloudflare && { teamDomain: access.cloudflare.teamDomain, audience: [...access.cloudflare.audience], allowedEmails: [...access.cloudflare.allowedEmails] };
  return { listenMode, bindHost, port, authMode, tokenHint, activeSessionCount, cloudflare, previewDomain, publicUrl, webhooks: webhooksView(publicUrl, webhooks), envManaged: { ...envManaged, vars: [...envManaged.vars] } };
}

/**
 * `global.host.access`: every op answers the access as it now stands; the raw token comes back only from `revealToken`
 * and `rotateToken`. The service is read when a call arrives, since it needs the multiplexer these handlers serve.
 */
export function hostAccessHandlers(service: () => HostAccessApi, hooks: () => HostWebhooksApi): { readonly 'global.host.access': RpcHandler<'global.host.access'> } {
  return {
    'global.host.access': async (input) => {
      const access = service();
      const view = (): HostAccessView => accessView(access.get(), hooks());
      switch (input.op) {
        case 'get':
          return { access: view() };
        case 'set': {
          // `rest` keeps `op`, which the service ignores: it reads only the access fields it knows.
          const { cloudflare, ...rest } = input;
          const cf = cloudflare === undefined ? {} : { cfTeamDomain: cloudflare.teamDomain, cfAudience: cloudflare.audience, cfAllowedEmails: cloudflare.allowedEmails };
          return { access: accessView(await access.set({ ...rest, ...cf }), hooks()) };
        }
        case 'revealToken': {
          const token = access.revealToken();
          return { access: view(), token };
        }
        case 'rotateToken':
          return { access: accessView(await access.rotateToken(), hooks()), token: access.revealToken() };
        case 'testCloudflareCerts':
          return { access: view(), certTest: await access.testCertificates(input.teamDomain) };
        case 'testPreviewRoute':
          return { access: view(), previewRouteTest: await access.testPreviewRoute(input.domain) };
        case 'connectedWebhooks':
          return { access: view(), connectedWebhooks: connectedWebhooksPage(hooks(), input) };
        case 'recheckWebhooks': {
          const rechecked = await hooks().recheckAll();
          return { access: view(), rechecked };
        }
      }
    },
  };
}

/**
 * `integrations.connections`: every op answers the listing as it now stands, which the `integrations` view also pushes
 * once the write commits. A test of a saved connection records its outcome on the connection, so the listing shows it.
 */
export function integrationHandlers(
  integrations: IntegrationsService,
  mcp: McpServersService,
): { readonly 'integrations.connections': RpcHandler<'integrations.connections'> } {
  const listing = () => integrationsListing(integrations.list(), mcp.list());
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

/** The `state`, `code` and `error` of the address the authorization server sent the owner back to. */
function callbackOf(callbackUrl: string): { state: string; code?: string; error?: string } {
  let params: URLSearchParams;
  try {
    params = new URL(callbackUrl).searchParams;
  } catch {
    throw new CodedError('invalid', 'That is not the address the sign-in sent you back to');
  }
  const state = params.get('state');
  if (state === null) throw new CodedError('invalid', 'That address carries no sign-in state');
  return { state, ...(params.get('code') === null ? {} : { code: params.get('code')! }), ...(params.get('error') === null ? {} : { error: params.get('error')! }) };
}

/** `integrations.mcpBindings`: the server serves a project's opt-in itself, for the project of the connection (or engine channel) alone. */
export function mcpBindingServices(mcp: McpServersService): { readonly 'integrations.mcpBindings': NonNullable<ProjectServices['rpcs']['integrations.mcpBindings']> } {
  return {
    'integrations.mcpBindings': async (projectId, input) => ({
      bindings: input.op === 'get' ? mcp.bindings(projectId) : mcp.setBinding(projectId, input.serverId, input.enabled, input.scope),
    }),
  };
}

/** `integrations.mcp`: every op answers the servers as they now stand, which the `integrations` view also pushes once the write commits. */
export function mcpHandlers(mcp: McpServersService, oauth: McpOAuth): { readonly 'integrations.mcp': RpcHandler<'integrations.mcp'> } {
  const servers = () => ({ servers: mcp.list() });
  const withServer = (id: string) => {
    const list = mcp.list();
    return { servers: list, server: list.find((server) => server.id === id) };
  };
  return {
    'integrations.mcp': async (input) => {
      switch (input.op) {
        case 'list':
          return servers();
        case 'add': {
          const server = mcp.add(input);
          return { ...servers(), server };
        }
        case 'edit': {
          const server = mcp.edit(input);
          return { ...servers(), server };
        }
        case 'remove':
          mcp.remove(input.id);
          return servers();
        case 'test':
          return { testResult: await mcp.test(input), ...servers() };
        case 'oauthStart': {
          const started = await oauth.start(input.id, input.redirectOrigin);
          return { ...servers(), ...started };
        }
        case 'oauthFinish': {
          const { serverId } = await oauth.finish({ ...callbackOf(input.callbackUrl), expectedServerId: input.id });
          return withServer(serverId);
        }
        case 'oauthDisconnect':
          oauth.disconnect(input.id);
          return withServer(input.id);
      }
    },
  };
}

function settingsHandlers({ store, engines, governor }: ControlPlane) {
  return {
    'global.settings.get': async () => ({ settings: store.settings.get() }),
    'global.usage.summary': async ({ days }: RpcInput<'global.usage.summary'>) => store.tokenUsage.summary(days),
    'global.settings.set': async ({ changes }: RpcInput<'global.settings.set'>) => {
      store.settings.set(changes);
      const settings = store.settings.get();
      const overrides = coreOverridesOf(changes);
      if (Object.values(overrides).some((value) => value !== undefined)) governor?.reconfigure(coreOverridesOf(settings));
      const config = configSnapshot(store, governor?.maxParallelSlices());
      pushTo(engines, undefined, () => config);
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
    'global.subscriptions.signIn': (input: RpcInput<'global.subscriptions.signIn'>) => subscriptions.signIn(input),
  };
}

type HostCall = Extract<EngineToServer, { type: 'host.call' }>['call'];
type HostReply = Extract<ServerToEngine, { type: 'host.answer' | 'host.error' }>;
type HostAnswer = Extract<HostReply, { type: 'host.answer' }>['answer'];
/** The `global.*` procedures an engine may call: the IPC contract has already refused every other. */
type HostGlobalName = Exclude<HostCall['name'], EngineOnlyName | ServedProjectName>;

/** The host procedures the server serves for the calling project, not a host handler. */
type ServedProjectName = 'preview.configure' | 'preview.detect' | 'integrations.mcpBindings';

/** What answering an engine's `host.call` reaches: the host's own handlers and the server-served project procedures. */
export interface HostRoutes {
  readonly handlers: { readonly [N in HostGlobalName]: RpcHandler<N> };
  readonly project: ProjectServices;
  /** The `relay-docker` sidecar's release jobs: a release image is built and pushed by it alone. */
  readonly releases: Pick<UpdaterClient, 'startReleaseJob' | 'pollReleaseJob' | 'cancelReleaseJob'>;
  /** Resolves a release job's `connectionId` to credentials, here alone: the engine only ever names the connection. */
  readonly integrations: Pick<IntegrationsService, 'resolveRegistryAuth'>;
  /** Unseals MCP servers for an engine about to open a session, here alone: plaintext never rests in an engine. */
  readonly mcp: { resolve(projectId: string, serverIds: readonly string[]): Promise<ResolvedMcpServer[]> };
  /** Who watches an engine's pull requests and its one-click Own, answered for the calling project alone. */
  readonly githubPulls: GithubOwnership;
  readonly hostInbox?: Pick<HostInbox, 'page'>;
  /** The repository webhook of the calling project's own repository; the repository is never named by the engine. */
  readonly githubWebhooks: Pick<GithubWebhooks, 'statusForProject' | 'registerForProject' | 'removeForProject'>;
  /** The host's usage ledger, read for an engine as its own project may see it. */
  readonly tokenUsage: Pick<GlobalStore['tokenUsage'], 'summary'>;
  /** The `fetch` registry tag probes use; the platform's own when omitted. */
  readonly registryFetch?: typeof fetch;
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
    return { type: 'host.error', callId, error: replyErrorOf(error) };
  }
}

function assertOwnWorkflowScope(projectId: string, targetProjectId: string | undefined): void {
  if (targetProjectId !== undefined && targetProjectId !== projectId) {
    throw new CodedError('invalid', `An engine may only reach its own project's workflows, not ${targetProjectId}`);
  }
}

/** An engine (and so Lead) may change a connector but never the program it launches: that stays the owner's alone. */
function assertEngineSubscriptionOp(input: RpcInput<'global.subscriptions.change'>): void {
  if ((input.op === 'add' || input.op === 'edit') && input.launch !== undefined) {
    throw new CodedError('invalid', 'A connector\'s launch command may only be set by the owner in Subscriptions');
  }
}

function assertEngineSignInOp(op: RpcInput<'global.subscriptions.signIn'>['op']): void {
  if (op === 'submit' || op === 'setSecret') {
    throw new CodedError('invalid', 'Raw auth codes and secrets may only be submitted by the owner in Subscriptions');
  }
}

/**
 * An engine (and so Lead) manages HTTP servers and a project's opt-in, never a secret or a program: sign-in, raw
 * values, a client secret, a local command and a draft test all stay the owner's alone, whatever the engine sends.
 */
function assertEngineMcpOp(input: RpcInput<'integrations.mcp'>): void {
  const refuse = (what: string): never => {
    throw new CodedError('invalid', `${what} may only be set by the owner in System Settings → Integrations`);
  };
  if (input.op === 'oauthStart' || input.op === 'oauthFinish') refuse('Signing in to an MCP server');
  if (input.op === 'test' && input.config !== undefined) refuse('Testing an unsaved MCP server');
  if (input.op !== 'add' && input.op !== 'edit') return;
  const { config } = input;
  if (config === undefined) return;
  if (config.transport === 'stdio') return refuse('A local command');
  // `sealed: false` on a stored secret unlocks it, and an unlocked row's plaintext comes back in the reply.
  if (config.headers?.some((entry) => entry.value !== undefined || entry.sealed === false)) refuse('A header value or unsealing a secret');
}

/**
 * An engine (and so Lead) reads the access and may change its port and preview domain, but never who is let in or how:
 * the token, the sign-in mode, where the host listens, Cloudflare's trust root and allowed emails, and the public URL
 * stay the owner's alone. A compromised engine could otherwise install its own JWT trust root, or re-point every
 * watched repository's GitHub webhook at its own address, whatever the change looks like.
 */
function assertEngineAccessOp(input: RpcInput<'global.host.access'>): void {
  const refuse = (what: string): never => {
    throw new CodedError('invalid', `${what} may only be done by the owner in System Settings → Server & Updates`);
  };
  if (input.op === 'revealToken' || input.op === 'rotateToken') refuse('Revealing or rotating the access token');
  if (input.op === 'set' && (input.authMode !== undefined || input.listenMode !== undefined || input.cloudflare !== undefined || input.publicUrl !== undefined)) {
    refuse('Changing who is let in, how the host signs people in, where it listens or its public URL');
  }
}

/** An engine may switch a project's MCP server off, never on: enabling one lets `host.mcp.resolve` unseal its secrets for that project. */
function assertEngineBindingOp(input: RpcInput<'integrations.mcpBindings'>): void {
  if (input.op === 'set' && input.enabled) throw new CodedError('invalid', 'Switching on an MCP server for a project may only be done by the owner in Project Settings → Pipeline');
}

/** An engine (and so Lead) manages a connection's name and registry, never its access token: that stays the owner's alone. */
function assertEngineConnectionOp(input: RpcInput<'integrations.connections'>): void {
  if ((input.op === 'add' || input.op === 'edit' || input.op === 'test') && input.secret !== undefined) {
    throw new CodedError('invalid', 'A connection\'s access token may only be set or cleared by the owner in System Settings → Integrations');
  }
  // an unsaved config would aim a stored token at a host the owner never saved it for
  if (input.op === 'test' && input.config !== undefined) {
    throw new CodedError('invalid', 'Testing an unsaved connection may only be done by the owner in System Settings → Integrations');
  }
}

/** An engine (and so Lead) reads the environment, but installing and signing up AI CLIs and ending the wizard stay the owner's, in the browser. */
function assertEngineEnvironmentOp(input: RpcInput<'global.host.environment'>): void {
  if (input.op === 'installCli' || input.op === 'dismissOnboarding' || input.autoAdd === true) {
    throw new CodedError('invalid', 'Installing AI tools, setting them up on first run and dismissing the setup wizard may only be done by the owner in the browser');
  }
}

/** Both GitHub host calls answer for the calling project alone; the webhook's repository is never taken from the engine. */
async function answerGithub(routes: HostRoutes, projectId: string, call: Extract<HostCall, { name: 'host.github.pulls' | 'host.github.webhook' }>): Promise<HostAnswer> {
  if (call.name === 'host.github.pulls') return { name: call.name, output: await routes.githubPulls.handle(projectId, call.input) };
  const { input } = call;
  const { githubWebhooks } = routes;
  const output = input.op === 'get' ? await githubWebhooks.statusForProject(projectId, { refresh: input.refresh === true })
    : input.op === 'register' ? await githubWebhooks.registerForProject(projectId) : await githubWebhooks.removeForProject(projectId);
  return { name: call.name, output };
}

async function runHostCall(routes: HostRoutes, projectId: string, call: HostCall): Promise<HostAnswer> {
  switch (call.name) {
    case 'preview.configure':
      return { name: call.name, output: await servedProject(routes, projectId, call.name, call.input) };
    case 'preview.detect':
      return { name: call.name, output: await servedProject(routes, projectId, call.name, call.input) };
    case 'integrations.mcpBindings':
      assertEngineBindingOp(call.input);
      return { name: call.name, output: await servedProject(routes, projectId, call.name, call.input) };
    case 'global.projects.remove':
    case 'global.projects.rename':
    case 'global.projects.setIcon':
      return answerOwnProjectEdit(routes, projectId, call);
    case 'global.host.access':
      assertEngineAccessOp(call.input);
      return { name: call.name, output: await routes.handlers[call.name](call.input) };
    default:
      return answerEngineOnly(routes, projectId, call);
  }
}

type EngineOnlyName = Extract<HostCall['name'], `host.${string}`>;

/** The host calls only an engine makes (never in `RPC_CATALOG`); anything else is a project-less host procedure. */
async function answerEngineOnly(routes: HostRoutes, projectId: string, call: Extract<HostCall, { name: EngineOnlyName | HostGlobalName }>): Promise<HostAnswer> {
  switch (call.name) {
    case 'host.release.job':
      return { name: call.name, output: await observedReleaseJob(routes, projectId, call.input) };
    case 'host.release.probe':
      return { name: call.name, output: await releaseProbe(routes, call.input) };
    case 'host.mcp.resolve':
      return { name: call.name, output: { servers: await routes.mcp.resolve(projectId, call.input.serverIds) } };
    case 'host.inbox':
      if (!routes.hostInbox) throw new CodedError('failed', 'Host Inbox is unavailable.');
      return { name: call.name, output: routes.hostInbox.page(projectId, call.input) };
    case 'host.github.pulls':
    case 'host.github.webhook':
      return answerGithub(routes, projectId, call);
    default:
      return answerAsOwnProject(routes, projectId, call);
  }
}

/** Removing, renaming or re-iconing a project always acts on the engine's own project, whatever id its input carried. */
async function answerOwnProjectEdit(routes: HostRoutes, projectId: string, call: Extract<HostCall, { name: 'global.projects.remove' | 'global.projects.rename' | 'global.projects.setIcon' }>): Promise<HostAnswer> {
  switch (call.name) {
    case 'global.projects.remove': return { name: call.name, output: await routes.handlers[call.name]({ ...call.input, projectId }) };
    case 'global.projects.rename': return { name: call.name, output: await routes.handlers[call.name]({ ...call.input, projectId }) };
    case 'global.projects.setIcon': return { name: call.name, output: await routes.handlers[call.name]({ ...call.input, projectId }) };
  }
}

/** A project-less host procedure: what it answers is narrowed to the engine's own project, or what it may ask is limited. */
async function answerAsOwnProject(routes: HostRoutes, projectId: string, call: Extract<HostCall, { name: HostGlobalName }>): Promise<HostAnswer> {
  switch (call.name) {
    case 'global.server.status':
      return { name: call.name, output: await ownStatus(routes, projectId, call.input) };
    case 'global.workers':
      return { name: call.name, output: await ownWorkers(routes, call.input) };
    case 'global.usage.summary':
      // an engine learns no other project's name or id: storage folds their rows into one
      return { name: call.name, output: routes.tokenUsage.summary(call.input.days, projectId) };
    default:
      assertEngineGlobalCall(projectId, call);
      return answerGlobal(routes, call);
  }
}

/** Refuses a project-less host procedure an engine may make only in part: the owner's screens are never limited so. */
function assertEngineGlobalCall(projectId: string, call: Extract<HostCall, { name: HostGlobalName }>): void {
  switch (call.name) {
    case 'global.workflows.list':
    case 'global.workflows.change':
      return assertOwnWorkflowScope(projectId, call.input.projectId);
    case 'integrations.mcp':
      return assertEngineMcpOp(call.input);
    case 'integrations.connections':
      return assertEngineConnectionOp(call.input);
    case 'global.subscriptions.change':
      return assertEngineSubscriptionOp(call.input);
    case 'global.subscriptions.signIn':
      return assertEngineSignInOp(call.input.op);
    case 'global.host.environment':
      return assertEngineEnvironmentOp(call.input);
    default:
      return;
  }
}

/** Runs a server-served project procedure for the engine's own project, refused when this server does not serve it. */
function servedProject<N extends ServedProjectName>(routes: HostRoutes, projectId: string, name: N, input: RpcInput<N>): Promise<RpcOutput<N>> {
  const served = routes.project.rpcs[name] as ((projectId: string, input: RpcInput<N>) => Promise<RpcOutput<N>>) | undefined;
  if (!served) throw new CodedError('notFound', `${name} is not served by this server`);
  return served(projectId, input);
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

/**
 * The workers as an engine sees them: machines are the host's and shared by every project. `pair`, `sshSetup` and
 * `approveJoin` are reached only by Lead's approval cards.
 */
async function ownWorkers(routes: HostRoutes, input: RpcInput<'global.workers'>): Promise<RpcOutput<'global.workers'>> {
  if (input.op === 'signInCode') throw new CodedError('invalid', 'Raw auth codes may only be submitted by the owner in Server Settings → Workers');
  return routes.handlers['global.workers'](input);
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
 * A release job for the calling engine's project alone: the project is the one the IPC channel belongs to, and the IPC
 * schema refuses every field a job does not have, so nothing the engine sends can point the sidecar at another project.
 * A named connection's credentials are resolved here, only for the registry it was saved for, and never for `verify`.
 */
async function releaseJob(
  { releases, integrations }: Pick<HostRoutes, 'releases' | 'integrations'>,
  projectId: string,
  input: Extract<HostCall, { name: 'host.release.job' }>['input'],
): Promise<ReleaseJobOutput> {
  switch (input.op) {
    case 'start': {
      // the IPC schema admits only a job's own fields (never a project), so what is left of the input goes on as it is
      const { op, connectionId, ...job } = input;
      void op; // the procedure's own discriminant is not part of the sidecar's job
      // a verify job runs the owner's own command: it is never handed a registry credential
      const auth = connectionId === undefined || job.phase === 'verify' ? undefined : integrations.resolveRegistryAuth(connectionId, job.registry).auth;
      return releases.startReleaseJob(projectId, { ...job, ...(auth === undefined ? {} : { auth }) });
    }
    case 'poll':
      return releases.pollReleaseJob(projectId, input.jobId);
    case 'cancel':
      return releases.cancelReleaseJob(projectId, input.jobId);
  }
}

/**
 * Whether tags exist in `input.registry`, probed with the named connection's credentials (resolved here, only for the
 * registry it was saved for) or anonymously when none is named.
 */
async function releaseProbe(
  { integrations, registryFetch = fetch }: Pick<HostRoutes, 'integrations' | 'registryFetch'>,
  input: Extract<HostCall, { name: 'host.release.probe' }>['input'],
): Promise<Extract<HostAnswer, { name: 'host.release.probe' }>['output']> {
  const access = input.connectionId === undefined ? undefined : integrations.resolveRegistryAuth(input.connectionId, input.registry);
  return { results: await probeRegistryTags(registryFetch, input.registry, input.targets, access?.auth, access?.scheme) };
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
