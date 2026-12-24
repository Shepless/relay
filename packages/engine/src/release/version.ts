// A release's semver version (`v3.0.1`, `v3.1.0`): pure version math in `computeNextVersion`, fed by bounded
// reads in `nextReleaseVersion` (the 50 highest git tags, the 10 newest shipped releases, `package.json`, and the
// milestone's unshipped slices), and `ensureVersionFree`, which moves past a version something else already took.
import { compareSemver, formatSemver, parseSemver, type Semver } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitTest, runGit } from '../git/git';
import { readySlice } from './store';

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

/** The 50 highest tags by version: bounded however many the repository has. */
const TAG_ARGS = ['for-each-ref', '--count=50', '--sort=-v:refname', '--format=%(refname:short)', 'refs/tags'] as const;
/** The 10 newest shipped releases, through `releases_recent`. */
const RECENT_RELEASED = 'SELECT version FROM releases WHERE released_at IS NOT NULL ORDER BY released_at DESC, id DESC LIMIT 10';
/** Releases still open (through `releases_open`), other than this one: a version one of them holds is taken. */
const OPEN_VERSIONS = 'SELECT version FROM releases WHERE released_at IS NULL AND id <> ? AND version IS NOT NULL';
/**
 * Whether the milestone ships a feature: it is not the side-requests milestone and one of its completed, not yet
 * released slices is a `feature` slice. Decided by the slice's kind, not its workflow slug, so a custom or overridden feature workflow still counts. Through the milestone's own slices index.
 */
const SHIPS_FEATURE = `SELECT (coalesce(m.code, '') <> 'side-requests' AND m.id <> 'side-requests' AND EXISTS (
    SELECT 1 FROM slices AS s WHERE s.milestone_id = m.id AND s.state = 'completed' AND s.slice_kind = 'feature'
  )) AS feature FROM milestones AS m WHERE m.id = ?`;

async function tagNames(repoDir: string, signal?: AbortSignal): Promise<string[]> {
  return (await runGit(repoDir, TAG_ARGS, signal)).split('\n').map((line) => line.trim()).filter(Boolean);
}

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
 * Whether the slices pinned to release `?1` (or, with null, those ready and on no release yet) ship a feature: a
 * completed `feature` slice outside the side-requests milestone. By slice kind, as `SHIPS_FEATURE` does.
 */
const TRAIN_SHIPS_FEATURE = `SELECT EXISTS (SELECT 1 FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id
  WHERE s.state = 'completed' AND s.slice_kind = 'feature' AND coalesce(m.code, '') <> 'side-requests' AND m.id <> 'side-requests'
    AND ((?1 IS NULL AND s.release_id IS NULL AND ${readySlice('s')}) OR s.release_id = ?1)) AS feature`;

/** What the repository and the shipped releases say of versions so far: read once and shared by the functions below. */
export async function versionInputs(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, signal?: AbortSignal): Promise<Omit<VersionInputs, 'feature'>> {
  const released = (conn.prepare(RECENT_RELEASED).all() as { version: string | null }[]).map((row) => row.version);
  return { tags: await tagNames(repoDir, signal), released, packageVersion: packageVersion(repoDir) };
}

/** The latest tagged or shipped version, `v0.0.0` with none: what the owner's patch, minor or major choice raises. */
export const latestVersion = (inputs: Pick<VersionInputs, 'tags' | 'released'>): string => formatSemver(highestVersion(inputs) ?? [0, 0, 0]);

/** The version the milestone's next release ships as. */
export async function nextReleaseVersion(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, milestoneId: string, signal?: AbortSignal,
  known?: Omit<VersionInputs, 'feature'>): Promise<string> {
  const feature = (conn.prepare(SHIPS_FEATURE).get(milestoneId) as { feature: number } | undefined)?.feature === 1;
  return computeNextVersion({ ...known ?? await versionInputs(conn, repoDir, signal), feature });
}

/** The versions a train can ship as: a patch or a minor bump, and which one its slices call for. */
interface TrainVersions {
  readonly patch: string;
  readonly minor: string;
  readonly suggested: 'patch' | 'minor';
}

/** The version choices for train `releaseId`, or for the slices ready now when null: minor when they ship a feature. */
export async function suggestedTrainVersions(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, releaseId: string | null, signal?: AbortSignal,
  known?: Omit<VersionInputs, 'feature'>): Promise<TrainVersions> {
  const inputs = known ?? await versionInputs(conn, repoDir, signal);
  const feature = (conn.prepare(TRAIN_SHIPS_FEATURE).get(releaseId) as { feature: number }).feature === 1;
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
 * `version`, or the first patch above it nothing else has: a tag of that name is taken unless it carries this release's
 * own `Relay-Release` trailer (a crash-resumed publish keeps its tag), and a version another open or recently shipped
 * release holds is taken.
 */
export async function ensureVersionFree(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, version: string, claim: VersionClaim, signal?: AbortSignal): Promise<string> {
  const held = new Set([
    ...(conn.prepare(RECENT_RELEASED).all() as { version: string | null }[]).map((row) => row.version),
    ...(conn.prepare(OPEN_VERSIONS).all(claim.releaseId) as { version: string }[]).map((row) => row.version),
  ]);
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`${version} is not a semver version`);
  let candidate: Semver = parsed;
  for (let tries = 0; tries < MAX_BUMPS; tries += 1) {
    const name = formatSemver(candidate);
    if (!held.has(name) && !held.has(name.slice(1))) {
      // A bare `X.Y.Z` tag (a repository that tags without the `v`) takes the version too, as `computeNextVersion` reads it.
      let taken = false;
      for (const tag of [name, name.slice(1)]) {
        if (!(await gitTest(repoDir, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], signal))) continue;
        const message = await runGit(repoDir, ['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`], signal);
        if (!ownsTag(message, claim.idempotencyKey)) taken = true;
        else if (tag === name) return name;
      }
      if (!taken) return name;
    }
    candidate = [candidate[0], candidate[1], candidate[2] + 1];
  }
  throw new Error(`No free version within ${MAX_BUMPS} patches of ${version}`);
}

/**
 * The owner's choice of version as `vX.Y.Z`, for release `claim` (both fields empty before it is cut); throws when it is
 * not semver, or a release or git tag already has it.
 */
export async function ownerVersion(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, version: string, claim: VersionClaim): Promise<string> {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`${version} is not a semver version (use X.Y.Z, e.g. 1.0.0)`);
  const wanted = formatSemver(parsed);
  if (await ensureVersionFree(conn, repoDir, wanted, claim) !== wanted) throw new Error(`Version ${wanted} is already taken by a release or git tag`);
  return wanted;
}
