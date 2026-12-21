// The host's one subscription service: it serves every `global.subscriptions.*` procedure, probes tools and reads their
// usage (one run per subscription at a time, at most 4 tool processes at once), updates connectors safely, and pushes
// what changed to the engines that are running. `global.db` holds every fact, so a restart loses nothing.
import { parsePackageSpec, quotaWindowsFor, subscriptionSecretKeyProblems, type LaunchConfig, type QuotaWindow, type RpcInput, type RpcOutput, type StepSlotConfig, type Subscription, type ToolBridge } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { messageOf } from '../providers/json';
import { validateLaunch, withSecretEnv } from '../providers/launch';
import { ProviderRegistry } from '../providers/registry';
import { RegistryClient } from '../providers/registry-client';
import { OVERAGE_NOTE } from '../providers/usage-parsers';
import type { AcpProbe, ProviderTools } from '../providers/types';
import { ConnectorUpdater, probeRecord } from '../providers/updater';
import { CodedError } from '../ws/project-served';
import { AuthFlowManager, redactAuthOutput, type AuthDriverContext } from './auth-flows';
import { pushQuota, pushSecrets, pushTo, pushWorkflows, type ActiveEngines, type Catalog, type SecretsSnapshot } from './engines';
import type { SecretBox } from './secret-box';

/** How long a probe's models are served before the tool is asked again (unless forced). */
const PROBE_FRESH_MS = 5 * 60_000;
/** A full subscription's usage is read again this long before its window resets. */
const RESET_APPROACH_MS = 2 * 60_000;
/** The most tool processes (probes, usage reads, updates) running at once, however many subscriptions there are. */
const MAX_TOOL_PROCESSES = 4;
/** Actionable message stored on a subscription when a sealed secret cannot be opened under this host's key. */
const UNREADABLE_SECRET_ERROR = 'Stored credential could not be decrypted with this host key; re-enter it in Subscriptions';
const MAX_SECRET_VALUE = 4_096;
/** Grace window after a fresh sign-in during which stale worker auth-failure reports are ignored. */
const FRESH_AUTH_GRACE_MS = 10_000;
const MAX_AUTH_FAILURE_REASON = 300;
/** Minimum spacing between registry version checks run during background idle maintenance. */
const AUTO_UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
/** Cap on remembered failed/undone auto-update target versions per subscription. */
const MAX_SKIPPED_AUTO_UPDATES = 32;

type Change<Op extends string> = Extract<RpcInput<'global.subscriptions.change'>, { op: Op }>;
type BuiltIn = ReturnType<GlobalStore['subscriptions']['builtIn']>;

/** `tools` with its processes run at most `max` at a time; the rest wait their turn in order. */
function limitTools(tools: ProviderTools, max: number): ProviderTools {
  let running = 0;
  const waiting: (() => void)[] = [];
  const gated = async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next(); // the slot passes straight on
      else running -= 1;
    }
  };
  return {
    ...tools,
    probe: (launch, options) => gated(() => tools.probe(launch, options)),
    run: (...args) => gated(() => tools.run(...args)),
    ...(tools.rpc && { rpc: (...args: Parameters<NonNullable<ProviderTools['rpc']>>) => gated(() => tools.rpc!(...args)) }),
  };
}

/** `change`'s tool bridge when it sets one: left out, a new subscription is `mcp` and an edited one keeps its own. */
const bridgeOf = ({ toolBridge }: Change<'add'> | Change<'edit'>): { toolBridge?: ToolBridge } => (toolBridge === undefined ? {} : { toolBridge });

/** The version facts a launch implies: its package's, else the built-in's when it runs the built-in's program, else the owner's. */
function versionFor(launch: LaunchConfig, builtIn: BuiltIn): { packageName: string | null; updateKind: Subscription['version']['updateKind'] } {
  const spec = parsePackageSpec(launch);
  if (spec) return { packageName: spec.packageName, updateKind: spec.kind };
  if (builtIn?.version && builtIn.launch.command === launch.command) return builtIn.version;
  return { packageName: null, updateKind: 'own' };
}

/**
 * Whether a full window can open before its reset, so reading its usage again may say something new: a pooled
 * organization window (metered with no per-seat limit, which a top-up reopens mid-month) or one whose plan permits paid overage.
 */
const mayReopen = (window: QuotaWindow): boolean =>
  ((window.unit ?? 'percent') !== 'percent' && window.limitValue == null) || (window.note?.includes(OVERAGE_NOTE) ?? false);

/**
 * Whether the subscription can do nothing until well after `now`: a window over all models, or every window its provider
 * counts, is full and resets later than that. Reading its usage again would only say so again, unless a full window may
 * reopen early (`mayReopen`). A full window of one model is not enough.
 */
function exhausted(subscription: Subscription, now: number): boolean {
  const windows = quotaWindowsFor(subscription.providerKey, subscription.quotaWindows);
  const blocked = windows.filter((window) => window.usedPercent >= 100 && !mayReopen(window) && window.resetsAt !== null && window.resetsAt - RESET_APPROACH_MS > now);
  return blocked.some((window) => window.scope === null) || (windows.length > 0 && blocked.length === windows.length);
}

const isActiveAuthPhase = (flow: Subscription['auth']['authFlow']): boolean =>
  flow != null && (flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'verifying');

/**
 * Whether the persisted version note keeps `available` from being auto-applied, across restarts: the last update failed
 * (held until the owner acts), or the owner undid from exactly that version. After an ordinary update `undo` is the
 * older version, never a later one, so it holds nothing back.
 */
const heldBackByNote = ({ note }: Subscription['version'], available: string): boolean => note !== null && (note.bad || note.undo === available);

/** Whether `latest` still runs the tool `probed` was: the same provider and launch. */
const sameTool = (probed: Subscription, latest: Subscription): boolean =>
  probed.providerKey === latest.providerKey && JSON.stringify(probed.launch) === JSON.stringify(latest.launch);

/** Settles every task, then throws what failed (one error as itself, several together). */
async function settleAll(tasks: readonly Promise<unknown>[], what: string): Promise<void> {
  const failures = (await Promise.allSettled(tasks)).flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} ${what} failed`);
}

/** One usage read of a subscription, held by identity so only the read the map still holds may record what it found. */
interface UsageRead {
  promise: Promise<void>;
}

export class SubscriptionService {
  private readonly tools: ProviderTools;
  private readonly providers: ProviderRegistry;
  private readonly registryClient: RegistryClient;
  private readonly updater: ConnectorUpdater;
  private readonly probing = new Map<string, Promise<void>>();
  /** The usage read under way per subscription. An entry leaves the map when its read ends or the state it read is invalidated, so a read still in the map is current. */
  private readonly reading = new Map<string, UsageRead>();
  private readonly updating = new Map<string, Promise<void>>();
  /** The periodic usage refresh under way, so a slow one is never started a second time. */
  private idleRefresh: Promise<void> | null = null;
  /** Timestamp of the last fresh sign-in verification per subscription, for the 10s stale-report grace window. */
  private readonly recentlyAuthedAt = new Map<string, number>();
  /** Last time background idle maintenance checked registries for connector updates. */
  private lastUpdateCheckAt: number | null = null;
  /**
   * Target versions per subscription this process already tried to auto-apply, so one that "succeeds" without reaching
   * its target is not retried every hour. Failures and Undo are held back by the persisted version note instead.
   */
  private readonly skippedAutoUpdates = new Map<string, Set<string>>();
  /** The catalog engines were last given, so workflows are pushed again only when it changed. */
  private publishedCatalog: string;

  constructor(
    private readonly store: GlobalStore,
    private readonly engines: ActiveEngines,
    tools: ProviderTools,
    private readonly now: () => number = Date.now,
    private readonly secrets?: SecretBox,
    private readonly authFlows: AuthFlowManager = new AuthFlowManager({ now }),
    /** Pauses new agent/chat work while none runs and returns its release; null while any runs (`LeaseArbiter.holdIdleWork`). */
    private readonly holdIdleWork: () => (() => void) | null = () => null,
  ) {
    // a probe or update the last run was in the middle of when it stopped will never finish: settle it before anyone reads it
    store.subscriptions.resetTransientStates();
    this.tools = limitTools(tools, MAX_TOOL_PROCESSES);
    this.providers = new ProviderRegistry(this.tools);
    this.registryClient = new RegistryClient(this.tools, now);
    this.updater = new ConnectorUpdater(store.subscriptions, this.providers, this.tools);
    this.publishedCatalog = JSON.stringify(this.catalog());
  }

  /** Tears down any running interactive auth flows during server shutdown. */
  close(): Promise<void> {
    return this.authFlows.close();
  }

  /** Refreshes every subscription (models, update check, usage) in the background: a failure is logged, never thrown. */
  warmUp(): void {
    void this.probe().catch((error: unknown) => console.error(`relay-server: startup refresh: ${messageOf(error)}`));
  }

  list(): Subscription[] {
    return this.store.subscriptions.list().map((subscription) => ({
      ...subscription,
      auth: { ...subscription.auth, authFlow: this.authFlows.get(subscription.id) },
    }));
  }

  /** Decrypted per-subscription environment secrets for engine IPC; unreadable rows are omitted and logged without throwing. */
  resolveAllSecrets(): SecretsSnapshot {
    return this.openSecrets();
  }

  /**
   * The stored subscriptions as engines launch them: an unpinned `npx -y` adapter already resolved to its installed
   * binary, which saves the engine the package-manager start-up on every spawn. Rows and views keep the stored launch,
   * and secrets ride `snapshot.secrets`, not the launch.
   */
  forEngines(): Subscription[] {
    return this.store.subscriptions.list().map((subscription) => ({ ...subscription, launch: this.providers.serving(subscription).resolveLaunch(subscription) }));
  }

  /** Every model each subscription offers, available while it is signed in and not failing. Read from `global.db`, so it survives a restart. */
  catalog(): Catalog {
    return this.store.subscriptions.list().flatMap((subscription) => {
      const available = subscription.auth.signedIn && subscription.status !== 'error' && subscription.status !== 'auth_required';
      return subscription.models.map((model) => ({ runner: subscription.id, model: model.id, available }));
    });
  }

  async registry(refresh = false): Promise<RpcOutput<'global.subscriptions.registry'>> {
    const { agents, fetchedAt } = await this.registryClient.agents(refresh);
    return { presets: this.providers.presets((key) => this.store.subscriptions.builtIn(key)), registry: agents, fetchedAt };
  }

  /** Adds a subscription under the id asked for, else its provider's key (suffixed while taken); a non-built-in provider needs a launch. */
  add(input: Change<'add'>): void {
    const builtIn = this.store.subscriptions.builtIn(input.providerKey);
    const launch = input.launch ?? builtIn?.launch;
    if (!launch) throw new Error(`${input.label} needs a launch command: ${input.providerKey} is not a built-in provider`);
    validateLaunch(launch);
    if (input.id !== undefined && this.store.subscriptions.get(input.id)) throw new Error(`A subscription ${input.id} already exists`);
    const id = input.id ?? this.freeId(input.providerKey);
    const signInCommand = builtIn?.signInCommand;
    this.store.subscriptions.save({ id, label: input.label, providerKey: input.providerKey, launch, version: versionFor(launch, builtIn), ...(signInCommand ? { signInCommand } : {}), ...bridgeOf(input) });
    this.publish();
  }

  edit(input: Change<'edit'>): void {
    const existing = this.require(input.id);
    if (input.launch) validateLaunch(input.launch);
    const providerKey = input.providerKey ?? existing.providerKey;
    const launch = input.launch ?? existing.launch;
    const newTool = !sameTool(existing, { ...existing, providerKey, launch });
    const version = newTool ? { version: versionFor(launch, this.store.subscriptions.builtIn(providerKey)) } : {};
    this.store.subscriptions.save({ id: existing.id, label: input.label ?? existing.label, providerKey, launch, ...version, ...bridgeOf(input) });
    if (newTool) {
      this.reading.delete(existing.id); // a read of the old tool says nothing of the new one
      this.skippedAutoUpdates.delete(existing.id);
    }
    this.publish();
    // what the old tool offered says nothing of the new one: it is asked at once, after any probe of the old one
    if (!newTool) return;
    void this.serialised(existing.id, () => this.probeNow(existing.id))
      .then(() => this.publish())
      .catch((error: unknown) => console.error(`relay-server: probe of edited ${existing.id}: ${messageOf(error)}`));
  }

  remove(id: string): void {
    const hadSecrets = this.secrets !== undefined && this.store.subscriptions.listSecretRows(id).length > 0;
    if (!this.store.subscriptions.remove(id)) throw new Error(`No subscription ${id}`);
    this.recentlyAuthedAt.delete(id);
    this.skippedAutoUpdates.delete(id);
    this.reading.delete(id); // a read finishing later must not write over an account added under this id
    void this.authFlows.cancel(id);
    if (hadSecrets) pushSecrets(this.resolveAllSecrets(), this.engines);
    this.publish();
  }

  /**
   * Refreshes `id` (or every subscription): asks its tool what it offers, checks its connector for a newer version and
   * reads its usage (one whose full windows reset well later is skipped unless forced). A recent probe that found models
   * is reused unless forced. A failed update check or usage read is logged: it never fails the refresh.
   */
  async probe(id?: string, force = false): Promise<RpcOutput<'global.subscriptions.probe'>> {
    const targets = id === undefined ? this.store.subscriptions.list() : [this.require(id)];
    const listed = this.registryClient.listedVersions(); // read while the tools are probed
    await Promise.all(targets.map((subscription) => this.probeOne(subscription, force).then(() => Promise.all([this.checkAfterProbe(subscription.id, listed), this.usageAfterProbe(subscription.id, force)]))));
    this.publish();
    const subscriptions = id === undefined ? this.store.subscriptions.list() : [this.require(id)];
    return { models: [...new Set(subscriptions.flatMap((subscription) => subscription.models.map((model) => model.id)))], subscriptions };
  }

  /** Reads the usage of `id` (or every subscription); one whose full windows reset well later is skipped unless forced. */
  async refreshUsage(id?: string, force = false): Promise<void> {
    const now = this.now();
    const targets = (id === undefined ? this.store.subscriptions.list() : [this.require(id)]).filter((subscription) => force || !exhausted(subscription, now));
    try {
      await settleAll(targets.map((subscription) => this.readUsage(subscription)), 'usage reads');
    } finally {
      this.publish();
    }
  }

  /**
   * Reads the usage of every subscription that is neither updating nor signing in, unless one full window keeps it
   * exhausted, then checks and silently applies eligible connector updates while no agent or chat work runs.
   * A run still under way is joined, so a slow tool never piles up reads. A failure is logged, never thrown.
   */
  refreshIdleUsage(): Promise<void> {
    this.idleRefresh ??= (async () => {
      const now = this.now();
      const targets = this.store.subscriptions.list().filter((subscription) => !exhausted(subscription, now) && !this.updating.has(subscription.id) && !isActiveAuthPhase(this.authFlows.get(subscription.id)));
      try {
        await settleAll(targets.map((subscription) => this.readUsage(subscription)), 'usage reads');
      } catch (error) {
        console.error(`relay-server: periodic usage read: ${messageOf(error)}`);
      }
      try {
        await this.autoUpdateIdle(this.now());
      } catch (error) {
        console.error(`relay-server: idle connector auto-update: ${messageOf(error)}`);
      } finally {
        this.idleRefresh = null;
        this.publish();
      }
    })();
    return this.idleRefresh;
  }

  /**
   * Hourly checks for connector updates while idle, then silently applies eligible `available` targets. Each update
   * holds new agent/chat work back until it ends, so an in-place CLI install never swaps a binary under a starting worker.
   */
  private async autoUpdateIdle(now: number): Promise<void> {
    const idle = this.holdIdleWork();
    if (idle === null) return;
    idle(); // the registry check replaces nothing: it needs an idle host, not a paused one
    if (this.lastUpdateCheckAt === null || now - this.lastUpdateCheckAt >= AUTO_UPDATE_CHECK_INTERVAL_MS) {
      this.lastUpdateCheckAt = now;
      try {
        await this.checkUpdates();
      } catch (error) {
        console.error(`relay-server: idle update check: ${messageOf(error)}`);
      }
    }
    for (const subscription of this.store.subscriptions.list()) {
      const target = this.autoUpdateCandidate(subscription);
      if (target === null) continue;
      const release = this.holdIdleWork();
      if (release === null) return;
      this.recordSkippedAutoUpdate(subscription.id, target);
      try {
        await this.update(subscription.id, target);
      } catch (error) {
        console.error(`relay-server: auto-update of ${subscription.id} to ${target}: ${messageOf(error)}`);
      } finally {
        release();
      }
    }
  }

  private autoUpdateCandidate({ id, version }: Subscription): string | null {
    const { available } = version;
    if (version.updateKind === 'own' || available === null || available === version.current || version.trying !== null) return null;
    if (heldBackByNote(version, available) || this.skippedAutoUpdates.get(id)?.has(available) === true) return null;
    const busy = this.updating.has(id) || this.probing.has(id) || this.reading.has(id) || isActiveAuthPhase(this.authFlows.get(id));
    return busy ? null : available;
  }

  private recordSkippedAutoUpdate(id: string, version: string): void {
    let seen = this.skippedAutoUpdates.get(id);
    if (!seen) {
      seen = new Set();
      this.skippedAutoUpdates.set(id, seen);
    }
    seen.delete(version);
    if (seen.size >= MAX_SKIPPED_AUTO_UPDATES) seen.delete(seen.values().next().value!);
    seen.add(version);
  }

  async checkUpdates(id?: string): Promise<void> {
    const targets = id === undefined ? this.store.subscriptions.list() : [this.require(id)];
    const listed = await this.registryClient.listedVersions();
    try {
      await settleAll(targets.map((subscription) => this.checkOne(subscription.id, listed)), 'update checks');
    } finally {
      this.publish();
    }
  }

  /**
   * Updates the connector of `id` once any probe of it has finished; a second update while one runs (or waits) is
   * refused. The update is claimed before anything is awaited, so two calls can never both pass the check.
   */
  async update(id: string, targetVersion?: string): Promise<void> {
    if (this.updating.has(id)) throw new Error(`${id} is already updating`);
    this.require(id);
    const priorProbe = this.probing.get(id); // taken now: a probe asked for later waits for this update instead
    const running = (async () => {
      await priorProbe;
      await this.updater.update(this.require(id), targetVersion, this.resolveSecrets(id));
    })().finally(() => this.updating.delete(id));
    this.updating.set(id, running);
    await running;
    this.publish();
  }

  /** Reads usage again at once, then tells every running engine to carry on with work held for `id` (or any subscription). */
  async carryOn(id?: string): Promise<void> {
    try {
      await this.refreshUsage(id, true);
    } finally {
      pushTo(this.engines, undefined, () => ({ type: 'quota.carryOn', ...(id === undefined ? {} : { subscriptionId: id }) }));
    }
  }

  /** Marks `id` as needing re-authentication when a live runner reports an auth failure (idempotent, 10s fresh-auth grace window). */
  reportAuthFailure(id: string, reason: string): void {
    const subscription = this.store.subscriptions.get(id);
    if (!subscription) return;
    if (this.isRecentlyVerifiedOrVerifying(id)) return;
    if (subscription.status === 'auth_required' && !subscription.auth.signedIn) return;
    const cleanReason = redactAuthOutput(reason.trim(), Infinity).slice(0, MAX_AUTH_FAILURE_REASON) || 'Authentication expired; sign in again.';
    this.store.subscriptions.markAuthRequired(id, cleanReason);
    this.reading.delete(id);
    this.publish();
  }

  /** Records a fresh sign-in of `id`: a usage read begun before it (signed out, or another account) must not write over it. */
  private signedIn(id: string): void {
    this.recentlyAuthedAt.set(id, this.now());
    this.reading.delete(id);
  }

  /** Whether `id` is currently verifying an auth flow or completed fresh sign-in within the grace window. */
  private isRecentlyVerifiedOrVerifying(id: string): boolean {
    if (this.authFlows.get(id)?.phase === 'verifying') return true;
    const verifiedAt = this.recentlyAuthedAt.get(id);
    return verifiedAt !== undefined && this.now() - verifiedAt < FRESH_AUTH_GRACE_MS;
  }

  /** Manages interactive sign-in flows, sealed credential secrets, and sign-out for one subscription. */
  async signIn(input: RpcInput<'global.subscriptions.signIn'>): Promise<RpcOutput<'global.subscriptions.signIn'>> {
    switch (input.op) {
      case 'start': {
        const result = await this.authFlows.start(this.authContext(this.require(input.id), input.methodId));
        if (result.status === 'signed_in') this.signedIn(input.id);
        return result;
      }
      case 'submit': {
        this.require(input.id);
        const result = await this.authFlows.submit(input.id, input.code);
        if (result.status === 'signed_in') this.signedIn(input.id);
        return result;
      }
      case 'cancel':
        this.require(input.id);
        return this.authFlows.cancel(input.id);
      case 'setSecret':
        return this.setSecret(input.id, input.envKey, input.value);
      case 'clearSecret':
        return this.clearSecret(input.id, input.envKey);
      case 'logout':
        return this.logout(input.id);
    }
  }

  private authContext(subscription: Subscription, methodId?: string): Omit<AuthDriverContext, 'spawnAuth'> {
    return {
      subscription,
      ...(methodId === undefined ? {} : { methodId }),
      env: { ...subscription.launch.env, ...this.resolveSecrets(subscription.id) },
      runProgram: this.tools.run,
      signInCommand: this.providers.serving(subscription).signInCommand(subscription),
      probeAcp: (authMethodId?: string) => this.probeForAuth(subscription.id, authMethodId),
    };
  }

  /** Probes or authenticates `id` over ACP (serialized with other probes/updates), records results, and publishes. */
  private async probeForAuth(id: string, methodId?: string): Promise<AcpProbe> {
    const probe = await this.serialised(id, async () => {
      const current = this.store.subscriptions.get(id);
      if (!current) throw new Error(`Subscription ${id} was removed.`);
      const launch = withSecretEnv(this.providers.serving(current).resolveLaunch(current), this.resolveSecrets(current.id));
      const result = await this.tools.probe(launch, methodId === undefined ? {} : { methodId });
      this.recordProbe(current, result);
      if (result.signedIn) this.signedIn(id);
      return result;
    });
    this.publish();
    return probe;
  }

  private async setSecret(id: string, envKey: string, value: string): Promise<RpcOutput<'global.subscriptions.signIn'>> {
    const subscription = this.require(id);
    if (!this.secrets) throw new CodedError('failed', 'Secret storage is not configured on this host');
    const problems = subscriptionSecretKeyProblems(envKey);
    if (problems.length > 0) throw new CodedError('invalid', problems[0]!);
    if (value.trim().length === 0 || value.length > MAX_SECRET_VALUE || value.includes('\0')) {
      throw new CodedError('invalid', `Secret value must be 1 to ${MAX_SECRET_VALUE} characters`);
    }
    const sealed = this.secrets.seal(`${subscription.id}:${envKey}`, value);
    this.store.subscriptions.setSecret(subscription.id, envKey, sealed);
    this.reading.delete(subscription.id); // a read made with the old credentials
    await this.authFlows.cancel(subscription.id);
    await this.authFlows.onSecretSet(this.authContext(subscription), envKey, value);
    this.reading.delete(subscription.id); // a read begun while the CLI credential hook ran
    pushSecrets(this.resolveAllSecrets(), this.engines);
    await this.serialised(subscription.id, () => this.probeNow(subscription.id));
    this.publish();
    const latest = this.store.subscriptions.get(subscription.id);
    if (latest?.auth.signedIn) {
      this.recentlyAuthedAt.set(subscription.id, this.now());
      return { status: 'signed_in', flow: null, command: null, message: `Saved ${envKey} and verified ${subscription.label}.` };
    }
    return { status: 'failed', flow: null, command: null, message: latest?.lastError ?? `Saved ${envKey}, but ${subscription.label} is still not signed in.` };
  }

  private async clearSecret(id: string, envKey: string): Promise<RpcOutput<'global.subscriptions.signIn'>> {
    const subscription = this.require(id);
    this.store.subscriptions.clearSecret(subscription.id, envKey);
    this.reading.delete(subscription.id); // a read made with the cleared credential
    await this.authFlows.onSecretCleared(this.authContext(subscription), envKey);
    this.reading.delete(subscription.id); // a read begun while the CLI credential hook ran
    pushSecrets(this.resolveAllSecrets(), this.engines);
    await this.serialised(subscription.id, () => this.probeNow(subscription.id));
    this.publish();
    const latest = this.store.subscriptions.get(subscription.id);
    return { status: latest?.auth.signedIn ? 'signed_in' : 'signed_out', flow: null, command: null, message: `Cleared ${envKey} from ${subscription.label}.` };
  }

  private async logout(id: string): Promise<RpcOutput<'global.subscriptions.signIn'>> {
    const subscription = this.require(id);
    await this.authFlows.cancel(subscription.id);
    try {
      await this.authFlows.logout(this.authContext(subscription));
    } catch (error) {
      console.warn(`relay-server: logout for ${subscription.id}: ${messageOf(error)}`);
    }
    this.recentlyAuthedAt.delete(subscription.id);
    this.store.subscriptions.clearAllSecrets(subscription.id);
    this.store.subscriptions.markAuthRequired(subscription.id, null, true);
    this.reading.delete(subscription.id); // a read begun while signed in must not sign it back in
    pushSecrets(this.resolveAllSecrets(), this.engines);
    this.publish();
    return { status: 'signed_out', flow: null, command: null, message: `Signed out of ${subscription.label}.` };
  }

  /** Checks the connector of `id` for updates once any update of it has finished. */
  private async checkOne(id: string, listed: ReadonlyMap<string, string>): Promise<void> {
    await this.updating.get(id)?.catch(() => undefined);
    const subscription = this.store.subscriptions.get(id);
    if (subscription) await this.updater.check(subscription, listed);
  }

  /** Checks the connector of `id` for updates against the version its probe just recorded; a failure is logged. */
  private async checkAfterProbe(id: string, listed: Promise<ReadonlyMap<string, string>>): Promise<void> {
    try {
      await this.checkOne(id, await listed);
    } catch (error) {
      console.error(`relay-server: update check of ${id}: ${messageOf(error)}`);
    }
  }

  /** Reads the usage of `id` after its probe, skipping one that is exhausted unless forced; a failure is logged. */
  private async usageAfterProbe(id: string, force: boolean): Promise<void> {
    const subscription = this.store.subscriptions.get(id);
    if (!subscription || (!force && exhausted(subscription, this.now()))) return;
    try {
      await this.readUsage(subscription);
    } catch (error) {
      console.error(`relay-server: usage read of ${id}: ${messageOf(error)}`);
    }
  }

  private probeOne(subscription: Subscription, force: boolean): Promise<void> {
    // a probe or sign-in under way asks the tool now (after an edit, the new tool): it is joined, not repeated
    const pending = this.probing.get(subscription.id);
    if (pending) return pending;
    const fresh = subscription.lastProbedAt !== null && this.now() - subscription.lastProbedAt < PROBE_FRESH_MS && subscription.models.length > 0;
    return fresh && !force ? Promise.resolve() : this.serialised(subscription.id, () => this.probeNow(subscription.id));
  }

  /**
   * Runs `work` (a probe or sign-in of `id`) after the one before it and any update of `id`; probes asked for meanwhile
   * join it. Probes, sign-ins and updates of one subscription so never write over each other.
   */
  private serialised<T>(id: string, work: () => Promise<T>): Promise<T> {
    // both taken now: an update claimed later waits for this run, so this run must not wait for it
    const prior = this.probing.get(id);
    const update = this.updating.get(id);
    const run = (async () => {
      await prior;
      await update?.catch(() => undefined);
      return work();
    })();
    const settled: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.probing.get(id) === settled) this.probing.delete(id);
    });
    this.probing.set(id, settled);
    return run;
  }

  /** Probes the tool; a failure is recorded on the subscription, its options and windows kept. An answer for a launch edited meanwhile is dropped. */
  private async probeNow(id: string): Promise<void> {
    const secretEnv = this.resolveSecrets(id);
    const subscription = this.store.subscriptions.get(id);
    if (!subscription) return; // removed meanwhile
    const plugin = this.providers.serving(subscription);
    this.store.subscriptions.setStatus(id, 'probing', subscription.lastError);
    let outcome: { probe: AcpProbe } | { error: unknown };
    try {
      outcome = { probe: await this.tools.probe(withSecretEnv(plugin.resolveLaunch(subscription), secretEnv)) };
    } catch (error) {
      outcome = { error };
    }
    const latest = this.store.subscriptions.get(id);
    if (!latest || !sameTool(subscription, latest)) return; // the edit's own probe, queued behind this one, records the new tool
    if ('probe' in outcome) this.recordProbe(latest, outcome.probe, subscription);
    else this.store.subscriptions.setStatus(id, 'error', messageOf(outcome.error));
  }

  /**
   * Records what a probe found, then gives the built-in workflows' empty model steps its first model. `before` is the
   * subscription as the probe began (`probeNow` marks it probing meanwhile).
   */
  private recordProbe(subscription: Subscription, probe: AcpProbe, before: Subscription = subscription): void {
    if (probe.signedIn && (!subscription.auth.signedIn || subscription.status === 'auth_required')) {
      this.recentlyAuthedAt.set(subscription.id, this.now());
    }
    // signed in or out outside Relay: a usage read begun before must not write the old state back. A first probe of a
    // new subscription changes no known state, so its read stands.
    if (probe.signedIn ? before.status === 'auth_required' : before.auth.signedIn) this.reading.delete(subscription.id);
    this.store.subscriptions.recordProbe(subscription.id, probeRecord(subscription, this.providers.serving(subscription), probe));
    const first = this.store.subscriptions.get(subscription.id)?.models[0];
    if (first) seedEmptySlots(this.store, { runner: subscription.id, model: first.id });
  }

  private readUsage(subscription: Subscription): Promise<void> {
    const current = this.reading.get(subscription.id);
    if (current) return current.promise;
    const read: UsageRead = { promise: Promise.resolve() };
    read.promise = this.readUsageNow(subscription, read).finally(() => {
      if (this.reading.get(subscription.id) === read) this.reading.delete(subscription.id);
    });
    this.reading.set(subscription.id, read);
    return read.promise;
  }

  /** Reads the usage and records it, unless the read was invalidated meanwhile (the account logged out, replaced or its tool edited). */
  private async readUsageNow(subscription: Subscription, read: UsageRead): Promise<void> {
    const secretEnv = this.resolveSecrets(subscription.id);
    const launch = withSecretEnv(subscription.launch, secretEnv);
    const merged = launch === subscription.launch ? subscription : { ...subscription, launch };
    const usage = await this.providers.serving(subscription).readUsage(merged, merged.launch.env);
    // the store write below is synchronous: nothing can invalidate this read between the check and the write
    const latest = this.store.subscriptions.get(subscription.id);
    if (this.reading.get(subscription.id) !== read || !latest || !sameTool(subscription, latest)) return;
    if (!usage.supported) {
      if (usage.account !== undefined) this.store.subscriptions.setAccount(subscription.id, usage.account);
      return;
    }
    this.store.subscriptions.replaceQuotaWindows(
      subscription.id,
      quotaWindowsFor(subscription.providerKey, usage.windows),
      this.now(),
      usage.signedIn,
      usage.account,
    );
  }

  /** Decrypted environment secrets for one subscription; unreadable rows are omitted and logged without throwing. */
  private resolveSecrets(subscriptionId: string): Readonly<Record<string, string>> {
    return this.openSecrets(subscriptionId)[subscriptionId] ?? {};
  }

  /** Opens sealed secret rows from `global.db`, omitting unreadable blobs and recording an actionable error without throwing. */
  private openSecrets(subscriptionId?: string): Record<string, Record<string, string>> {
    if (!this.secrets) return {};
    const opened: Record<string, Record<string, string>> = {};
    const unreadable = new Set<string>();
    for (const row of this.store.subscriptions.listSecretRows(subscriptionId)) {
      const value = this.secrets.open(`${row.subscriptionId}:${row.envKey}`, row.secretBlob, row.keyVersion);
      if (value === null) {
        console.warn(`relay-server: could not decrypt secret ${row.envKey} for subscription ${row.subscriptionId}`);
        unreadable.add(row.subscriptionId);
        continue;
      }
      (opened[row.subscriptionId] ??= {})[row.envKey] = value;
    }
    for (const id of unreadable) {
      const current = this.store.subscriptions.get(id);
      if (current && current.lastError !== UNREADABLE_SECRET_ERROR) {
        this.store.subscriptions.setStatus(id, current.status, UNREADABLE_SECRET_ERROR, current.version.trying);
      }
    }
    return opened;
  }

  /** Pushes running engines the subscriptions, and their workflows when the model catalog changed. */
  private publish(): void {
    pushQuota(() => this.forEngines(), this.engines);
    const catalog = this.catalog();
    const key = JSON.stringify(catalog);
    if (key === this.publishedCatalog) return;
    this.publishedCatalog = key;
    pushWorkflows(this.store, this.engines, catalog);
  }

  private require(id: string): Subscription {
    const subscription = this.store.subscriptions.get(id);
    if (!subscription) throw new Error(`No subscription ${id}`);
    return subscription;
  }

  /** `base`, else `base-2`, `base-3`…: the first id no subscription has. */
  private freeId(base: string): string {
    for (let n = 1; ; n += 1) {
      const id = n === 1 ? base : `${base.slice(0, 60)}-${n}`;
      if (!this.store.subscriptions.get(id)) return id;
    }
  }
}

/**
 * Gives every model step of a built-in host workflow that lists no model yet `slot`, so a fresh host can work as
 * soon as one provider is signed in. A step the owner has filled is never touched, so this is safe on every probe.
 */
function seedEmptySlots(store: GlobalStore, slot: StepSlotConfig): void {
  for (const { workflow } of store.workflows.list()) {
    // model steps are the ones without an adapter
    const empty = (step: (typeof workflow.steps)[number]): boolean => step.adapter === null && step.models.length === 0;
    if (!workflow.builtIn || !workflow.steps.some(empty)) continue;
    store.workflows.save({ ...workflow, steps: workflow.steps.map((step) => (empty(step) ? { ...step, models: [slot] } : step)) });
  }
}
