// A release's semver version (`v3.0.1`, `v3.1.0`): pure version math in `computeNextVersion`, fed by bounded
// reads in `suggestedVersions` (the version-shaped git tags, every shipped release, `package.json`, and the
// release's slices), and `ensureVersionFree`, which moves past a version something else already took.
import { compareSemver, formatSemver, parseSemver, type Semver } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitTest, runGit } from '../git/git';
import { versionTags } from './detect';
import { readySlice, releaseMembers, TAKEN_VERSION } from './store';

/** What the next version is computed from. */
export interface VersionInputs {
  /** The repository's tag names (any order; those that are not semver are ignored). */
  readonly tags: readonly string[];
  /** Versions of releases already shipped. */
  readonly released: readonly (string | null)[];
  /** `package.json`'s `version`, when it has one. */
  readonly packageVersion?: string | null;
  /** Whether the release ships a feature: the minor number moves, else the patch does. */
  readonly feature: boolean;
}

/** The highest semver among the tags and shipped releases, or null with none. */
function highestVersion({ tags, released }: Pick<VersionInputs, 'tags' | 'released'>): Semver | null {
  let highest: Semver | null = null;
  for (const version of [...tags, ...released]) {
    const parsed = version === null ? null : parseSemver(version);
    if (parsed && (highest === null || compareSemver(parsed, highest) > 0)) highest = parsed;
  }
  return highest;
}

/**
 * The next version: `package.json`'s when it is strictly higher than every tag and shipped release (a stale, lower one
 * is ignored); else the highest of those raised by one (minor for a feature, patch otherwise); with none at all, v0.1.0.
 */
export function computeNextVersion(inputs: VersionInputs): string {
  const highest = highestVersion(inputs);
  const declared = inputs.packageVersion ? parseSemver(inputs.packageVersion) : null;
  if (declared && compareSemver(declared, highest ?? [0, 0, 0]) > 0) return formatSemver(declared);
  if (highest === null) return 'v0.1.0';
  const [major, minor, patch] = highest;
  return formatSemver(inputs.feature ? [major, minor + 1, 0] : [major, minor, patch + 1]);
}

/** Every shipped release's version, through `releases_recent`. */
const RELEASED = 'SELECT version FROM releases WHERE released_at IS NOT NULL';

/** `package.json`'s version, or null when it has none that can be read. */
function packageVersion(repoDir: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

/**
 * Whether release `?1` (or, with null, the slices ready and on no release yet) ships a feature: one of its slices
 * (`releaseMembers`) is a `feature` slice outside the side-requests milestone. Decided by the slice's kind, not its workflow
 * slug, so a custom or overridden feature workflow still counts.
 */
const SHIPS_FEATURE = `SELECT EXISTS (SELECT 1 FROM slices AS s LEFT JOIN milestones AS m ON m.id = s.milestone_id
  WHERE s.state = 'completed' AND s.slice_kind = 'feature' AND coalesce(m.code, '') <> 'side-requests' AND coalesce(m.id, '') <> 'side-requests'
    AND ((?1 IS NULL AND s.release_id IS NULL AND ${readySlice('s')}) OR s.id IN (${releaseMembers('?1')}))) AS feature`;

/** What the repository and the shipped releases say of versions so far: read once and shared by the functions below. */
export async function versionInputs(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, signal?: AbortSignal): Promise<Omit<VersionInputs, 'feature'>> {
  const released = (conn.prepare(RELEASED).all() as { version: string | null }[]).map((row) => row.version);
  return { tags: await versionTags(repoDir, signal), released, packageVersion: packageVersion(repoDir) };
}

/** The latest tagged or shipped version, `v0.0.0` with none: what the owner's patch, minor or major choice raises. */
export const latestVersion = (inputs: Pick<VersionInputs, 'tags' | 'released'>): string => formatSemver(highestVersion(inputs) ?? [0, 0, 0]);

/** The versions a release can ship as: a patch or a minor bump, and which one its slices call for. */
interface VersionChoices {
  readonly patch: string;
  readonly minor: string;
  readonly suggested: 'patch' | 'minor';
}

/** The version choices for release `releaseId`, or for the slices ready now when null: minor when they ship a feature. */
export async function suggestedVersions(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, releaseId: string | null, signal?: AbortSignal,
  known?: Omit<VersionInputs, 'feature'>): Promise<VersionChoices> {
  const inputs = known ?? await versionInputs(conn, repoDir, signal);
  const feature = (conn.prepare(SHIPS_FEATURE).get(releaseId) as { feature: number }).feature === 1;
  return { patch: computeNextVersion({ ...inputs, feature: false }), minor: computeNextVersion({ ...inputs, feature: true }), suggested: feature ? 'minor' : 'patch' };
}

/** The trailer an annotated release tag carries (as `gitTagPublisher` writes it), so a resumed release knows the tag is its own. */
const ownsTag = (message: string, idempotencyKey: string): boolean =>
  message.split(/\r?\n/).some((line) => line.trim() === `Relay-Release: ${idempotencyKey}`);

/** How far past a taken version `ensureVersionFree` looks before giving up. */
const MAX_BUMPS = 100;

/** Who `version` would be for this release. */
interface VersionClaim {
  readonly releaseId: string;
  readonly idempotencyKey: string;
}

/**
 * Whether something else has version `name` (`vX.Y.Z`): a shipped or other open release, or a tag of that name, unless it carries this
 * release's own `Relay-Release` trailer (a crash-resumed publish keeps its tag). A bare `X.Y.Z` tag (a repository that
 * tags without the `v`) takes the version too, as `computeNextVersion` reads it.
 */
async function isTaken(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, name: string, claim: VersionClaim, signal?: AbortSignal): Promise<boolean> {
  const bare = name.slice(1);
  if (conn.prepare(TAKEN_VERSION).get(name, bare, claim.releaseId)) return true;
  for (const tag of [name, bare]) {
    if (!(await gitTest(repoDir, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], signal))) continue;
    const message = await runGit(repoDir, ['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`], signal);
    if (!ownsTag(message, claim.idempotencyKey)) return true;
    if (tag === name) return false;
  }
  return false;
}

/** `version`, or the first patch above it nothing else has (`isTaken`). */
export async function ensureVersionFree(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, version: string, claim: VersionClaim, signal?: AbortSignal): Promise<string> {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`${version} is not a semver version`);
  const [major, minor, patch] = parsed;
  for (let tries = 0; tries < MAX_BUMPS; tries += 1) {
    const name = formatSemver([major, minor, patch + tries]);
    if (!(await isTaken(conn, repoDir, name, claim, signal))) return name;
  }
  throw new Error(`No free version within ${MAX_BUMPS} patches of ${version}`);
}

/** A version another release or git tag already has, as opposed to a check that could not be made. */
export class VersionTakenError extends Error {}

/**
 * The owner's choice of version as `vX.Y.Z`, for release `claim` (both fields empty before it is cut); throws when it is
 * not semver, or a release or git tag already has it: an owner's version is refused, never moved to another.
 */
export async function ownerVersion(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, version: string, claim: VersionClaim, signal?: AbortSignal): Promise<string> {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`${version} is not a semver version (use X.Y.Z, e.g. 1.0.0)`);
  const wanted = formatSemver(parsed);
  if (await isTaken(conn, repoDir, wanted, claim, signal)) throw new VersionTakenError(`Version ${wanted} is already taken by a release or git tag`);
  return wanted;
}
