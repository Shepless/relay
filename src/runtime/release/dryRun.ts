import * as fs from 'node:fs';
import * as path from 'node:path';
import { relativeInside } from '../../shared/contracts/changes';
import type { GitRunner } from '../git/Git';
import { firstLine, manifest, normalizeRegistryHost, placeOf, readText, remoteOf, tagStands, TIMEOUT_MS, type DryRun, type ReleaseRecipe } from './recipe';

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
      ? `Builds ${target} (+ :latest), tags ${version ?? 'the version'}, pushes git backup to ${place}, and publishes the image.`
      : `Builds ${target} (+ :latest), tags ${version ?? 'the version'} here, and publishes the image.`;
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
    const host = normalizeRegistryHost(recipe.registry);
    const img = recipe.image.trim().replace(/^\/+|\/+$/g, '');
    if (!host || /\s|\//.test(host)) {
      out.problems.push(`Registry ${recipe.registry} is not a valid host[:port].`);
    }
    if (!img || /\s|[:@]/.test(img)) {
      out.problems.push(`Image ${recipe.image} must not include spaces, a :tag, or an @digest.`);
    }
    const rawDf = (recipe.dockerfile || 'Dockerfile').trim();
    const inside = relativeInside(project, rawDf);
    if (!inside) {
      out.problems.push(`${rawDf} is outside the project folder.`);
    } else {
      const fullDf = path.join(project, inside);
      let isFile = false;
      try {
        isFile = fs.statSync(fullDf).isFile();
      } catch {
        isFile = false;
      }
      if (isFile) {
        out.proven.push(`${inside} is in the project.`);
      } else if (fs.existsSync(fullDf)) {
        out.problems.push(`${inside} is not a regular file.`);
      } else {
        out.problems.push(`${inside} is missing from the project.`);
      }
    }
    if (host && !/\s|\//.test(host)) {
      const base = /^https?:\/\//i.test(recipe.registry.trim()) ? recipe.registry.trim().replace(/\/+$/, '') : `http://${host}`;
      try {
        const res = await fetch(`${base}/v2/`, { signal: AbortSignal.timeout(3000) });
        if (res.ok || res.status === 401) {
          out.proven.push(`Registry ${host} can be reached.`);
        } else {
          out.problems.push(`Registry ${host} answered HTTP ${res.status}.`);
        }
      } catch {
        out.unproven.push(`Registry ${host} could not be reached right now.`);
      }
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
