import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Baseline, BaselineStep, BaselineStepRow, Recipe } from '../../shared/contracts/core';
import { BASELINE_STEPS, recipeSchema } from '../../shared/contracts/core';
import { couldNotStart } from '../checks/Checks';
import { removeTree } from './clone';
import { checkDiskSpace, MIN_BUILD_FREE_BYTES } from './diskGuard';
import { NO_HOOKS } from './folder';
import { mergeCopyPath } from './merge';
import { hooksOf, recipeAsk, recipeFoundIn, recipeFromManifests, recipeInputs } from './recipe';
import { DAY_MS, real, ruled, STEPS, type BaselineRow, type NewCoreHost, type Tried } from './newCoreTypes';

// ---- Rule 4: the baseline ----------------------------------------------------------------------

/** The project's one baseline record; undefined when none was ever started. */
export function baselineOf(host: NewCoreHost, project: string): Baseline | undefined {
  const row = host.deps.core.get<BaselineRow>('SELECT state, recipe_json, inputs, commit_sha, at, took_ms, tail, missing_json, hooks_json, running_since FROM baselines WHERE project = ?', real(project));
  if (!row) {
    return undefined;
  }
  const list = (text: string): string[] => {
    try {
      const parsed = JSON.parse(text) as unknown;
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
      return [];
    }
  };
  let recipe: Recipe | null = null;
  try {
    const parsed = row.recipe_json ? recipeSchema.safeParse(JSON.parse(row.recipe_json)) : undefined;
    recipe = parsed?.success ? parsed.data : null;
  } catch {
    recipe = null;
  }
  const running = row.running_since !== null && host.running.has(real(project));
  const step = running ? host.doing.get(real(project)) : undefined;
  const steps = host.stepRows.get(real(project)) ?? host.deps.state.get<BaselineStepRow[]>(STEPS + real(project));
  return { state: row.state, running, ...(step && row.running_since !== null ? { doing: { step, since: row.running_since } } : {}), ...(steps ? { steps: steps.map((one) => ({ ...one })) } : {}), recipe, at: row.at, tookMs: row.took_ms, commit: row.commit_sha, tail: row.tail, missing: list(row.missing_json), hooks: list(row.hooks_json) };
}

/** Whether the baseline should be run again: never run, what its recipe is worked out from changed, or a day has passed. */
export function due(host: NewCoreHost, project: string): boolean {
  if (!host.on(project) || host.running.has(real(project)) || host.adding(project)) {
    return false;
  }
  const row = host.deps.core.get<{ state: string; inputs: string | null; at: number | null; cut: number | null }>('SELECT state, inputs, at, running_since AS cut FROM baselines WHERE project = ?', real(project));
  // (`cut`: a run that Relay's quitting cut short, which saved nothing)
  return !row || row.state === 'none' || row.cut !== null || row.inputs !== recipeInputs(real(project)) || host.deps.core.clock.now() - (row.at ?? 0) > DAY_MS;
}

export async function baselineIfDue(host: NewCoreHost, project: string): Promise<Baseline | undefined> {
  return due(host, project) || (await mainMoved(host, project)) ? runBaseline(host, project) : undefined;
}

/**
 * A baseline that does not pass is run again once main's head is not the commit it failed on: the fix merged, or
 * main was put right outside Relay. Its cause is the commit, and it is checked again when that changes.
 */
export async function mainMoved(host: NewCoreHost, project: string): Promise<boolean> {
  const key = real(project);
  if (!host.on(project) || host.running.has(key) || host.adding(project)) {
    return false;
  }
  const row = host.deps.core.get<{ state: string; sha: string | null }>('SELECT state, commit_sha AS sha FROM baselines WHERE project = ?', key);
  if (!row || row.state === 'passed' || row.state === 'no_tests' || row.state === 'none') {
    return false;
  }
  const main = await host.mainOf(key);
  const head = main ? (await host.deps.git.run(key, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`]).catch(() => ({ stdout: '' }))).stdout.trim() : '';
  return !!head && head.slice(0, 7) !== (row.sha ?? '').slice(0, 7);
}

/**
 * Runs the project's baseline: a fresh copy of its main commit is made, what it needs is installed, and its tests
 * are run once. The recipe is worked out from the project's own files first; when that does not pass, an agent is
 * asked to work one out in the copy and report the commands, and Relay runs those itself, in another fresh copy,
 * to confirm (an agent's word is never the proof). The result is saved over the project's one record.
 *
 * A run that fails stops new builds (`holds`) and says so (`view`); it fails nothing that is already being built.
 */
export function runBaseline(host: NewCoreHost, project: string): Promise<Baseline> {
  const key = real(project);
  const under = host.running.get(key);
  if (under) {
    return under;
  }
  // (Relay starts nothing by itself (`quiet`): a quiet start until the owner writes, a store of another Relay home's
  // for the whole run. A baseline makes a copy in the project's own git: whoever asks, it is not run then)
  if (host.deps.quiet?.()) {
    return Promise.resolve(baselineOf(host, key) ?? { state: 'none', running: false, recipe: null, at: null, tookMs: null, commit: null, tail: null, missing: [], hooks: [] });
  }
  const run = baselineNow(host, key).finally(() => {
    host.running.delete(key);
    changed(host, key);
  });
  host.running.set(key, run);
  return run;
}

export function changed(host: NewCoreHost, project: string): void {
  host.deps.core.transaction(() => host.deps.core.emit({ table: 'baselines', op: 'update', id: project }));
}

export function save(host: NewCoreHost, project: string, result: { state: Baseline['state']; recipe: Recipe | null; inputs: string | null; commit: string | null; tookMs: number; tail: string | null; missing: string[]; hooks: string[] }): void {
  const { core } = host.deps;
  // (Relay is quitting: its commands were cut short, which says nothing of the project. The record stays as it was,
  // still marked as running, and the baseline is run again at the next start)
  if (host.stopped) {
    return;
  }
  core.transaction(() => {
    core.run(
      `INSERT INTO baselines (project, state, recipe_json, inputs, commit_sha, at, took_ms, tail, missing_json, hooks_json, running_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(project) DO UPDATE SET state = excluded.state, recipe_json = excluded.recipe_json, inputs = excluded.inputs, commit_sha = excluded.commit_sha, at = excluded.at, took_ms = excluded.took_ms, tail = excluded.tail, missing_json = excluded.missing_json, hooks_json = excluded.hooks_json, running_since = NULL`,
      project,
      result.state,
      result.recipe ? JSON.stringify(result.recipe) : null,
      result.inputs,
      result.commit,
      core.clock.now(),
      result.tookMs,
      result.tail,
      JSON.stringify(result.missing),
      JSON.stringify(result.hooks),
    );
    core.emit({ table: 'baselines', op: 'update', id: project });
  });
}

/** A baseline under way moves to its next step: the one before is done, with its time, and everything that says how far along it is is told. */
export function at(host: NewCoreHost, project: string, step: BaselineStep): void {
  host.doing.set(project, step);
  const now = Date.now();
  const rows = host.stepRows.get(project) ?? BASELINE_STEPS.map((one): BaselineStepRow => ({ step: one, state: 'ahead', since: null, ms: null, line: null }));
  // (a second recipe tried starts the steps again from its fresh copy)
  const fresh = step === 'copy' ? BASELINE_STEPS.map((one): BaselineStepRow => ({ step: one, state: 'ahead', since: null, ms: null, line: null })) : rows;
  for (const row of fresh) {
    if (row.state === 'now') {
      row.state = 'done';
      row.ms = now - (row.since ?? now);
    }
  }
  const next = fresh.find((row) => row.step === step) as BaselineStepRow;
  next.state = 'now';
  next.since = now;
  next.ms = null;
  host.stepRows.set(project, fresh);
  host.deps.core.emit({ table: 'baselines', op: 'update', id: project });
}

/** The step under way ends: done, or bad (what failed), with its time. Kept with the project's state, so its steps are said after this Relay restarts. */
export function stepEnded(host: NewCoreHost, project: string, how: 'done' | 'bad', line?: string | null): void {
  const rows = host.stepRows.get(project);
  const row = rows?.find((one) => one.state === 'now');
  if (row) {
    row.state = how;
    row.ms = Date.now() - (row.since ?? Date.now());
    if (line !== undefined) {
      row.line = line;
    }
  }
  if (rows) {
    host.deps.state.set(STEPS + project, rows.map((one) => ({ ...one })));
  }
}

/** The latest line of what the step under way printed: said at most twice a second. */
export function stepLine(host: NewCoreHost, project: string, text: string): void {
  const row = host.stepRows.get(project)?.find((one) => one.state === 'now');
  const line = text.split(/\r?\n|\r/).map((one) => one.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()).filter(Boolean).at(-1);
  if (!row || !line) {
    return;
  }
  row.line = line.slice(0, 240);
  if (Date.now() - (host.lineSaid.get(project) ?? 0) > 500) {
    host.lineSaid.set(project, Date.now());
    host.deps.core.emit({ table: 'baselines', op: 'update', id: project });
  }
}

export async function baselineNow(host: NewCoreHost, project: string, only?: Recipe): Promise<Baseline> {
  // (said again each minute while it runs, so "2 min so far" is never a minute old)
  const tick = setInterval(() => host.deps.core.emit({ table: 'baselines', op: 'update', id: project }), 60_000);
  tick.unref?.();
  try {
    return await baselineRun(host, project, only);
  } finally {
    clearInterval(tick);
    host.doing.delete(project);
    host.stepRows.delete(project);
  }
}

/** With `only`: that recipe alone is tried, and no agent is asked (`saveRecipe`). */
export async function baselineRun(host: NewCoreHost, project: string, only?: Recipe): Promise<Baseline> {
  const { core, git, log } = host.deps;
  const began = Date.now();
  core.transaction(() => {
    core.run(`INSERT INTO baselines (project, state, running_since) VALUES (?, 'none', ?) ON CONFLICT(project) DO UPDATE SET running_since = excluded.running_since`, project, core.clock.now());
    core.emit({ table: 'baselines', op: 'update', id: project });
  });
  log.info('baseline.started', { project });
  const before = baselineOf(host, project);
  const inputs = recipeInputs(project);
  const main = await host.mainOf(project);
  const head = main ? (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim() : '';
  const fail = (missing: string[], recipe: Recipe | null = null, tail: string | null = null, hooks: string[] = []): Baseline => {
    stepEnded(host, project, 'bad');
    save(host, project, { state: 'failed', recipe, inputs, commit: head ? head.slice(0, 7) : null, tookMs: Date.now() - began, tail, missing, hooks });
    log.info('baseline.finished', { project, state: host.stopped ? 'cut_short' : 'failed' });
    return baselineOf(host, project) as Baseline;
  };
  if (!head || !host.deps.home) {
    return fail([!main ? 'The folder is not in git with a branch checked out: Relay builds each slice in a copy made with git.' : 'The project has no commit yet: commit its files once, so copies can be made of them.']);
  }
  const hooks = await hooksOf(git, project);
  const copy = path.join(path.dirname(mergeCopyPath(host.deps.home, project)), 'baseline');
  try {
    const manifests = await recipeFromManifests(git, project);
    // (a recipe an agent worked out before is tried first, with what a copy is given brought up to date: the project's
    // own files did not pass then; one the agent in charge set is tried first as it was set)
    const kept = before?.recipe?.source === 'agent' ? { ...before.recipe, copy: manifests.copy, ports: manifests.ports, data: manifests.data } : before?.recipe?.source === 'set' ? ruled(project, before.recipe) : undefined;
    let failed: Tried & { ok: false } | undefined;
    let last: Recipe = only ?? manifests;
    for (const recipe of only ? [only] : [...(kept ? [kept] : []), manifests]) {
      const tried = await tryRecipe(host, project, head, copy, recipe);
      if (tried.ok) {
        return passed(host, project, recipe, tried.state, inputs, head, began, hooks);
      }
      failed = tried;
      last = recipe;
      // (an explicitly saved recipe whose install passed and whose tests ran and failed reports main's test failure at once, without falling back to manifests or asking Lead)
      if (recipe.source === 'set' && tried.testsFailed) {
        return fail([tried.missing], recipe, tried.output.slice(-4000), hooks);
      }
    }
    // An agent works it out in the copy (left as the failed try left it), and Relay runs what it reports
    const reply = host.stopped || only ? undefined : await host.deps.ask?.(copy, recipeAsk(manifests, failed ? { command: failed.command, output: failed.output } : undefined)).catch(() => undefined);
    const said = reply ? recipeFoundIn(reply, manifests) : undefined;
    // (a project whose own files name a test command is not made a project with no tests on an agent's word)
    const found = said && !(manifests.test && !said.test) ? said : undefined;
    if (found) {
      const tried = await tryRecipe(host, project, head, copy, found);
      if (tried.ok) {
        return passed(host, project, found, tried.state, inputs, head, began, hooks);
      }
      failed = tried;
      last = found;
    }
    return fail(failed ? [failed.missing] : ['Relay could not install and test it.'], last, failed?.output.slice(-4000) ?? null, hooks);
  } catch (error) {
    log.warn('baseline.error', { project, message: error instanceof Error ? error.message : String(error) });
    return fail(['Relay could not make a copy of the project to install and test it in.'], null, null, hooks);
  } finally {
    await removeCopy(host, project, copy);
  }
}

export function passed(host: NewCoreHost, project: string, recipe: Recipe, state: 'passed' | 'no_tests', inputs: string, head: string, began: number, hooks: string[]): Baseline {
  stepEnded(host, project, 'done');
  save(host, project,{ state, recipe, inputs, commit: head.slice(0, 7), tookMs: Date.now() - began, tail: null, missing: [], hooks });
  host.deps.log.info('baseline.finished', { project, state, source: recipe.source, install: recipe.install.length });
  // (proven buildable: a spare copy is made ready, so the first build takes it at once)
  host.spare(project);
  return baselineOf(host, project) as Baseline;
}

export async function removeCopy(host: NewCoreHost, project: string, copy: string): Promise<void> {
  await host.containersDown(copy);
  await host.deps.git.run(project, ['worktree', 'remove', '--force', copy]);
  await removeTree(copy).catch(() => undefined);
  await host.deps.git.run(project, ['worktree', 'prune']);
  host.ports.delete(copy);
  host.deps.changes.forget(copy);
}

/** One recipe, run in a fresh copy of the project's main commit: installed, then tested. */
export async function tryRecipe(host: NewCoreHost, project: string, head: string, copy: string, recipe: Recipe): Promise<Tried> {
  const { git } = host.deps;
  const disk = checkDiskSpace(copy, MIN_BUILD_FREE_BYTES, 'build');
  if (!disk.ok) {
    host.deps.log.warn('baseline.low_disk', { project, freeBytes: disk.freeBytes, minBytes: disk.minBytes });
    return { ok: false, command: 'disk', output: disk.message, missing: disk.message };
  }
  at(host, project, 'copy');
  await removeCopy(host, project, copy);
  await fs.promises.mkdir(path.dirname(copy), { recursive: true });
  const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', copy, head], { timeoutMs: 10 * 60_000 });
  if (added.code !== 0) {
    throw new Error('the baseline copy could not be made');
  }
  at(host, project, 'give');
  host.outputOf.set(copy, (text) => stepLine(host, project, text));
  const failed = await host.prepare(project, copy, recipe, undefined, (step) => at(host, project, step)).finally(() => host.outputOf.delete(copy));
  if (failed) {
    return failed;
  }
  if (!recipe.test) {
    return { ok: true, state: 'no_tests' };
  }
  at(host, project, 'test');
  const env = await host.envFor(copy, project, recipe);
  const command = recipe.test;
  // (in a test slot, as every run of the tests Relay makes: while it waits, its step's line says for what)
  const release = await host.deps.testSlots?.take(`the baseline of ${path.basename(project)}`, (behind) => stepLine(host, project, `waiting for ${behind} to finish`));
  const tested = await host.deps.commands.run({ cwd: copy, command, env, timeoutMs: 30 * 60_000, onOutput: (text) => stepLine(host, project, text) }).finally(() => release?.());
  if (tested.code === 0) {
    return { ok: true, state: 'passed' };
  }
  const notStarted = couldNotStart(tested.code, tested.tail);
  const why = notStarted ? 'could not start on this computer' : tested.timedOut ? 'did not finish in 30 minutes' : `ended with exit code ${tested.code ?? 'none'} on the project as it is, before any slice`;
  return { ok: false, command: recipe.test, output: tested.tail, missing: `Its tests do not pass in a fresh copy: \`${recipe.test}\` ${why}.`, testsFailed: !notStarted && !tested.timedOut && tested.code !== null };
}
