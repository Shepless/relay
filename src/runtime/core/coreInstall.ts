import * as path from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import type { Baseline, Recipe } from '../../shared/contracts/core';
import { couldNotStart } from '../checks/Checks';
import { composeDown, composeNameOf, hasCompose } from './compose';
import { baselineNow, changed } from './coreBaseline';
import { furnish, portsFor } from './recipe';
import { real, ruled, type NewCoreHost, type Readiness, type Tried } from './newCoreTypes';

// ---- Installing: making a copy ready, its packages, its recipe, and what runs in it is given -------

/**
 * A recipe the agent in charge gives (`build_recipe_save`): the baseline is run at once with it alone (after one
 * under way). Passed: it is the project's recipe from now on (`source: 'set'`, tried first by every later baseline,
 * as it is). Not: the baseline's record is put back as it was before, and `problem` says what failed. A
 * `check-command:` the owner set in the rules still names the test command (`ruled`), as it does for every recipe.
 */
export async function saveRecipe(core: NewCoreHost, project: string, recipe: Omit<Recipe, 'source'>): Promise<{ problem: string | null; baseline: Baseline | undefined }> {
  const key = real(project);
  if (!core.on(key) || !core.deps.home) {
    return { problem: 'Relay\'s new core is not on for this project, so it has no recipe for building and testing it to change.', baseline: undefined };
  }
  if (core.deps.quiet?.()) {
    return { problem: 'Relay is starting nothing by itself in this project now (a quiet start, or a store another Relay made), so the recipe could not be tried.', baseline: undefined };
  }
  while (core.running.has(key)) {
    await core.running.get(key)?.catch(() => undefined);
  }
  const before = core.deps.core.get<Record<string, unknown>>('SELECT * FROM baselines WHERE project = ?', key);
  const run = baselineNow(core, key, ruled(key, { ...recipe, source: 'set' })).finally(() => {
    core.running.delete(key);
    changed(core, key);
  });
  core.running.set(key, run);
  const done = await run;
  if (done.state === 'passed' || done.state === 'no_tests') {
    return { problem: null, baseline: done };
  }
  // (the record as it was: what builds go on being made with, and what the screens say of it)
  core.deps.core.transaction(() => {
    core.deps.core.run('DELETE FROM baselines WHERE project = ?', key);
    if (before) {
      const columns = Object.keys(before);
      core.deps.core.run(`INSERT INTO baselines (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...columns.map((column) => (column === 'running_since' ? null : before[column]) as SQLInputValue));
    }
    core.deps.core.emit({ table: 'baselines', op: 'update', id: key });
  });
  core.deps.log.info('baseline.recipe_put_back', { project: key });
  return { problem: done.missing.join(' ') || 'It could not be installed and tested in a fresh copy.', baseline: done };
}

/**
 * Makes a copy self-contained, from the recipe (the project's own, unless one is being tried): its own ports, what
 * it borrows and is given and its data (`furnish`, cloned where the volume can), then its packages (`install`).
 * Returns the install that failed, when one did. Used for every copy of a project the new core is on for: a
 * build's, the merge's, the baseline's, the spare. Safe to run again on a copy: what is there is left.
 *
 * Each step is timed, and the times are kept for whoever made the copy (`readiness`): a copy whose packages are
 * kept is to be ready in under 2 seconds for a small project and 5 for a large one. Over 5 seconds, the slow step
 * is logged.
 */
export async function prepare(core: NewCoreHost, project: string, copy: string, trying?: Recipe, checkoutMs?: number, /** Told when its packages begin (the baseline's step rows). */ onStep?: (step: 'install') => void): Promise<(Tried & { ok: false }) | undefined> {
  const recipe = trying ?? core.baselineOf(project)?.recipe;
  if (!recipe) {
    return undefined;
  }
  const steps: Readiness['steps'] = checkoutMs !== undefined ? [{ name: 'checkout', ms: checkoutMs }] : [];
  const timed = async <T>(name: string, work: () => Promise<T>, how?: (value: T) => string | undefined): Promise<T> => {
    const began = Date.now();
    const value = await work();
    steps.push({ name, ms: Date.now() - began, ...(how?.(value) ? { how: how(value) } : {}) });
    return value;
  };
  const env = await timed('ports', () => core.envFor(copy, project, recipe));
  await timed('data', () => furnish(core.deps.git, real(project), copy, recipe, env));
  onStep?.('install');
  const packages = await timed('packages', () => install(core, project, copy, recipe, env), (done) => ('how' in done ? done.how : undefined));
  if ('how' in packages && packages.how && packages.how !== 'installed') {
    core.outputOf.get(copy)?.(packages.how);
  }
  const ms = steps.reduce((sum, step) => sum + step.ms, 0);
  const how: Readiness = { ms, steps, ...(core.taken.delete(copy) ? { spare: true } : {}) };
  core.readied.set(copy, how);
  core.cache.readied(copy, how);
  if (ms > 5000) {
    const slowest = [...steps].sort((a, b) => b.ms - a.ms)[0];
    core.deps.log.warn('copy.slow', { project, ms, step: slowest.name, stepMs: slowest.ms, how: slowest.how ?? '' });
  } else {
    core.deps.log.info('copy.ready', { project, ms });
  }
  return 'failed' in packages ? packages.failed : undefined;
}

/** How a copy was last made ready: how long, step by step ("checkout 0.9, packages 0.3 (from cache), data 0.2"). */
export function readiness(core: NewCoreHost, copy: string): Readiness | undefined {
  // (asked after a restart, it is read from the copy itself: a slice whose build was cut off still says how its copy was made)
  const kept = core.readied.get(copy) ?? (core.cache.readiedOf(copy) as Readiness | undefined);
  return kept && typeof kept.ms === 'number' && Array.isArray(kept.steps) ? kept : undefined;
}

/**
 * A copy's packages, as its own files ask for them now (its dependency key, `InstallCache.keyOf`): already
 * installed for that key, nothing is done; kept for that key, they are cloned in and no install runs; else the
 * recipe's install commands are run, and what they leave is kept under the key for every later copy.
 */
export async function install(core: NewCoreHost, project: string, copy: string, recipe: Recipe, env: Record<string, string>): Promise<{ how: string } | { failed: Tried & { ok: false } }> {
  if (!recipe.install.length) {
    return { how: '' };
  }
  const key = core.cache.keyOf(copy, recipe);
  if (core.cache.installedIn(copy) === key) {
    return { how: 'already there' };
  }
  const cloned = await core.cache.restore(real(project), key, copy);
  if (cloned) {
    core.cache.installed(copy, key);
    return { how: cloned === 'clone' ? 'from cache' : cloned === 'links' ? 'from cache, as links' : 'from cache, copied' };
  }
  for (const command of recipe.install) {
    const installed = await core.deps.commands.run({ cwd: copy, command, env, timeoutMs: 20 * 60_000, ...(core.outputOf.has(copy) ? { onOutput: core.outputOf.get(copy) } : {}) });
    if (installed.code !== 0) {
      const why = couldNotStart(installed.code, installed.tail) ? 'could not start on this computer' : installed.timedOut ? 'did not finish in 20 minutes' : `ended with exit code ${installed.code ?? 'none'}`;
      return { failed: { ok: false, command, output: installed.tail, missing: `It could not be installed in a fresh copy: \`${command}\` ${why}.` } };
    }
  }
  core.cache.installed(copy, key);
  await core.cache.save(real(project), key, copy);
  return { how: 'installed' };
}

/**
 * Before anything is run in a copy whose files may have changed since it was made ready (the tests of a slice that
 * added a dependency, a copy brought up to date on main): its packages are made to fit its files, by Relay. The
 * tests never depend on whether an agent remembered to install. Says whether anything was done, how, and how long
 * it took; or the install that failed.
 */
export async function ensureInstalled(core: NewCoreHost, project: string, copy: string): Promise<{ changed: boolean; how?: string; ms: number; failed?: { command: string; output: string } }> {
  const recipe = core.recipeOf(project);
  if (!recipe?.install.length || core.cache.installedIn(copy) === core.cache.keyOf(copy, recipe)) {
    return { changed: false, ms: 0 };
  }
  const began = Date.now();
  const done = await install(core, project, copy, recipe, await core.envFor(copy, project, recipe));
  const ms = Date.now() - began;
  core.deps.log.info('copy.packages', { project, ms, how: 'how' in done ? done.how : 'failed' });
  return 'failed' in done ? { changed: true, ms, failed: { command: done.failed.command, output: done.failed.output } } : { changed: true, how: done.how, ms };
}

/**
 * What everything Relay runs in a copy of the project is given: the project folder as `RELAY_PROJECT`, the copy's
 * own ports under the names the recipe has for them (`portsFor`), and a Docker Compose project name that is the
 * copy's alone (`composeNameOf`), so nothing run in a copy reaches the owner's containers or another copy's. Empty
 * when the new core is off for it.
 */
export async function envFor(core: NewCoreHost, copy: string, project: string, trying?: Recipe): Promise<Record<string, string>> {
  const recipe = trying ?? core.recipeOf(project);
  if (!recipe) {
    return {};
  }
  // (the project folder itself runs on the ports, and under the Compose name, its own settings name)
  if (real(copy) === real(project)) {
    return { RELAY_PROJECT: real(project) };
  }
  const own = core.ports.get(copy) ?? portsFor(copy, recipe);
  core.ports.set(copy, own);
  return { RELAY_PROJECT: real(project), COMPOSE_PROJECT_NAME: composeNameOf(copy), ...(await own) };
}

/** Whether a folder is one of Relay's copies of a project (in Relay's own folder for them): never a project folder. */
export function isCopy(core: NewCoreHost, folder: string | null | undefined): folder is string {
  const home = core.deps.home && path.resolve(core.deps.home);
  return !!home && !!folder && path.resolve(folder).startsWith(home + path.sep);
}

/** What an agent started in a copy is given besides: the copy's own Compose name, as the commands Relay runs there have. */
export function agentEnv(core: NewCoreHost, folder: string | null | undefined): Record<string, string> {
  return core.isCopy(folder) ? { COMPOSE_PROJECT_NAME: composeNameOf(folder) } : {};
}

/**
 * The containers a copy's own Compose projects left running are taken down, with their volumes: when what ran in
 * it was ended by Relay (an agent that had gone silent, a slice the owner stopped) and when the copy is removed.
 * Its own are the one of Relay's name for it and every one Docker says was started from inside the copy's folder
 * (`composeDownCommand`). Only for a copy, only when it has a compose file, only when Docker is there; never the
 * project's own containers.
 */
export async function containersDown(core: NewCoreHost, copy: string, project?: string): Promise<void> {
  // (`project`: for a copy whose folder may be gone already, the project it is a copy of says whether there is anything to ask Docker)
  if (!core.isCopy(copy) || !(hasCompose(copy) || (!!project && hasCompose(project)))) {
    return;
  }
  await composeDown(core.deps.commands, composeNameOf(copy), copy);
  core.deps.log.info('copy.containers_down', { copy: path.basename(copy) });
}
