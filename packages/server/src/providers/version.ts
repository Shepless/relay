// Connector versions: which package an `npx`/`uvx` launch runs, pinning it to another version, comparing versions,
// and asking npm, PyPI or a CLI for the newest.
import type { LaunchConfig } from '@relay-v3/contract';
import type { ProviderTools } from './types';

const VERSION = /^(latest|[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const NPM_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const PYPI_NAME = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const LOOKUP_TIMEOUT_MS = 5_000;
const CLI_VERSION_TIMEOUT_MS = 10_000;

export interface PackageSpec {
  readonly kind: 'npm' | 'uvx';
  readonly packageName: string;
  /** The pinned version; null when the launch runs whatever is newest. */
  readonly version: string | null;
  /** Where the package argument sits in `launch.args`. */
  readonly index: number;
}

export const isValidVersion = (version: string): boolean => VERSION.test(version);

const isValidPackageName = (kind: PackageSpec['kind'], name: string): boolean =>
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

/** `launch` pinned to `version` of its package (`latest` asks for the newest); throws for a launch with no package. */
export function withPackageVersion(launch: LaunchConfig, version: string): LaunchConfig {
  const spec = parsePackageSpec(launch);
  if (!spec) throw new Error(`${launch.command} runs no npm or uvx package to pin`);
  const pinned = spec.kind === 'uvx' && version !== 'latest' ? `${spec.packageName}==${version}` : `${spec.packageName}@${version}`;
  return { ...launch, args: launch.args.map((arg, index) => (index === spec.index ? pinned : arg)) };
}

/** A version's dotted numbers and its pre-release tag (empty for a release). */
function partsOf(version: string): { numbers: number[]; pre: string } {
  const [core = '', pre = ''] = version.replace(/^v/, '').split('+')[0]!.split(/-(.*)/s);
  return { numbers: core.split('.').map((part) => Number(part) || 0), pre };
}

/** Whether `candidate` is a later version than `current` (a release is later than its own pre-release). */
export function isLaterVersion(candidate: string, current: string | null): boolean {
  if (current === null) return true;
  const a = partsOf(candidate);
  const b = partsOf(current);
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    const diff = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  if (a.pre === b.pre) return false;
  return a.pre === '' || (b.pre !== '' && a.pre > b.pre);
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/** The newest published version of `packageName` on npm or PyPI; null when it cannot be read or is not a version. */
export async function latestPublished(tools: Pick<ProviderTools, 'fetchJson'>, kind: PackageSpec['kind'], packageName: string): Promise<string | null> {
  if (!isValidPackageName(kind, packageName)) return null;
  const url = kind === 'npm' ? `https://registry.npmjs.org/${packageName.replace('/', '%2F')}/latest` : `https://pypi.org/pypi/${packageName}/json`;
  try {
    const answer = await tools.fetchJson(url, LOOKUP_TIMEOUT_MS);
    const version = kind === 'npm' ? field(answer, 'version') : field(field(answer, 'info'), 'version');
    return typeof version === 'string' && isValidVersion(version) ? version : null;
  } catch {
    return null; // offline or not published: no newer version is known
  }
}

/** The version `command --version` prints; null when it cannot be run or prints none. */
export async function readCliVersion(tools: Pick<ProviderTools, 'run'>, command: string): Promise<string | null> {
  try {
    const { code, stdout } = await tools.run(command, ['--version'], CLI_VERSION_TIMEOUT_MS);
    return code === 0 ? (/\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/.exec(stdout)?.[0] ?? null) : null;
  } catch {
    return null;
  }
}
