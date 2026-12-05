import * as fs from 'node:fs';
import * as path from 'node:path';
import { relativeInside } from '../../shared/contracts/changes';
import type { GitRunner } from '../git/Git';
import { recordsRoot } from '../records';

/**
 * How a project is released (docs/plans/relay-core.md, rule 7): by a command of its own, by a tag that is pushed
 * with its branch, by publishing a Docker image to a local registry (+ git tag backup), or not at all.
 */
export type ReleaseRecipe =
  | { kind: 'command'; command: string }
  | { kind: 'tag' }
  | { kind: 'registry'; registry: string; image: string; dockerfile?: string }
  | { kind: 'none' };

/** What a dry run of a recipe proved without publishing anything, what it could not prove, and what is wrong. */
export interface DryRun {
  proven: string[];
  unproven: string[];
  problems: string[];
}

/** A recipe as it is kept: what it is, where it came from, and its dry run when it was saved. */
export interface SavedRecipe {
  recipe: ReleaseRecipe;
  /** Where it came from, in a few words ("package.json has a script called release"), or "you said so". */
  from: string;
  savedAt: number;
  proved: DryRun;
}

const VERSION_TAG = /^v\d+\.\d+\.\d+$/;
export const TIMEOUT_MS = 15_000;
export const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};
export const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

type Manifest = { name?: unknown; version?: unknown; scripts?: Record<string, unknown>; relay?: Record<string, unknown> };

/** The project's package.json, when it has one that can be read. */
export function manifest(project: string): Manifest | undefined {
  try {
    return JSON.parse(readText(path.join(project, 'package.json')) ?? '') as Manifest;
  } catch {
    return undefined;
  }
}

interface RegistryOverride {
  registry?: string;
  image: string;
  dockerfile?: string;
  from: string;
}

/** Strips any `http(s)://` scheme and trailing slashes so Docker references hold a clean `host[:port]`. */
export function normalizeRegistryHost(raw: string): string {
  return raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

/** Validates and normalizes inputs for a `kind: 'registry'` release recipe. */
export function validateRegistryRecipe(project: string, input: { registry?: string; image?: string; dockerfile?: string }): { recipe: Extract<ReleaseRecipe, { kind: 'registry' }> } | { problem: string } {
  const registry = normalizeRegistryHost(input.registry ?? '');
  if (!registry) {
    return { problem: 'give the registry host (registry), e.g. 10.99.0.1:5000' };
  }
  if (/\s|\//.test(registry)) {
    return { problem: 'registry must be a host[:port] without spaces or path segments (e.g. 10.99.0.1:5000)' };
  }
  const image = (input.image ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!image) {
    return { problem: 'give the image name (image), e.g. shepless/my-app' };
  }
  if (/\s|[:@]/.test(image)) {
    return { problem: 'image name must not include spaces, a :tag, or an @digest (e.g. shepless/my-app)' };
  }
  const rawDf = input.dockerfile?.trim();
  let dockerfile: string | undefined;
  if (rawDf) {
    const inside = relativeInside(project, rawDf);
    if (!inside) {
      return { problem: 'dockerfile must stay inside the project folder' };
    }
    const fullDf = path.join(project, inside);
    if (fs.existsSync(fullDf) && !fs.statSync(fullDf).isFile()) {
      return { problem: `${inside} is not a regular file` };
    }
    dockerfile = inside;
  }
  return { recipe: { kind: 'registry', registry, image, ...(dockerfile ? { dockerfile } : {}) } };
}

/** Optional per-project registry override in `.relay/release.json` or `package.json` (`relay.registry`). */
function registryOverride(project: string): RegistryOverride | undefined {
  const parseObj = (raw: unknown, from: string): RegistryOverride | undefined => {
    if (!raw || typeof raw !== 'object') {
      return undefined;
    }
    const obj = raw as Record<string, unknown>;
    const image = typeof obj.image === 'string' ? obj.image.trim().replace(/^\/+|\/+$/g, '') : '';
    if (!image || /\s|[:@]/.test(image)) {
      return undefined;
    }
    const registry = typeof obj.registry === 'string' ? normalizeRegistryHost(obj.registry) : undefined;
    if (registry && /\s|\//.test(registry)) {
      return undefined;
    }
    const rawDf = typeof obj.dockerfile === 'string' && obj.dockerfile.trim() ? obj.dockerfile.trim() : undefined;
    const dockerfile = rawDf ? relativeInside(project, rawDf) : undefined;
    if (rawDf && !dockerfile) {
      return undefined;
    }
    return { image, ...(registry ? { registry } : {}), ...(dockerfile ? { dockerfile } : {}), from };
  };
  for (const file of new Set([path.join(recordsRoot(project), 'release.json'), path.join(project, '.relay', 'release.json')])) {
    try {
      const fileRaw = readText(file);
      if (fileRaw) {
        const parsed = parseObj(JSON.parse(fileRaw), '.relay/release.json');
        if (parsed) {
          return parsed;
        }
      }
    } catch {
      // ignore malformed optional override
    }
  }
  const pkgRelay = manifest(project)?.relay;
  if (pkgRelay && typeof pkgRelay === 'object') {
    const parsed = parseObj(pkgRelay.registry, 'package.json (relay.registry)');
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}

/** The project's version tags (`v1.2.3`), newest version first. */
export async function versionTags(git: GitRunner, project: string): Promise<string[]> {
  const listed = await git.run(project, ['tag', '--list', 'v*', '--sort=-v:refname']);
  return listed.code === 0 ? listed.stdout.split('\n').map((tag) => tag.trim()).filter((tag) => VERSION_TAG.test(tag)) : [];
}

/** The remote a release goes to: `origin` when there is one, else the first, else none. */
export async function remoteOf(git: GitRunner, project: string): Promise<string | undefined> {
  const listed = await git.run(project, ['remote']);
  const remotes = listed.code === 0 ? listed.stdout.split('\n').map((name) => name.trim()).filter(Boolean) : [];
  return remotes.includes('origin') ? 'origin' : remotes[0];
}

/** A remote as the owner knows it: "GitHub", "GitLab", its host, or "its remote" for a folder on this computer. */
export async function placeOf(git: GitRunner, project: string, remote: string): Promise<string> {
  const url = firstLine((await git.run(project, ['remote', 'get-url', remote])).stdout);
  const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([a-z0-9.-]+\.[a-z]{2,})[:/]/i.exec(url)?.[1]?.toLowerCase();
  return !host ? 'its remote' : host === 'github.com' ? 'GitHub' : host === 'gitlab.com' ? 'GitLab' : host === 'bitbucket.org' ? 'Bitbucket' : host;
}

function slugOfProject(project: string): string {
  const pkgName = manifest(project) as { name?: unknown } | undefined;
  const raw = typeof pkgName?.name === 'string' && pkgName.name.trim() ? pkgName.name.split('/').pop() ?? '' : path.basename(project);
  return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

/** Builds the shell command to build `<registry>/<image>:<version>` and `:latest` with `RELAY_VERSION` stamped and BuildKit registry cache enabled. */
export function registryBuildCommand(recipe: Extract<ReleaseRecipe, { kind: 'registry' }>, version: string, project = ''): string {
  const df = recipe.dockerfile || 'Dockerfile';
  const base = `${normalizeRegistryHost(recipe.registry)}/${recipe.image.replace(/^\/+|\/+$/g, '')}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return `docker build -f ${q(df)} --build-arg ${q(`RELAY_VERSION=${version}`)} --build-arg ${q('BUILDKIT_INLINE_CACHE=1')} ${project ? `--label ${q(`relay.project=${project}`)} --label ${q('relay.release=1')} ` : ''}--cache-from ${q(`${base}:latest`)} -t ${q(`${base}:${version}`)} -t ${q(`${base}:latest`)} .`;
}

/** Builds the shell command to push `<registry>/<image>:<version>` and `:latest` after build + git tag succeed. */
export function registryPushCommand(recipe: Extract<ReleaseRecipe, { kind: 'registry' }>, version: string): string {
  const base = `${normalizeRegistryHost(recipe.registry)}/${recipe.image.replace(/^\/+|\/+$/g, '')}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return `docker push ${q(`${base}:${version}`)} && docker push ${q(`${base}:latest`)}`;
}

/** Builds the combined build+push command for `<registry>/<image>:<version>` and `:latest`. */
export function registryBuildPushCommand(recipe: Extract<ReleaseRecipe, { kind: 'registry' }>, version: string): string {
  return `${registryBuildCommand(recipe, version)} && ${registryPushCommand(recipe, version)}`;
}

/**
 * How the project looks to be released, found without asking anyone and without any AI:
 * 1. Explicit per-project registry config (`.relay/release.json` or `package.json` `relay.registry`),
 * 2. In server mode with `RELAY_REGISTRY` configured and a `Dockerfile`, local registry publish (preferred over legacy scripts, GitHub Actions workflows, or tags),
 * 3. Its own explicit release script (`package.json` `scripts.release`, `scripts/release.sh`, `Makefile` `release:`),
 * 4. The version tags its history already has.
 */
export async function findRecipe(git: GitRunner, project: string): Promise<{ recipe: ReleaseRecipe; why: string } | undefined> {
  const envRegistry = process.env.RELAY_REGISTRY ? normalizeRegistryHost(process.env.RELAY_REGISTRY) : '';
  const override = registryOverride(project);
  if (override) {
    const reg = override.registry || envRegistry;
    if (reg && !/\s|\//.test(reg)) {
      return { recipe: { kind: 'registry', registry: reg, image: override.image, dockerfile: override.dockerfile || 'Dockerfile' }, why: `${override.from} configures registry image ${override.image}` };
    }
  }
  if (envRegistry && !/\s|\//.test(envRegistry) && fs.existsSync(path.join(project, 'Dockerfile'))) {
    const ns = process.env.RELAY_REGISTRY_NAMESPACE?.trim() || 'shepless';
    const image = `${ns}/${slugOfProject(project)}`;
    return { recipe: { kind: 'registry', registry: envRegistry, image, dockerfile: 'Dockerfile' }, why: `it has a Dockerfile and local registry ${envRegistry} is configured` };
  }
  if (typeof manifest(project)?.scripts?.release === 'string') {
    return { recipe: { kind: 'command', command: 'npm run release' }, why: 'its package.json has a script called release' };
  }
  for (const script of ['scripts/release.sh', 'release.sh', 'bin/release', 'scripts/release']) {
    if (fs.existsSync(path.join(project, script))) {
      return { recipe: { kind: 'command', command: `./${script}` }, why: `it has a release script, ${script}` };
    }
  }
  if (/^release:/m.test(readText(path.join(project, 'Makefile')) ?? '')) {
    return { recipe: { kind: 'command', command: 'make release' }, why: 'its Makefile has a target called release' };
  }
  const tags = await versionTags(git, project);
  if (tags.length) {
    return { recipe: { kind: 'tag' }, why: `its history has version tags, the latest ${tags[0]}` };
  }
  return undefined;
}

/**
 * The version a tagged release would be: the one the project's manifest says, when no tag has it yet; else the
 * latest tag raised by one (the middle number when the release has something new, the last otherwise); with neither,
 * v0.1.0.
 */
export async function nextVersion(git: GitRunner, project: string, hasNew: boolean): Promise<string> {
  const tags = await versionTags(git, project);
  const said = manifest(project)?.version;
  if (typeof said === 'string' && /^\d+\.\d+\.\d+$/.test(said) && !tags.includes(`v${said}`)) {
    return `v${said}`;
  }
  const latest = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tags[0] ?? '');
  if (!latest) {
    return 'v0.1.0';
  }
  const [major, minor, patch] = latest.slice(1).map(Number);
  return hasNew ? `v${major}.${minor + 1}.0` : `v${major}.${minor}.${patch + 1}`;
}

/** Whether a stored version still stands: its tag is free and above every tag, or it is a half-done release's own (made here, `madeHere`, or on this commit). */
export async function versionStands(git: GitRunner, project: string, version: string | null, madeHere = false): Promise<boolean> {
  const tags = await versionTags(git, project);
  if (version && tags.includes(version)) {
    const [tag, head] = await Promise.all([`${version}^{commit}`, 'HEAD'].map((ref) => git.run(project, ['rev-parse', ref])));
    return madeHere || (tag.code === 0 && tag.stdout === head.stdout);
  }
  const [a, b] = [version ?? 'v0.0.0', tags[0] ?? 'v0.0.0'].map((one) => one.slice(1).split('.').map(Number));
  const at = a.findIndex((n, i) => n !== b[i]);
  return at >= 0 && a[at] > b[at];
}

/** Whether a tag is here, and on the remote: what a release that half-happened leaves behind. */
export async function tagStands(git: GitRunner, project: string, tag: string, remote: string | undefined): Promise<{ here: boolean; there: boolean | null }> {
  const here = (await git.run(project, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`])).code === 0;
  if (!remote) {
    return { here, there: null };
  }
  const listed = await git.run(project, ['ls-remote', '--tags', remote, `refs/tags/${tag}`], { timeoutMs: TIMEOUT_MS });
  return { here, there: listed.code === 0 ? listed.stdout.trim().length > 0 : null };
}

// (moved to dryRun.ts; re-exported so no importer changes)
export { dryRun, dryRunSaid, runsLine } from './dryRun';
