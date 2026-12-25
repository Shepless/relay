// Companion images: further images one release builds and pushes next to the primary one, through the same registry
// binding. Every rule on what a companion may say (and how it may collide with the primary image or another
// companion) lives here once, so the owner's save, Lead's `bind` and a pinned release all judge the same way.
// Pure: no Node, no DOM, nothing written.
import { normalizeImage } from './registry';
import { array, boolean, object, oneOf, optional, refine, string, type Infer } from './schema';
import { parseSemver } from './semver';

export const MAX_COMPANION_IMAGES = 16;
const MAX_WATCH_PATHS = 32;
const MAX_VERIFY_COMMAND_CHARS = 1024;
export const COMPANION_TAG_MODES = ['release', 'fixed'] as const;
export const COMPANION_PUBLISH_POLICIES = ['always', 'on_change', 'if_missing', 'manual'] as const;

export const companionImageSchema = object({
  id: string(1),
  label: string(1),
  image: string(1),
  dockerfile: optional(string(1)),
  context: optional(string(1)),
  target: optional(string(1)),
  platforms: optional(array(string(1))),
  tagMode: oneOf(COMPANION_TAG_MODES),
  fixedTag: optional(string(1)),
  alsoLatest: optional(boolean()),
  publishPolicy: oneOf(COMPANION_PUBLISH_POLICIES),
  watchPaths: optional(array(string(1))),
  verifyCommand: optional(string(1)),
});
export type CompanionImage = Infer<typeof companionImageSchema>;

/** A companion a repository's Compose file or secondary Dockerfile suggests: read-only, never saved until the owner adds it. */
export const detectedCompanionSchema = object({
  id: string(1),
  label: string(1),
  image: string(1),
  dockerfile: string(1),
  context: string(1),
  target: optional(string(1)),
  platforms: optional(array(string(1))),
  tagMode: oneOf(COMPANION_TAG_MODES),
  fixedTag: optional(string(1)),
  publishPolicy: oneOf(['on_change', 'if_missing']),
  watchPaths: optional(array(string(1))),
  /** Where it was found, e.g. `compose.yml (service: updater)` or `updater/Dockerfile`. */
  source: string(1),
});
export type DetectedCompanion = Infer<typeof detectedCompanionSchema>;

/** `companions` as a wire field: a list that is only valid when `validateCompanionImages` accepts it. */
export const companionImagesSchema = refine(array(companionImageSchema), (companions) => {
  const checked = validateCompanionImages(companions);
  return checked.ok ? null : checked.reason;
});

const ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const STAGE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PLATFORM = /^[a-z0-9]+\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const VERIFY_CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;
const DRIVE = /^[A-Za-z]:/;
const MAX_PATH_CHARS = 512;
const MAX_WATCH_PATH_CHARS = 256;
const MAX_IMAGE_CHARS = 200;

/** A path that stays inside the repository on its face: relative, no `..` segment, no control character (links are checked on save). */
const isRepoRelative = (path: string): boolean =>
  path.trim() !== '' && !CONTROL.test(path) && !/^[\\/]/.test(path) && !DRIVE.test(path) && !path.split(/[\\/]/).includes('..');

const watchPathProblem = (path: string): string | null =>
  path.trim() === '' || path.length > MAX_WATCH_PATH_CHARS || CONTROL.test(path) || /^[\\/]/.test(path) || path.split(/[\\/]/).includes('..')
    ? `watch path ${JSON.stringify(path)} must be a repository-relative path of at most ${MAX_WATCH_PATH_CHARS} characters, with no leading "/" or ".." segment` : null;

const firstProblem = (problems: readonly (string | null)[]): string | null => problems.find((problem) => problem !== null) ?? null;

const pathProblem = (field: string, path: string | undefined): string | null =>
  path !== undefined && (path.length > MAX_PATH_CHARS || !isRepoRelative(path)) ? `${field} ${JSON.stringify(path)} must be a relative path inside the repository` : null;

function pathProblems({ dockerfile, context, target }: CompanionImage): string | null {
  return firstProblem([
    pathProblem('dockerfile', dockerfile), pathProblem('context', context),
    target !== undefined && !STAGE.test(target) ? `target ${JSON.stringify(target)} is not a Docker build stage name` : null,
  ]);
}

function platformProblem({ platforms }: CompanionImage): string | null {
  if (platforms === undefined) return null;
  // A local Build-Verify-Push loads the image into the daemon to verify it, and a multi-platform image cannot be loaded.
  if (platforms.length !== 1) return 'platforms takes exactly 1 entry: a local build verifies one platform before it pushes';
  const bad = platforms.find((platform) => !PLATFORM.test(platform));
  return bad === undefined ? null : `platform ${JSON.stringify(bad)} is not an OS/architecture like linux/amd64`;
}

function tagProblem({ tagMode, fixedTag, alsoLatest }: CompanionImage): string | null {
  if (tagMode === 'release') return fixedTag === undefined ? null : 'fixedTag belongs to tagMode "fixed" only';
  if (fixedTag === undefined || !TAG.test(fixedTag)) return 'tagMode "fixed" needs a fixedTag, a valid Docker tag';
  return alsoLatest === undefined ? null : 'alsoLatest belongs to tagMode "release" only';
}

function publishProblem({ publishPolicy, watchPaths }: CompanionImage): string | null {
  if (publishPolicy === 'on_change' && (watchPaths === undefined || watchPaths.length === 0)) return 'publishPolicy "on_change" needs watchPaths';
  if (watchPaths === undefined) return null;
  if (watchPaths.length < 1 || watchPaths.length > MAX_WATCH_PATHS) return `watchPaths takes 1 to ${MAX_WATCH_PATHS} entries`;
  return firstProblem(watchPaths.map(watchPathProblem));
}

function verifyProblem({ verifyCommand }: CompanionImage): string | null {
  if (verifyCommand === undefined) return null;
  const command = verifyCommand.trim();
  return command === '' || command.length > MAX_VERIFY_COMMAND_CHARS || VERIFY_CONTROL.test(command)
    ? `verifyCommand must be 1 to ${MAX_VERIFY_COMMAND_CHARS} characters on one line, with no control characters` : null;
}

function labelProblem({ label }: CompanionImage): string | null {
  const trimmed = label.trim();
  return trimmed === '' || trimmed.length > 80 || CONTROL.test(trimmed) ? 'label must be 1 to 80 characters with no control characters' : null;
}

function imageProblem({ image }: CompanionImage): string | null {
  try {
    return image.length > MAX_IMAGE_CHARS ? `image is longer than ${MAX_IMAGE_CHARS} characters` : (normalizeImage(image), null);
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure);
  }
}

const idProblem = ({ id }: CompanionImage): string | null =>
  id === 'primary' ? 'id "primary" is the primary image' : ID.test(id) ? null : 'id must be lower case letters, digits, "-" or "_", at most 48 characters';

/** What is wrong with one companion on its own, or null. */
function fieldProblem(companion: CompanionImage): string | null {
  return firstProblem([idProblem, labelProblem, imageProblem, pathProblems, platformProblem, tagProblem, publishProblem, verifyProblem].map((check) => check(companion)));
}

const imageOf = (raw: string): string => {
  try {
    return normalizeImage(raw);
  } catch {
    return raw.trim();
  }
};

/**
 * Two images may not push the same tag of one repository: release images share `:<version>` (and `:latest`), fixed ones
 * their own tag, which on a release image's repository may not look like a version a release could push.
 */
function collisionProblem(companions: readonly CompanionImage[], primaryImage: string | undefined): string | null {
  const primary = primaryImage === undefined ? undefined : imageOf(primaryImage);
  const releases = new Map<string, { id: string; latest: boolean }>();
  if (primary !== undefined) releases.set(primary, { id: 'the primary image', latest: true });
  for (const companion of companions.filter(({ tagMode }) => tagMode === 'release')) {
    const image = imageOf(companion.image);
    const clash = releases.get(image);
    if (clash) return `${companion.id} and ${clash.id} would both push ${image}:<version>`;
    releases.set(image, { id: companion.id, latest: companion.alsoLatest !== false });
  }
  const fixed = new Set<string>();
  for (const companion of companions.filter(({ tagMode }) => tagMode === 'fixed')) {
    const key = `${imageOf(companion.image)}:${companion.fixedTag}`;
    if (fixed.has(key)) return `two companions would both push ${key}`;
    fixed.add(key);
    const release = releases.get(imageOf(companion.image));
    if (release === undefined) continue;
    if (companion.fixedTag === 'latest' && release.latest) return `${companion.id} would push ${key}, which a release image also pushes`;
    if (parseSemver(companion.fixedTag ?? '') !== null) return `${companion.id} would push ${key}, a version tag ${release.id} could also push`;
  }
  return null;
}

/** `companions` as kept: images and labels normalized, the verify command trimmed, or why the list cannot ship. */
export function validateCompanionImages(
  companions: readonly CompanionImage[], primaryImage?: string,
): { readonly ok: true; readonly companions: readonly CompanionImage[] } | { readonly ok: false; readonly reason: string } {
  if (companions.length > MAX_COMPANION_IMAGES) return { ok: false, reason: `A project has at most ${MAX_COMPANION_IMAGES} companion images` };
  const seen = new Set<string>();
  for (const companion of companions) {
    const problem = fieldProblem(companion) ?? (seen.has(companion.id) ? `id ${companion.id} is used twice` : null);
    if (problem !== null) return { ok: false, reason: `Companion ${JSON.stringify(companion.id)}: ${problem}` };
    seen.add(companion.id);
  }
  const clash = collisionProblem(companions, primaryImage);
  if (clash !== null) return { ok: false, reason: `Companion images collide: ${clash}` };
  return {
    ok: true,
    companions: companions.map((companion) => ({
      ...companion, label: companion.label.trim(), image: imageOf(companion.image),
      ...(companion.verifyCommand === undefined ? {} : { verifyCommand: companion.verifyCommand.trim() }),
    })),
  };
}

/** Whether `text` fits `pattern`, where `*` is any run and `?` one character. Greedy with one backtrack point, so crafted patterns cannot blow up. */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0, t = 0, star = -1, resume = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p;
      resume = t;
      p += 1;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (star !== -1) {
      p = star + 1;
      resume += 1;
      t = resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p += 1;
  return p === pattern.length;
}

/** A watch pattern over `/`-separated paths, matched segment by segment: a `**` segment crosses folders, `*` and `?` stay within one. Same single-backtrack-point walk as `matchSegment`, so the work is bounded by pattern times path. */
function matchesGlob(pattern: readonly string[], path: readonly string[]): boolean {
  let p = 0, t = 0, star = -1, resume = 0;
  while (t < path.length) {
    if (pattern[p] === '**') {
      star = p;
      resume = t;
      p += 1;
    } else if (p < pattern.length && matchSegment(pattern[p] as string, path[t] as string)) {
      p += 1;
      t += 1;
    } else if (star !== -1) {
      p = star + 1;
      resume += 1;
      t = resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === '**') p += 1;
  return p === pattern.length;
}

/**
 * Whether a changed path (as `git diff --name-only` prints it) falls under any of a companion's watch paths: a file, a
 * folder (`dir`, `dir/` or `dir/**`), a glob (`*.ts`, `src/**\/*.ts`) or the repository root (`.` or `./`).
 */
export function matchesWatchPath(filePath: string, patterns: readonly string[]): boolean {
  const file = filePath.replace(/^\.\//, '');
  return patterns.some((raw) => {
    const pattern = raw.replace(/^\.\//, '');
    // `.` and `./` name the repository root, which no segment of a diffed path spells.
    if (['', '.'].includes(pattern.replace(/\/+$/, ''))) return file !== '';
    if (pattern.endsWith('/')) return file.startsWith(pattern);
    return file === pattern || file.startsWith(`${pattern}/`) || matchesGlob(pattern.split('/'), file.split('/'));
  });
}
