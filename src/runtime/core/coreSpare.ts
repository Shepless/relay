import * as fs from 'node:fs';
import * as path from 'node:path';
import { NO_HOOKS } from './folder';
import { mergeCopyPath } from './merge';
import { real, type NewCoreHost } from './newCoreTypes';

// ---- The spare copy ----------------------------------------------------------------------------

/** Where a project's one spare copy is kept. */
export function sparePath(core: NewCoreHost, project: string): string {
  return path.join(path.dirname(mergeCopyPath(core.deps.home as string, real(project))), 'spare');
}

/**
 * Keeps ONE spare build copy of the project ready, at main's current commit, with its packages (rule 4: pressing
 * Build takes it at once, `takeSpare`, and the next is made behind it). Made after each baseline that passes and
 * each merge; a spare behind main is brought up to it, or made again. Made only when it can be made fast: its
 * packages are kept (or the project installs nothing), and the disk has 5 GB free. Never more than one.
 */
export function spare(core: NewCoreHost, project: string): void {
  const key = real(project);
  // (nor a spare copy, while Relay starts nothing by itself)
  if (core.stopped || !core.deps.home || !core.on(key) || !core.passing(key) || core.deps.quiet?.()) {
    return;
  }
  const under = core.sparing.get(key);
  const making: Promise<void> = (under ?? Promise.resolve())
    .then(() => makeSpare(core, key))
    .catch((error: unknown) => core.deps.log.warn('spare.failed', { project: key, message: error instanceof Error ? error.message : String(error) }))
    .finally(() => {
      if (core.sparing.get(key) === making) {
        core.sparing.delete(key);
      }
    });
  core.sparing.set(key, making);
}

export async function makeSpare(core: NewCoreHost, project: string): Promise<void> {
  const { git } = core.deps;
  const recipe = core.recipeOf(project);
  const main = await core.mainOf(project);
  const head = main ? (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim() : '';
  if (core.stopped || !recipe || !head) {
    return;
  }
  const free = await fs.promises.statfs(core.deps.home as string).then((stat) => stat.bavail * stat.bsize, () => Infinity);
  if (free < 5 * 1024 ** 3) {
    core.deps.log.info('spare.skipped', { project, why: 'disk' });
    return;
  }
  const spare = sparePath(core, project);
  const began = Date.now();
  let at = fs.existsSync(path.join(spare, '.git')) ? (await git.run(spare, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim() : '';
  if (at && at !== head) {
    // Behind main: brought up to it where it stands (its files moved on, what it was given kept)
    const moved = await git.run(spare, [...NO_HOOKS, 'checkout', '-q', '--detach', head], { timeoutMs: 10 * 60_000 });
    at = moved.code === 0 ? head : '';
  }
  if (!at) {
    await core.removeCopy(project, spare);
    await fs.promises.mkdir(path.dirname(spare), { recursive: true });
    const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', spare, head], { timeoutMs: 10 * 60_000 });
    if (added.code !== 0) {
      return;
    }
  }
  // (only by clone: a spare is never what makes a project install)
  if (recipe.install.length && core.cache.installedIn(spare) !== core.cache.keyOf(spare, recipe) && !core.cache.has(project, core.cache.keyOf(spare, recipe))) {
    await core.removeCopy(project, spare);
    core.deps.log.info('spare.skipped', { project, why: 'packages_not_kept' });
    return;
  }
  const failed = await core.prepare(project, spare, undefined, Date.now() - began);
  if (failed || core.stopped) {
    await core.removeCopy(project, spare).catch(() => undefined);
    return;
  }
  core.spareUsed.set(project, Date.now());
  core.deps.log.info('spare.ready', { project, commit: head.slice(0, 7), ms: Date.now() - began });
}

/**
 * A new build copy asks for the spare: when one is ready, it becomes the copy at `target`, on the copy's own
 * `branch` from `start` (brought up to that commit when main has moved since), and the next spare is made behind
 * it. What the spare was given under its own ports is taken out, to be given again for the copy's. False when
 * there is no spare to take: the copy is then made as usual.
 */
export async function takeSpare(core: NewCoreHost, project: string, target: string, branch: string, start: string): Promise<boolean> {
  const key = real(project);
  const spare = core.deps.home ? sparePath(core, key) : '';
  const recipe = core.recipeOf(key);
  // (one being made or already being taken is not waited for: a build never waits on a spare)
  if (!spare || !recipe || core.sparing.has(key) || !fs.existsSync(path.join(spare, '.git')) || fs.existsSync(target)) {
    return false;
  }
  const { git } = core.deps;
  let release!: () => void;
  const taking = new Promise<void>((resolve) => {
    release = resolve;
  });
  core.sparing.set(key, taking);
  try {
    const moved = await git.run(key, ['worktree', 'move', spare, target]);
    if (moved.code !== 0) {
      return false;
    }
  } finally {
    if (core.sparing.get(key) === taking) {
      core.sparing.delete(key);
    }
    release();
  }
  const out = await git.run(target, [...NO_HOOKS, 'checkout', '-q', '-b', branch, start], { timeoutMs: 10 * 60_000 });
  if (out.code !== 0) {
    await core.removeCopy(key, target);
    return false;
  }
  for (const file of recipe.copy) {
    await fs.promises.rm(path.join(target, file), { force: true }).catch(() => undefined);
  }
  core.ports.delete(spare);
  core.readied.delete(spare);
  core.spareUsed.set(key, Date.now());
  core.taken.add(target);
  core.deps.log.info('spare.taken', { project: key });
  core.spare(key);
  return true;
}

/** The project's spare copy is removed (it was idle for a day, or the new core was turned off for it). */
export async function removeSpare(core: NewCoreHost, project: string): Promise<void> {
  const key = real(project);
  await core.sparing.get(key)?.catch(() => undefined);
  const spare = sparePath(core, key);
  if (fs.existsSync(spare)) {
    await core.removeCopy(key, spare).catch(() => undefined);
    core.deps.log.info('spare.removed', { project: key });
  }
  core.spareUsed.delete(key);
}
