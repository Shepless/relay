// How a project looks to be released, found read-only from its repository (no AI, nothing written), used only while
// the owner has saved no recipe (`release_target IS NULL`). The legacy `.relay/release.json` is read only when the
// owner chose to keep it (`legacy_relay_mode = 'keep'`). Once one is saved, including `{ kind: 'none' }`, nothing
// here runs. Precedence, first match wins: `.relay/release.json` -> `package.json` `relay.registry` -> `RELAY_REGISTRY`
// with a standard `Dockerfile` -> a release script or Makefile target -> semver git tags -> none.
import { normalizeImage, normalizeRegistry, parseSemver } from '@relay-v3/contract';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { runGit } from '../git/git';

/** How a repository says it is released, in the `{ kind, ... }` form `.relay/release.json` and pre-M49 releases keep. */
export type Recipe =
  | { readonly kind: 'none' }
  | { readonly kind: 'tag' }
  | { readonly kind: 'command'; readonly command: string }
  | { readonly kind: 'registry'; readonly registry: string; readonly image: string; readonly dockerfile?: string; readonly context?: string };
type RegistryRecipe = Extract<Recipe, { kind: 'registry' }>;

/** Where a repository keeps its Dockerfile, in order; a bounded list, never a crawl. */
const DOCKERFILES = ['Dockerfile', 'deploy/Dockerfile', 'docker/Dockerfile', '.docker/Dockerfile'] as const;
const SCRIPTS = ['scripts/release.sh', 'release.sh', 'bin/release', 'scripts/release'] as const;

/** A relative path that stays inside the repository on its face (links are checked when a recipe is saved). */
export const insideRepo = (path: string): boolean => {
  const normal = normalize(path);
  return path.trim() !== '' && !isAbsolute(normal) && normal !== '..' && !normal.startsWith(`..${sep}`);
};

/** `path` must be a relative `kind` inside the repository, wherever its links lead. */
export function checkInside(repoDir: string | undefined, path: string, kind: 'file' | 'folder', what: string): void {
  if (repoDir === undefined) throw new Error(`This engine was not told where the repository is, so the ${what} cannot be checked`);
  if (isAbsolute(path)) throw new Error(`The ${what} ${path} is not inside the repository`);
  const full = resolve(repoDir, path);
  const stat = statSync(full, { throwIfNoEntry: false });
  if ((kind === 'file' ? stat?.isFile() : stat?.isDirectory()) !== true) throw new Error(`The repository has no ${kind} ${path}`);
  const inside = relative(realpathSync(repoDir), realpathSync(full));
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`The ${what} ${path} is not inside the repository`);
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
};

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

/** A config object's non-empty string fields. */
function fieldsOf(raw: unknown): Record<'registry' | 'image' | 'dockerfile' | 'context', string | undefined> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const config = raw as Record<string, unknown>;
  return { registry: text(config['registry']), image: text(config['image']), dockerfile: text(config['dockerfile']), context: text(config['context']) };
}

/** A registry recipe from a config object (`registry` falling back to `RELAY_REGISTRY`), or undefined when it is not a valid one. */
function registryFrom(raw: unknown, fallbackRegistry: string | undefined): RegistryRecipe | undefined {
  const fields = fieldsOf(raw);
  const registry = fields?.registry ?? fallbackRegistry;
  if (fields?.image === undefined || registry === undefined) return undefined;
  const { image, dockerfile, context } = fields;
  if (![dockerfile, context].every((path) => path === undefined || insideRepo(path))) return undefined;
  try {
    return {
      kind: 'registry', registry: normalizeRegistry(registry), image: normalizeImage(image),
      ...(dockerfile === undefined ? {} : { dockerfile }), ...(context === undefined ? {} : { context }),
    };
  } catch {
    return undefined;
  }
}

/** `.relay/release.json`: a whole recipe (`{ kind, ... }`) or a registry config (`{ registry?, image, dockerfile?, context? }`). */
function releaseJson(repoDir: string, fallbackRegistry: string | undefined): Recipe | undefined {
  const raw = readJson(join(repoDir, '.relay', 'release.json'));
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const { kind } = obj;
  if (kind === undefined || kind === 'registry') return registryFrom(obj, fallbackRegistry);
  if (kind === 'none' || kind === 'tag') return { kind };
  const command = text(obj['command']);
  return kind === 'command' && command !== undefined ? { kind, command } : undefined;
}

/** The image a repository with only a Dockerfile is pushed as: its package name (else folder name), under `RELAY_REGISTRY_NAMESPACE` when set. */
function defaultImage(repoDir: string, manifest: Record<string, unknown> | undefined, env: Readonly<Record<string, string | undefined>>): string {
  const named = text(manifest?.['name'])?.split('/').pop() ?? repoDir.split(/[\\/]/).filter(Boolean).pop() ?? 'app';
  const slug = named.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/[._-]{2,}/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '') || 'app';
  const namespace = text(env['RELAY_REGISTRY_NAMESPACE'])?.toLowerCase().replace(/^\/+|\/+$/g, '');
  return namespace ? `${namespace}/${slug}` : slug;
}

/** The package manager a repository uses, from its lockfile or `packageManager` field; `npm` when it shows none. */
export function detectPackageManager(repoDir: string, manifest: Record<string, unknown> | undefined): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  if (existsSync(join(repoDir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(repoDir, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(repoDir, 'bun.lock')) || existsSync(join(repoDir, 'bun.lockb'))) return 'bun';
  if (existsSync(join(repoDir, 'package-lock.json'))) return 'npm';
  const declared = text(manifest?.['packageManager'])?.split('@')[0];
  return declared === 'pnpm' || declared === 'yarn' || declared === 'bun' ? declared : 'npm';
}

/** The project's own release command: `<package manager> run release`, a release script, or `make release`. */
function releaseCommand(repoDir: string, manifest: Record<string, unknown> | undefined): string | undefined {
  const scripts = manifest?.['scripts'];
  if (scripts && typeof scripts === 'object' && typeof (scripts as Record<string, unknown>)['release'] === 'string') return `${detectPackageManager(repoDir, manifest)} run release`;
  const script = SCRIPTS.find((path) => existsSync(join(repoDir, path)));
  if (script !== undefined) return `./${script}`;
  try {
    if (/^release\s*:/m.test(readFileSync(join(repoDir, 'Makefile'), 'utf8'))) return 'make release';
  } catch {
    // no Makefile
  }
  return undefined;
}

/** Only tags that start like a version, so other tags never crowd one out. */
const VERSION_TAG_ARGS = ['for-each-ref', '--format=%(refname:short)', 'refs/tags/v[0-9]*', 'refs/tags/[0-9]*'] as const;

/** Every semver tag of the repository (`vX.Y.Z` or `X.Y.Z`), in no particular order. */
export async function versionTags(repoDir: string, signal?: AbortSignal): Promise<string[]> {
  return (await runGit(repoDir, VERSION_TAG_ARGS, signal)).split('\n').map((tag) => tag.trim()).filter((tag) => parseSemver(tag) !== null);
}

async function hasVersionTags(repoDir: string): Promise<boolean> {
  try {
    return (await versionTags(repoDir)).length > 0;
  } catch {
    return false;
  }
}

/** A registry recipe the repository configures or (with `RELAY_REGISTRY`) its standard Dockerfile implies, else undefined. */
function registryRecipe(repoDir: string, manifest: Record<string, unknown> | undefined, env: Readonly<Record<string, string | undefined>>, legacyFile: boolean): Recipe | undefined {
  const envRegistry = text(env['RELAY_REGISTRY']);
  const fromFile = legacyFile ? releaseJson(repoDir, envRegistry) : undefined;
  if (fromFile) return fromFile;
  const relay = manifest?.['relay'];
  const fromManifest = relay && typeof relay === 'object' ? registryFrom((relay as Record<string, unknown>)['registry'], envRegistry) : undefined;
  if (fromManifest) return fromManifest;
  const dockerfile = envRegistry === undefined ? undefined : DOCKERFILES.find((path) => existsSync(join(repoDir, path)));
  if (dockerfile === undefined) return undefined;
  return registryFrom({ image: defaultImage(repoDir, manifest, env), dockerfile }, envRegistry);
}

/** The recipe the repository suggests, in the precedence above; `{ kind: 'none' }` when it suggests none. `legacyFile`: whether `.relay/release.json` counts. */
export async function detectReleaseRecipe(repoDir: string, env: Readonly<Record<string, string | undefined>>, legacyFile: boolean): Promise<Recipe> {
  const raw = readJson(join(repoDir, 'package.json'));
  const manifest = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  const registry = registryRecipe(repoDir, manifest, env, legacyFile);
  if (registry) return registry;
  const command = releaseCommand(repoDir, manifest);
  if (command !== undefined) return { kind: 'command', command };
  return (await hasVersionTags(repoDir)) ? { kind: 'tag' } : { kind: 'none' };
}
