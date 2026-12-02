import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitRunner } from '../git/Git';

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
const TIMEOUT_MS = 15_000;
const readText = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};
const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** The project's package.json, when it has one that can be read. */
function manifest(project: string): { version?: unknown; scripts?: Record<string, unknown> } | undefined {
  try {
    return JSON.parse(readText(path.join(project, 'package.json')) ?? '') as { version?: unknown; scripts?: Record<string, unknown> };
  } catch {
    return undefined;
  }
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

/** Builds the shell command to publish `<registry>/<image>:<version>` and `:latest` from a project folder. */
export function registryBuildPushCommand(recipe: Extract<ReleaseRecipe, { kind: 'registry' }>, version: string): string {
  const df = recipe.dockerfile || 'Dockerfile';
  const base = `${recipe.registry.replace(/\/+$/, '')}/${recipe.image.replace(/^\/+|\/+$/g, '')}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return `docker build -f ${q(df)} -t ${q(`${base}:${version}`)} -t ${q(`${base}:latest`)} . && docker push ${q(`${base}:${version}`)} && docker push ${q(`${base}:latest`)}`;
}

/** Builds the 1-second command to point `:latest` back at a previous immutable `<targetTag>` in the registry. */
export function registryRollbackCommand(recipe: Extract<ReleaseRecipe, { kind: 'registry' }>, targetTag: string): string {
  const base = `${recipe.registry.replace(/\/+$/, '')}/${recipe.image.replace(/^\/+|\/+$/g, '')}`;
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  return `docker pull ${q(`${base}:${targetTag}`)} && docker tag ${q(`${base}:${targetTag}`)} ${q(`${base}:latest`)} && docker push ${q(`${base}:latest`)}`;
}

/**
 * How the project looks to be released, found without asking anyone and without any AI: in server mode with
 * `RELAY_REGISTRY` set and a `Dockerfile`, local registry publish; else its own release script (package.json's
 * `release`, a release script, a Makefile target), else the tags its history already has.
 */
export async function findRecipe(git: GitRunner, project: string): Promise<{ recipe: ReleaseRecipe; why: string } | undefined> {
  const envRegistry = process.env.RELAY_REGISTRY?.trim();
  if (envRegistry && fs.existsSync(path.join(project, 'Dockerfile'))) {
    const ns = process.env.RELAY_REGISTRY_NAMESPACE?.trim() || 'shepless';
    const image = `${ns}/${slugOfProject(project)}`;
    return {
      recipe: { kind: 'registry', registry: envRegistry, image, dockerfile: 'Dockerfile' },
      why: `it has a Dockerfile and local registry ${envRegistry} is configured`,
    };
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

/** Whether a tag is here, and on the remote: what a release that half-happened leaves behind. */
export async function tagStands(git: GitRunner, project: string, tag: string, remote: string | undefined): Promise<{ here: boolean; there: boolean | null }> {
  const here = (await git.run(project, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`])).code === 0;
  if (!remote) {
    return { here, there: null };
  }
  const listed = await git.run(project, ['ls-remote', '--tags', remote, `refs/tags/${tag}`], { timeoutMs: TIMEOUT_MS });
  return { here, there: listed.code === 0 ? listed.stdout.trim().length > 0 : null };
}

/** What a recipe will run, in one plain line: "Runs npm run release. It can push to GitHub." */
export async function runsLine(git: GitRunner, project: string, recipe: ReleaseRecipe, version: string | null): Promise<string> {
  const remote = await remoteOf(git, project);
  const place = remote ? await placeOf(git, project, remote) : undefined;
  if (recipe.kind === 'command') {
    return `Runs ${recipe.command} in the project's folder.${place ? ` It can push to ${place}.` : ''}`;
  }
  if (recipe.kind === 'tag') {
    const branch = firstLine((await git.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout) || 'the branch';
    return place ? `Tags ${version ?? 'the version'} and pushes ${branch} and the tag to ${place}.` : `Tags ${version ?? 'the version'} here. This project has no remote, so nothing is pushed.`;
  }
  if (recipe.kind === 'registry') {
    const target = `${recipe.registry}/${recipe.image}:${version ?? 'latest'}`;
    return place
      ? `Tags ${version ?? 'the version'}, pushes git backup to ${place}, and publishes ${target} (+ :latest).`
      : `Tags ${version ?? 'the version'} here and publishes ${target} (+ :latest).`;
  }
  return 'This project is not released.';
}

/**
 * A dry run of a recipe: what can be proven without publishing anything. The command is there to run; the remote
 * can be reached (asked for its refs, with a time limit); the tag a tagged release would make is free, here and
 * there. What cannot be proven without running it is said, not guessed.
 */
export async function dryRun(git: GitRunner, project: string, recipe: ReleaseRecipe, version: string | null): Promise<DryRun> {
  const out: DryRun = { proven: [], unproven: [], problems: [] };
  if (recipe.kind === 'none') {
    return out;
  }
  if (recipe.kind === 'command') {
    const words = recipe.command.trim().split(/\s+/);
    const script = /^(npm|pnpm|yarn|bun)$/.test(words[0]) ? (words[1] === 'run' ? words[2] : words[0] === 'yarn' ? words[1] : undefined) : undefined;
    if (script) {
      if (typeof manifest(project)?.scripts?.[script] === 'string') {
        out.proven.push(`package.json has the script ${script}.`);
      } else {
        out.problems.push(`package.json has no script called ${script}.`);
      }
    } else if (/^\.{0,2}\//.test(words[0])) {
      const file = path.resolve(project, words[0]);
      if (!fs.existsSync(file)) {
        out.problems.push(`${words[0]} is not in the project.`);
      } else {
        try {
          fs.accessSync(file, fs.constants.X_OK);
          out.proven.push(`${words[0]} is there, and can be run.`);
        } catch {
          out.problems.push(`${words[0]} is there, but is not marked as a program that can be run (chmod +x).`);
        }
      }
    } else if (words[0] === 'make' && words[1] && !words[1].startsWith('-')) {
      if (new RegExp(`^${words[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'm').test(readText(path.join(project, 'Makefile')) ?? '')) {
        out.proven.push(`The Makefile has the target ${words[1]}.`);
      } else {
        out.problems.push(`The Makefile has no target called ${words[1]}.`);
      }
    } else {
      out.unproven.push(`Whether ${words[0]} is installed is not known until it runs.`);
    }
    out.unproven.push('What the command does, and whether it publishes, is not known until it runs.');
  }
  if (recipe.kind === 'registry') {
    const df = recipe.dockerfile || 'Dockerfile';
    if (fs.existsSync(path.join(project, df))) {
      out.proven.push(`${df} is in the project.`);
    } else {
      out.problems.push(`${df} is missing from the project.`);
    }
    const base = /^https?:\/\//i.test(recipe.registry) ? recipe.registry.replace(/\/+$/, '') : `http://${recipe.registry.replace(/\/+$/, '')}`;
    try {
      const res = await fetch(`${base}/v2/`, { signal: AbortSignal.timeout(3000) });
      if (res.ok || res.status === 401) {
        out.proven.push(`Registry ${recipe.registry} can be reached.`);
      } else {
        out.problems.push(`Registry ${recipe.registry} answered HTTP ${res.status}.`);
      }
    } catch {
      out.unproven.push(`Registry ${recipe.registry} could not be reached right now.`);
    }
  }
  const remote = await remoteOf(git, project);
  if (!remote) {
    out.unproven.push(recipe.kind === 'tag' || recipe.kind === 'registry' ? 'The project has no remote: the tag is made here, and nothing is pushed.' : 'The project has no remote to check.');
  } else {
    const place = await placeOf(git, project, remote);
    // (asked for its refs: 0, or 2 when it has none yet, both mean it answered)
    const reached = await git.run(project, ['ls-remote', '--exit-code', remote], { timeoutMs: TIMEOUT_MS });
    if (reached.code === 0 || reached.code === 2) {
      out.proven.push(`${place === 'its remote' ? 'Its remote' : place} can be reached.`);
    } else {
      out.problems.push(`${place === 'its remote' ? 'Its remote' : place} could not be reached${firstLine(reached.stderr) ? `: ${firstLine(reached.stderr).slice(0, 200)}` : ' in 15 seconds.'}`);
    }
  }
  if ((recipe.kind === 'tag' || recipe.kind === 'registry') && version) {
    const tag = await tagStands(git, project, version, remote);
    if (tag.here || tag.there) {
      out.problems.push(`The tag ${version} is already ${tag.here && tag.there ? 'here and on the remote' : tag.here ? 'here' : 'on the remote'}.`);
    } else {
      out.proven.push(`The tag ${version} is free.`);
    }
  }
  return out;
}

/** A dry run in a sentence or two, for the note that says a recipe was saved. */
export function dryRunSaid(proved: DryRun): string {
  return [...proved.problems.map((line) => `Problem: ${line}`), ...(proved.proven.length ? [`Proved without publishing: ${proved.proven.join(' ')}`] : []), ...(proved.unproven.length ? [`Not proved: ${proved.unproven.join(' ')}`] : [])].join(' ');
}
