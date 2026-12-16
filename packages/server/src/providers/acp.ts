// The generic `acp` plugin: serves any ACP-compliant tool with no assumption about it. It reads no usage, signs in with
// the tool's own program, and updates only an `npx`/`uvx` package (by probe-before-switch); its own binary is the owner's.
import { COPILOT_PACKAGE, parsePackageSpec, programOf, type Subscription } from '@relay-v3/contract';
import type { ProviderPlugin, ProviderTools, UpdateCheckResult } from './types';
import { resolveBinaryOnPath } from './launch';
import { latestPublished, readCliVersion } from './version';

/** The npm package each ACP program Relay installs and updates by name ships as (an adapter, or Copilot's CLI, which speaks ACP itself). */
export const ADAPTER_PACKAGES: Readonly<Record<string, string>> = {
  'claude-agent-acp': '@agentclientprotocol/claude-agent-acp',
  'codex-acp': '@zed-industries/codex-acp',
  copilot: COPILOT_PACKAGE,
};

/**
 * The npm package of the built-in adapter a launch runs by its bare program name, else null. A path-pinned program
 * (`/usr/local/bin/codex-acp`) is the owner's: an update into `~/.npm-global` only wins through PATH, which it bypasses.
 */
export function installedAdapterOf(launch: Subscription['launch']): string | null {
  const program = programOf(launch.command);
  return launch.command === program && Object.hasOwn(ADAPTER_PACKAGES, program) ? ADAPTER_PACKAGES[program]! : null;
}

/**
 * The versions of a launch's `npx`/`uvx` package: the pinned (else last probed) one, and the newest the ACP Registry
 * lists, else npm's or PyPI's. A launch running no package shows its probed version: a built-in adapter's installed program (`cli`)
 * also the newest of its npm package, any other program is the owner's to update (`own`).
 */
export async function packageUpdateCheck(tools: ProviderTools, subscription: Subscription, listed: ReadonlyMap<string, string>): Promise<UpdateCheckResult> {
  const spec = parsePackageSpec(subscription.launch);
  const probed = subscription.version.current;
  if (!spec) {
    const adapter = installedAdapterOf(subscription.launch);
    const available = adapter === null ? null : (listed.get(adapter) ?? (await latestPublished(tools, 'npm', adapter)));
    return { current: probed, available, packageName: adapter, updateKind: adapter === null ? 'own' : 'cli' };
  }
  const available = listed.get(spec.packageName) ?? (await latestPublished(tools, spec.kind, spec.packageName));
  return { current: spec.version ?? probed, available, packageName: spec.packageName, updateKind: spec.kind };
}

export function acpPlugin(tools: ProviderTools): ProviderPlugin {
  return {
    key: 'acp',
    resolveLaunch: (subscription) => subscription.launch,
    // an `npx`/`uvx` launch is a package runner, not the tool's own sign-in
    signInCommand: ({ launch }) => (parsePackageSpec(launch) ? null : launch.command),
    readUsage: async () => ({ supported: false, windows: [] }),
    checkUpdate: (subscription, listed) => packageUpdateCheck(tools, subscription, listed),
  };
}

/** Whether `launch` runs the program `name` directly (not through a package runner). */
export const runsProgram = (subscription: Subscription, name: string): boolean => programOf(subscription.launch.command) === name;

/**
 * A built-in adapter's installed program in place of `npx -y <package>` when the launch pins no version and the program
 * is on PATH: it starts at once, with no download. A pinned launch is kept, so an update's chosen version is the one run.
 */
export function preferInstalled(tools: ProviderTools, subscription: Subscription, packageName: string, program: string): Subscription['launch'] {
  const { launch } = subscription;
  const spec = parsePackageSpec(launch);
  if (!spec || spec.packageName !== packageName || spec.version !== null || !resolveBinaryOnPath(program, tools.pathEnv)) return launch;
  return { command: program, args: launch.args.slice(spec.index + 1), env: launch.env };
}

/** A CLI launched directly: its `--version`, and the newest of the npm package it ships as. */
export async function cliUpdateCheck(tools: ProviderTools, command: string, npmPackage: string | null): Promise<UpdateCheckResult> {
  const [current, available] = await Promise.all([readCliVersion(tools, command), npmPackage === null ? null : latestPublished(tools, 'npm', npmPackage)]);
  return { current, available, packageName: programOf(command), updateKind: 'cli' };
}
