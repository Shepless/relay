import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAIN_TARGET, runRecipeSchema, type ProductView, type RefreshRule, type RunRecipe } from '../../shared/contracts/product';
import { recipeBackNote } from '../../shared/runStart';
import { composeCommand, composeConfig, splitTop } from './startSteps';
import { recordsRoot } from '../records';
import { COMPOSE, type ProductRunsHost } from './productTypes';
import { recipeProblem } from './productRecipeRules';
import { composeOf, lastLine, namedFiles, writeRecipe } from './productCompose';

/** The project's run recipe, or why there is none to use. */
export function recipe(host: ProductRunsHost, project: string): { recipe: RunRecipe | null; problem: string | null } {
  const file = path.join(recordsRoot(project), 'run.json');
  if (!fs.existsSync(file)) {
    return { recipe: null, problem: null };
  }
  try {
    const parsed = runRecipeSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? { recipe: parsed.data, problem: null } : { recipe: null, problem: '.relay/run.json does not say how to start and stop the product (it needs "start" and "stop").' };
  } catch {
    return { recipe: null, problem: '.relay/run.json cannot be read.' };
  }
}

/**
 * Validates a run recipe without writing it: THE single source of truth used by `saveRecipe` and project-adding
 * discovery (`src/plan/adding.ts`). Each command is checked without running it (`docker compose config -q` for
 * Compose commands; file existence for other commands).
 */
export async function checkRecipe(host: ProductRunsHost, project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh'; recipe?: RunRecipe }> {
  const parsed = runRecipeSchema.safeParse(given);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return { problem: field === 'start' || field === 'stop' ? `It needs a ${field} command.` : 'That is not a recipe Relay can use.', ...(field === 'start' || field === 'stop' ? { field } : {}) };
  }
  const recipe = parsed.data;
  const typed = recipeProblem(recipe);
  if (typed) {
    return typed;
  }
  const asked = new Set<string>();
  for (const field of ['start', 'stop', 'backup', 'restore'] as const) {
    const command = recipe[field];
    if (!command) {
      continue;
    }
    const problem = await commandProblem(host, project, command, asked);
    if (problem) {
      return { problem, field };
    }
  }
  const refresh = recipe.refresh ? await refreshProblem(host, project, recipe, recipe.refresh, asked) : null;
  if (refresh) {
    return { problem: refresh, field: 'refresh' };
  }
  return { problem: null, recipe };
}

/**
 * Saves how the project's product runs, after checking it: THE one way a recipe is changed, by the owner on Run ›
 * How it runs, and by Lead (`run_recipe_save`). Each command is checked without running it (`checkRecipe`).
 * The recipe it replaces is kept (`run.previous.json`), so it can be put back (`putBackRecipe`). Refused: why, in
 * one line, and which field it is about.
 */
export async function saveRecipe(host: ProductRunsHost, project: string, given: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh' }> {
  const checked = await host.checkRecipe(project, given);
  if (checked.problem || !checked.recipe) {
    return { problem: checked.problem ?? 'That is not a recipe Relay can use.', ...(checked.field ? { field: checked.field } : {}) };
  }
  const recipe = checked.recipe;
  const before = host.recipe(project).recipe;
  // (the names of the old start's steps belong to its parts: kept only while the start command is the same)
  const saved: RunRecipe = before && before.start !== recipe.start && recipe.steps === before.steps ? { ...recipe, steps: undefined } : recipe;
  if (before) {
    writeRecipe(path.join(recordsRoot(project), 'run.previous.json'), before);
  }
  writeRecipe(path.join(recordsRoot(project), 'run.json'), saved);
  host.configs.delete(project);
  host.deps.log.info('product.recipe_saved', { compose: COMPOSE.test(saved.start) });
  host.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
  return { problem: null };
}

/** Puts back the recipe a save replaced. False when there is none to put back. */
export function putBackRecipe(host: ProductRunsHost, project: string): boolean {
  const dir = recordsRoot(project);
  const previous = path.join(dir, 'run.previous.json');
  if (!fs.existsSync(previous)) {
    return false;
  }
  fs.copyFileSync(previous, path.join(dir, 'run.json'));
  fs.rmSync(previous, { force: true });
  host.configs.delete(project);
  host.deps.log.info('product.recipe_put_back', {});
  host.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
  return true;
}

/**
 * "Restart it with the new command", after a save: started again from the project; when that start fails, the recipe
 * it replaced is put back, and the failure box says so (`start.note`).
 */
export async function startNew(host: ProductRunsHost, project: string): Promise<ProductView> {
  const view = await host.start(project, MAIN_TARGET);
  if (view.run?.state === 'failed' && host.putBackRecipe(project)) {
    const row = host.row(project);
    if (row?.start) {
      host.save(project, { target: row.target, folder: row.folder, state: row.state, url: row.url, reason: row.reason, log: row.log, copied: row.copied }, { start: { ...row.start, note: recipeBackNote } });
    }
    return host.view(project);
  }
  return view;
}

/**
 * Why a command of a recipe cannot be used, checked without running it; null when it can. Each part of it (`a && b`):
 * the files it names must be in the project (a Docker Compose call's `-f`, `--file` and `--env-file`; any other
 * command's script or path, `namedFiles`); then a Docker Compose call must be accepted by `docker compose config -q`,
 * under its own `-f` and `-p` (read only: it starts, stops and changes nothing), each asked once.
 */
export async function commandProblem(host: ProductRunsHost, project: string, command: string, asked = new Set<string>()): Promise<string | null> {
  for (const part of splitTop(command)) {
    const compose = composeOf(part);
    const missing = (compose ? compose.files : namedFiles(part)).find((file) => !fs.existsSync(path.resolve(project, file)));
    if (missing) {
      return `It names ${missing}, which is not in the project.`;
    }
    const check = compose ? `${composeCommand(part)} config -q` : undefined;
    if (check && !asked.has(check)) {
      asked.add(check);
      const checked = await host.deps.commands.run({ cwd: project, command: check, timeoutMs: 30_000, tailChars: 4000 });
      if (checked.code !== 0) {
        return `Docker Compose cannot read it: ${lastLine(checked.tail) || `exit code ${checked.code ?? 'none'}`}.`;
      }
    }
  }
  return null;
}

/**
 * Why the rules of what is done after a merge (`refresh`) cannot be used; null when they can. Each rule says when, by
 * at least one path, and does one thing: a command (checked as any command of a recipe is, `commandProblem`: the
 * files it names are in the project), or a restart of services, each named by the product's Docker Compose config
 * (read only, `config --format json`), or of the whole product.
 */
export async function refreshProblem(host: ProductRunsHost, project: string, recipe: RunRecipe, rules: RefreshRule[], asked: Set<string>): Promise<string | null> {
  let services: string[] | undefined;
  for (const [index, rule] of rules.entries()) {
    const which = rules.length > 1 ? `Rule ${index + 1} of "After a merge"` : 'The rule of "After a merge"';
    const when = Array.isArray(rule.when) ? rule.when : [rule.when];
    if (!when.some((glob) => glob.trim())) {
      return `${which} does not say which changed files it is for.`;
    }
    if (!!rule.run === !!rule.restart) {
      return `${which} must do one thing: run a command, or restart services, or restart all.`;
    }
    if (rule.run) {
      if (/[\r\n]/.test(rule.run)) {
        return `${which} runs one line: join commands with &&.`;
      }
      const problem = await commandProblem(host, project, rule.run, asked);
      if (problem) {
        return `${which}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`;
      }
      continue;
    }
    if (rule.restart === 'all') {
      continue;
    }
    const compose = composeCommand(recipe.start);
    if (!compose) {
      return `${which} restarts services, but the product is not run with Docker Compose: restart all instead.`;
    }
    if (!services) {
      const read = await host.deps.commands.run({ cwd: project, command: `${compose} config --format json`, timeoutMs: 30_000, tailChars: 500_000 });
      services = read.code === 0 ? (composeConfig(read.tail) ?? []).map((service) => service.name) : [];
      if (read.code !== 0) {
        return `Docker Compose cannot read the product's services: ${lastLine(read.tail) || `exit code ${read.code ?? 'none'}`}.`;
      }
    }
    const unknown = (rule.restart ?? []).find((name) => !(services as string[]).includes(name));
    if (unknown) {
      return `${which} restarts ${unknown}, which is not a service of the product (it has ${(services.length ? services : ['none']).join(', ')}).`;
    }
  }
  return null;
}

/**
 * Marks the recipe as one Relay guessed (adding a project, add-project.html), or no longer: its first Run proves it,
 * and one that fails says so on the Run page and has Lead correct it. Kept beside it in `run.json` as `guessed`.
 */
export function markGuessed(host: ProductRunsHost, project: string, on: boolean): void {
  const file = path.join(recordsRoot(project), 'run.json');
  try {
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (on) {
      kept.guessed = true;
    } else {
      delete kept.guessed;
    }
    fs.writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`);
  } catch {
    // (no recipe: nothing to mark)
  }
}

/** Whether the recipe is one Relay guessed and no Run has proved yet. */
export function guessed(host: ProductRunsHost, project: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(path.join(recordsRoot(project), 'run.json'), 'utf8')) as { guessed?: unknown }).guessed === true;
  } catch {
    return false;
  }
}
