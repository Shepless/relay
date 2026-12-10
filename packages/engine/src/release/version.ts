// A milestone release's semver version (`v3.0.1`, `v3.1.0`): pure version math in `computeNextVersion`, fed by bounded
// reads in `nextReleaseVersion` (the 50 highest git tags, the 10 newest shipped releases, `package.json`, and the
// milestone's unshipped slices), and `ensureVersionFree`, which moves past a version something else already took.
import type { SqlConnection } from '@relay-v3/storage';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitTest, runGit } from '../git/git';

type Semver = readonly [number, number, number];

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** `v1.2.3` or `1.2.3` as its three numbers; anything else (a pre-release, a name) is not a version Relay counts. */
function parse(version: string): Semver | null {
  const match = SEMVER.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

const compare = (a: Semver, b: Semver): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const format = ([major, minor, patch]: Semver): string => `v${major}.${minor}.${patch}`;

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

/**
 * The next version: `package.json`'s when it is strictly higher than every tag and shipped release (a stale, lower one
 * is ignored); else the highest of those raised by one (minor for a feature, patch otherwise); with none at all, v0.1.0.
 */
export function computeNextVersion(inputs: VersionInputs): string {
  let highest: Semver | null = null;
  for (const version of [...inputs.tags, ...inputs.released]) {
    const parsed = version === null ? null : parse(version);
    if (parsed && (highest === null || compare(parsed, highest) > 0)) highest = parsed;
  }
  const declared = inputs.packageVersion ? parse(inputs.packageVersion) : null;
  if (declared && compare(declared, highest ?? [0, 0, 0]) > 0) return format(declared);
  if (highest === null) return 'v0.1.0';
  const [major, minor, patch] = highest;
  return format(inputs.feature ? [major, minor + 1, 0] : [major, minor, patch + 1]);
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

/** The version the milestone's next release ships as. */
export async function nextReleaseVersion(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, milestoneId: string, signal?: AbortSignal): Promise<string> {
  const released = (conn.prepare(RECENT_RELEASED).all() as { version: string | null }[]).map((row) => row.version);
  const feature = (conn.prepare(SHIPS_FEATURE).get(milestoneId) as { feature: number } | undefined)?.feature === 1;
  return computeNextVersion({ tags: await tagNames(repoDir, signal), released, packageVersion: packageVersion(repoDir), feature });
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
  const parsed = parse(version);
  if (!parsed) throw new Error(`${version} is not a semver version`);
  let candidate: Semver = parsed;
  for (let tries = 0; tries < MAX_BUMPS; tries += 1) {
    const name = format(candidate);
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
