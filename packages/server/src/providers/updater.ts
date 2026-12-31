// Connector versions and safe updates. An `npx`/`uvx` connector is updated by probe-before-switch: the candidate
// version is started over ACP in a temporary folder first, and the launch is switched only when it answered, with the
// version it came from kept for undo.
// Relay installs built-in adapters and managed Copilot into its tools folder and verifies the program on PATH.
// Other CLIs use their plugin's static self-update.
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parsePackageSpec, parseSemver, type LaunchConfig, type PackageSpec, type Subscription } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { messageOf } from './json';
import { findBinaryOnPath, validateLaunch, withSecretEnv } from './launch';
import type { ProviderRegistry } from './registry';
import type { AcpProbe, ProviderPlugin, ProviderTools, StaticCommand } from './types';
import { installedAdapterOf } from './acp';
import { isLaterVersion, isValidVersion, readCliVersion, withPackageVersion } from './version';

const CANDIDATE_PROBE_TIMEOUT_MS = 30_000;
const CLI_UPDATE_TIMEOUT_MS = 120_000;

type Subscriptions = GlobalStore['subscriptions'];
type ProbeRecord = Parameters<Subscriptions['recordProbe']>[1];

/** What a probe found, as the subscription records it: signed in or waiting for sign-in, with its plugin's sign-in command. */
export function probeRecord(subscription: Subscription, plugin: ProviderPlugin, probe: AcpProbe): ProbeRecord {
  const existing = subscription.auth.account;
  const planTier = probe.planTier ?? null;
  const account = probe.signedIn && planTier !== null
    ? { label: existing?.label ?? null, email: existing?.email ?? null, plan: planTier }
    : existing;
  return {
    status: probe.signedIn ? 'ready' : 'auth_required',
    lastError: null,
    auth: { signedIn: probe.signedIn, account, signInCommand: plugin.signInCommand(subscription), authMethods: probe.authMethods },
    capabilities: probe.capabilities,
    options: probe.options,
    versionCurrent: probe.agentVersion,
  };
}

export class ConnectorUpdater {
  constructor(
    private readonly store: Subscriptions,
    private readonly providers: ProviderRegistry,
    private readonly tools: ProviderTools,
  ) {}

  /**
   * Records the connector's current and newest versions (`available` only when later than the current one), given the
   * versions the ACP Registry lists. Nothing is written when the connector changed while it was asked (an update began or
   * finished, or it was edited or removed): what was read then no longer describes it.
   */
  async check(subscription: Subscription, listed: ReadonlyMap<string, string>): Promise<void> {
    const checked = await this.providers.serving(subscription).checkUpdate(subscription, listed);
    const latest = this.store.get(subscription.id);
    if (!latest || changedSince(subscription, latest)) return;
    const available = checked.available !== null && isLaterVersion(checked.available, checked.current) ? checked.available : null;
    const { current, packageName, updateKind } = checked;
    const note = latest.version.note?.bad === true && checked.available !== null && available === null && current !== null
      ? null
      : latest.version.note;
    this.store.recordVersion(subscription.id, { ...latest.version, current, available, packageName, updateKind, note });
  }

  /**
   * Updates the connector to `targetVersion` (else the newest known): a package by probe-before-switch, a CLI by its
   * static self-update. Throws, changing nothing, for an invalid version or a connector Relay does not update.
   */
  async update(subscription: Subscription, targetVersion?: string, secretEnv: Readonly<Record<string, string>> = {}): Promise<void> {
    const target = targetVersion ?? subscription.version.available ?? 'latest';
    if (!isValidVersion(target)) throw new Error(`${JSON.stringify(target)} is not a version`);
    const spec = parsePackageSpec(subscription.launch);
    if (spec) return this.switchPackage(subscription, spec, target, secretEnv);
    const plugin = this.providers.serving(subscription);
    const command = plugin.cliUpdateCommand?.(subscription, target) ?? this.adapterInstallCommand(subscription, target);
    if (command) return this.selfUpdate(subscription, plugin, command, target, secretEnv);
    throw new Error(`${subscription.label} runs its own program (${subscription.launch.command}): update it yourself, then probe it`);
  }

  private adapterInstallCommand(subscription: Subscription, target: string): StaticCommand | null {
    const adapter = installedAdapterOf(subscription.launch);
    return adapter === null ? null : { command: 'npm', args: npmToolInstallArgs(this.tools.toolsDir, [`${adapter}@${target}`]) };
  }

  /** Throws unless `launch` runs the adapter just installed: PATH may find another copy first, which would stay in use. */
  private assertInstalledRuns(launch: LaunchConfig, probe: AcpProbe, target: string): void {
    const found = findBinaryOnPath(launch.command, launch.env['PATH'] ?? this.tools.pathEnv);
    const bin = join(this.tools.toolsDir, 'bin');
    if (found === null || !sameFolder(dirname(found), bin)) {
      throw new Error(`${launch.command} runs from ${found ?? 'nowhere on PATH'}, not from ${bin} where the update was installed`);
    }
    if (target !== 'latest' && probe.agentVersion !== null && probe.agentVersion !== target) {
      throw new Error(`${found} answered as version ${probe.agentVersion}, not ${target}`);
    }
  }

  private async switchPackage(subscription: Subscription, spec: PackageSpec, target: string, secretEnv: Readonly<Record<string, string>>): Promise<void> {
    const before = [spec.version, subscription.version.current].find((version) => typeof version === 'string' && isValidVersion(version)) ?? 'latest';
    const candidate = withPackageVersion(subscription.launch, target);
    validateLaunch(candidate);
    this.begin(subscription, target);
    let probe: AcpProbe;
    try {
      probe = await this.tools.probe(withSecretEnv(candidate, secretEnv), { timeoutMs: CANDIDATE_PROBE_TIMEOUT_MS });
    } catch (error) {
      return this.fail(subscription, `${spec.packageName}@${target} did not start: ${messageOf(error)}. Nothing was changed.`);
    }
    const current = probe.agentVersion ?? target;
    const note = { text: `Now on ${spec.packageName} ${current}.`, bad: false, undo: before === target ? null : before };
    // the launch switches in the same write as the version: an engine never sees one without the other
    this.store.recordVersion(subscription.id, { current, available: null, packageName: spec.packageName, updateKind: spec.kind, trying: null, note }, candidate);
    const switched = { ...subscription, launch: candidate };
    this.store.recordProbe(subscription.id, probeRecord(switched, this.providers.serving(subscription), probe));
  }

  private async selfUpdate(
    subscription: Subscription, plugin: ProviderPlugin, command: StaticCommand, target: string, secretEnv: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.begin(subscription, target);
    let probe: AcpProbe;
    const launch = plugin.resolveLaunch(subscription);
    const managed = command.command === 'npm';
    try {
      if (managed) await mkdir(this.tools.toolsDir, { recursive: true, mode: 0o700 });
      // the install never sees the connector's decrypted secrets: only the probe of the updated CLI does
      const { code } = Object.keys(launch.env).length === 0
        ? await this.tools.run(command.command, command.args, CLI_UPDATE_TIMEOUT_MS)
        : await this.tools.run(command.command, command.args, CLI_UPDATE_TIMEOUT_MS, launch.env);
      if (code !== 0) throw new Error(`${command.command} ${command.args.join(' ')} exited ${code}`);
      probe = await this.tools.probe(withSecretEnv(launch, secretEnv), { timeoutMs: CANDIDATE_PROBE_TIMEOUT_MS });
      if (managed) this.assertInstalledRuns(launch, probe, target);
    } catch (error) {
      return this.fail(subscription, `The ${subscription.label} update did not finish: ${messageOf(error)}. Its launch was not changed.`);
    }
    // `npm --version` is npm's own, never the connector's
    const before = subscription.version.current;
    const current = probe.agentVersion ?? (managed ? null : await readCliVersion(this.tools, command.command)) ?? before;
    const undo = managed ? managedUndoVersion(before, current) : null;
    const note = { text: `${subscription.label} updated${current === null ? '' : ` to ${current}`}.`, bad: false, undo };
    this.store.recordVersion(subscription.id, { ...subscription.version, current, available: null, updateKind: 'cli', trying: null, note });
    this.store.recordProbe(subscription.id, probeRecord(subscription, plugin, probe));
  }

  private begin(subscription: Subscription, target: string): void {
    this.store.recordVersion(subscription.id, { ...subscription.version, trying: target, note: null });
    this.store.setStatus(subscription.id, 'updating', subscription.lastError, target);
  }

  /** Puts the subscription back as it was before the update, with a note saying why it did not happen. */
  private fail(subscription: Subscription, text: string): void {
    this.store.recordVersion(subscription.id, { ...subscription.version, trying: null, note: { text, bad: true, undo: null } });
    this.store.setStatus(subscription.id, subscription.status, subscription.lastError);
  }
}

/** Keep prerelease and build suffixes for reinstall, but require a complete major.minor.patch. */
function managedUndoVersion(before: string | null, current: string | null): string | null {
  if (before === null || before === current || !isValidVersion(before)) return null;
  return parseSemver(before.replace(/[-+].*$/, '')) ? before : null;
}

/** Whether two paths name one folder, however each is spelled (a linked home folder). */
function sameFolder(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Whether the connector's launch or version facts moved on from `before` (an update began or ended, or it was edited). */
function changedSince(before: Subscription, latest: Subscription): boolean {
  const facts = ({ launch, providerKey, version }: Subscription) => JSON.stringify([launch, providerKey, version.current, version.trying, version.note]);
  return latest.version.trying !== null || facts(before) !== facts(latest);
}
