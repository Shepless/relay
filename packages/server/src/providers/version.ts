// Connector versions: which package an `npx`/`uvx` launch runs, pinning it to another version, comparing versions,
// and asking npm, PyPI or a CLI for the newest.
import { isValidPackageName, parsePackageSpec, type LaunchConfig, type PackageSpec } from '@relay-v3/contract';
import type { ProviderTools } from './types';

const VERSION = /^(latest|[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const LOOKUP_TIMEOUT_MS = 5_000;
const CLI_VERSION_TIMEOUT_MS = 10_000;

export const isValidVersion = (version: string): boolean => VERSION.test(version);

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
