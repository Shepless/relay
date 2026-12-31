// What a subscription's launch runs, read the same way by the host and the engine: the `npx`/`uvx` package it starts, the
// program it names, and the provider it is really served as (a generic `acp` launch of Copilot's CLI speaks Copilot's dialect).
import type { BuiltInRunner } from './pipeline';
import type { LaunchConfig, Subscription } from './subscriptions';

const NPM_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const PYPI_NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** The npm package GitHub's Copilot CLI ships as. */
export const COPILOT_PACKAGE = '@github/copilot';

/** Unpinned npm packages keyed by the ACP program they install. */
export const BUILT_IN_ADAPTER_PACKAGES = {
  'claude-agent-acp': '@agentclientprotocol/claude-agent-acp',
  'codex-acp': '@agentclientprotocol/codex-acp',
} as const;

const adapterLaunch = (command: keyof typeof BUILT_IN_ADAPTER_PACKAGES) =>
  ({ installed: [command], npx: BUILT_IN_ADAPTER_PACKAGES[command] } as const);

/** Installed command and arguments, with an npm fallback when available. */
export const BUILT_IN_RUNNER_LAUNCHES = {
  claude: adapterLaunch('claude-agent-acp'),
  codex: adapterLaunch('codex-acp'),
  agy: { installed: ['agy', 'acp'], npx: null },
} as const satisfies Record<BuiltInRunner, { installed: readonly [string, ...string[]]; npx: string | null }>;

export interface PackageSpec {
  readonly kind: 'npm' | 'uvx';
  readonly packageName: string;
  /** The pinned version; null when the launch runs whatever is newest. */
  readonly version: string | null;
  /** Where the package argument sits in `launch.args`. */
  readonly index: number;
}

export const isValidPackageName = (kind: PackageSpec['kind'], name: string): boolean =>
  name.length <= 214 && (kind === 'npm' ? NPM_NAME : PYPI_NAME).test(name);

/** The program a command runs, without its folder. */
export const programOf = (command: string): string => command.split(/[\\/]/).at(-1) ?? command;

/** The index of the package argument: `uvx --from <spec>`'s spec, else the first argument that is not a flag. */
function packageIndex(kind: PackageSpec['kind'], args: readonly string[]): number {
  const from = args.indexOf('--from');
  if (kind === 'uvx' && from !== -1) return from + 1 < args.length ? from + 1 : -1;
  return args.findIndex((arg) => !arg.startsWith('-'));
}

/** Splits `name@version` (npm, scope kept) or `name==version` / `name@version` (uvx). */
function splitSpec(kind: PackageSpec['kind'], spec: string): { packageName: string; version: string | null } {
  const pinned = kind === 'uvx' ? spec.indexOf('==') : -1;
  if (pinned > 0) return { packageName: spec.slice(0, pinned), version: spec.slice(pinned + 2) };
  const at = spec.lastIndexOf('@');
  return at > 0 ? { packageName: spec.slice(0, at), version: spec.slice(at + 1) } : { packageName: spec, version: null };
}

/** The package an `npx` or `uvx` launch runs; null for any other program or a launch naming no valid package. */
export function parsePackageSpec(launch: LaunchConfig): PackageSpec | null {
  const program = programOf(launch.command);
  const kind = program === 'npx' ? 'npm' : program === 'uvx' ? 'uvx' : null;
  if (kind === null) return null;
  const index = packageIndex(kind, launch.args);
  if (index === -1) return null;
  const { packageName, version } = splitSpec(kind, launch.args[index]!);
  if (!isValidPackageName(kind, packageName)) return null;
  return { kind, packageName, version: version === 'latest' ? null : version, index };
}

/** Whether `launch` starts Copilot's CLI, directly or as its npm package. */
const runsCopilot = (launch: LaunchConfig): boolean =>
  programOf(launch.command) === 'copilot' || parsePackageSpec(launch)?.packageName === COPILOT_PACKAGE;

/** The provider a subscription is served as: a generic `acp` one that launches Copilot is `copilot`, any other is its own key. */
export const effectiveProviderKey = (subscription: Pick<Subscription, 'providerKey' | 'launch'>): string =>
  subscription.providerKey === 'acp' && runsCopilot(subscription.launch) ? 'copilot' : subscription.providerKey;
