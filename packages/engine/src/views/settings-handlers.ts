// The project's settings procedures (house rules, the project check, the release recipe and release settings, pull
// requests, probed through `git/github`) and the `baseline` view, each answered from the one `project_settings` row or the newest `baselines` row:
// every read is one primary-key lookup, whatever the project's size. `pipeline.tests` `run` runs the check through `pipeline/project-check`.
import { RPC_CATALOG, type DeploymentTarget, type RpcHandlerMap, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { probeGitHub, refused, runCommand, type RunCommand } from '../git/github';
import { deploymentFromRecipe, ProjectIntegrationsStore } from '../integrations/registry';
import { detectReleaseRecipe, normalizeImage, normalizeRegistry } from '../release/detect';
import type { Leased } from '../pipeline/containment';
import { detectCheckCommand } from '../pipeline/detect-check';
import { checkCommand, checkRepository, type CheckBlobs } from '../pipeline/project-check';
import type { ViewSource } from './hub';
import { resultOf } from './project-handlers';

type Baseline = RpcOutput<'pipeline.baseline'>;
type Recipe = RpcOutput<'release.recipe'>['recipe'];
type ReleaseSettings = RpcOutput<'release.settings'>['settings'];

/** The house rules a repository carries itself, read (never written) while the owner has set none. */
const RULES_FILE = join('.relay', 'rules.md');

const SETTING = {
  /** The rules and when they were last imported from v2 (`import:v2`), in one statement. */
  rules: `SELECT house_rules AS value, (SELECT CAST(value AS INTEGER) FROM standing_consents WHERE key = 'import:v2') AS importedAt
    FROM project_settings WHERE id = 1`,
  check: 'SELECT check_command AS value FROM project_settings WHERE id = 1',
  recipe: 'SELECT release_target AS value FROM project_settings WHERE id = 1',
  release: 'SELECT release_by_itself AS byItself, merge_pull_requests AS pullRequests FROM project_settings WHERE id = 1',
} as const;
/** Both release settings in one statement; a setting left out keeps its value. */
const SET_RELEASE = `UPDATE project_settings SET release_by_itself = coalesce(?, release_by_itself),
  merge_pull_requests = coalesce(?, merge_pull_requests) WHERE id = 1`;
/** The newest baseline, through the primary key read backwards. */
const BASELINE = 'SELECT outcome, created_at AS checkedAt FROM baselines ORDER BY id DESC LIMIT 1';

type SettingsProcedures = Pick<RpcHandlerMap,
  'roadmap.rules' | 'pipeline.tests' | 'release.recipe' | 'integrations.bindings' | 'release.settings' | 'release.pullRequests'>;

/**
 * The settings procedures. `repoDir`: the project's repository, where its own rules file, a release's Dockerfile and
 * its GitHub remote are; without it, none of those can be found. `check`: where a run of the project check keeps its
 * output, what stops it (the session's drain), the clock its outcome is kept by, and the `test` lease it runs under
 * (contained by the lease's budget); without it, the check cannot run.
 */
export function settingsHandlers(conn: SqlConnection, repoDir: string | undefined, run: RunCommand = runCommand,
  check?: { readonly blobs: CheckBlobs; readonly signal?: AbortSignal; readonly now?: () => number; readonly lease?: Leased },
  env: Readonly<Record<string, string | undefined>> = process.env): SettingsProcedures {
  const read = (sql: string): string | null => (conn.prepare(sql).get() as { value: string | null }).value;
  const write = (column: 'house_rules' | 'check_command' | 'release_target', value: string | null): void => {
    conn.prepare(`UPDATE project_settings SET ${column} = ? WHERE id = 1`).run(value);
  };
  const pullRequests = (): Promise<RpcOutput<'release.pullRequests'>> =>
    repoDir === undefined ? Promise.resolve(refused('This engine was not told where the repository is')) : probeGitHub(repoDir, run);
  const releaseSettings = (): ReleaseSettings => {
    const row = conn.prepare(SETTING.release).get() as { byItself: number; pullRequests: number };
    return { byItself: row.byItself === 1, pullRequests: row.pullRequests === 1 };
  };
  return {
    'roadmap.rules': (input) => {
      if (input.op === 'set') write('house_rules', input.content);
      const rules = conn.prepare(SETTING.rules).get() as { value: string | null; importedAt: number | null };
      const imported = rules.importedAt === null ? {} : { importedFromV2At: rules.importedAt };
      return Promise.resolve({ content: rules.value ?? repositoryRules(repoDir), ...imported });
    },
    'pipeline.tests': async (input) => {
      if (input.op === 'set') write('check_command', input.command);
      if (input.op === 'run') {
        if (repoDir === undefined) throw new Error('This engine was not told where the repository is, so the check cannot run');
        if (check === undefined) throw new Error('This engine was not told where to keep the check\'s output, so the check cannot run');
        const command = checkCommand(conn);
        if (command === null) throw new Error('The project has no check command: set one in Project settings');
        await checkRepository(conn, repoDir, command, check);
      }
      const detectedCommand = repoDir === undefined ? undefined : detectCheckCommand(repoDir);
      return { command: read(SETTING.check), standing: readBaseline(conn).standing, ...(detectedCommand === undefined ? {} : { detectedCommand }) };
    },
    'release.recipe': async (input) => {
      if (input.op === 'save') {
        const recipe = validRecipe(input.recipe, repoDir);
        const target = JSON.stringify(recipe);
        // `release_target` stays the source `get` reads until `integrations.bindings` replaces this procedure.
        conn.transaction(() => {
          write('release_target', target);
          new ProjectIntegrationsStore(conn).saveDeployment(deploymentFromRecipe(recipe), (check?.now ?? Date.now)());
        });
        return { recipe, source: 'saved', problem: recipeProblem(recipe, repoDir) };
      }
      // A saved recipe (`{"kind":"none"}` too) is one primary-key read; only a project that never saved one is looked at.
      const stored = read(SETTING.recipe);
      if (stored !== null) {
        const { recipe, problem } = parseRecipe(stored);
        return { recipe, source: 'saved', problem: problem ?? recipeProblem(recipe, repoDir) };
      }
      const recipe: Recipe = repoDir === undefined ? { kind: 'none' } : await detectReleaseRecipe(repoDir, env);
      return { recipe, source: 'detected', problem: recipeProblem(recipe, repoDir) };
    },
    'integrations.bindings': async (input) => {
      const store = new ProjectIntegrationsStore(conn);
      if (input.op === 'save') {
        const { area, integrationKey, dockerfile, context } = input.binding;
        if (area === 'deployment' && integrationKey !== 'relay') checkBuildPaths(repoDir, { dockerfile, context });
        conn.transaction(() => store.saveBinding(input.binding, (check?.now ?? Date.now)()));
      } else if (input.op === 'reset') {
        conn.transaction(() => store.reset(input.area));
      }
      const { target, source } = await store.getDeployment(repoDir, env);
      return {
        work: store.areaBinding('work'), deployment: { target, source, problem: deploymentProblem(target, repoDir) },
        preview: store.areaBinding('preview'), events: store.areaBinding('events'),
      };
    },
    'release.settings': async (input) => {
      if (input.op === 'set') {
        const { byItself, pullRequests: viaPullRequests } = input.changes;
        if (viaPullRequests === true) {
          const standing = await pullRequests();
          if (!standing.canOpen) throw new Error(standing.reason ?? 'Pull requests cannot be opened');
        }
        const flag = (value: boolean | undefined): number | null => (value === undefined ? null : Number(value));
        conn.prepare(SET_RELEASE).run(flag(byItself), flag(viaPullRequests));
      }
      return { settings: releaseSettings() };
    },
    'release.pullRequests': () => pullRequests(),
  };
}

/** The `baseline` view (what `pipeline.baseline` answers): the newest baseline's standing, re-read when one is written. */
export function baselineSource(conn: Pick<SqlConnection, 'prepare'>): ViewSource<Baseline> {
  return {
    tables: new Set(['baselines']),
    load: () => readBaseline(conn),
    update: (current) => {
      const next = readBaseline(conn);
      return next.standing === current.standing && next.checkedAt === current.checkedAt ? current : next;
    },
  };
}

function readBaseline(conn: Pick<SqlConnection, 'prepare'>): Baseline {
  const row = conn.prepare(BASELINE).get() as { outcome: string; checkedAt: number } | undefined;
  if (!row) return { standing: 'unknown', checkedAt: null };
  return { standing: standingOf(row.outcome), checkedAt: row.checkedAt };
}

/** A baseline's recorded outcome as the standing the owner sees. */
const STANDING = { passed: 'passing', failed: 'failing', unknown: 'unknown' } as const;
const standingOf = (outcome: string): Baseline['standing'] => STANDING[resultOf(outcome)];

/** The repository's own `.relay/rules.md`, or nothing when it has none. */
function repositoryRules(repoDir: string | undefined): string {
  if (repoDir === undefined) return '';
  const file = join(repoDir, RULES_FILE);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

const recipeSchema = RPC_CATALOG['release.recipe'].output;

/**
 * The stored recipe: a typed recipe as JSON (`{"kind":"none"}` when the owner said not to release), a bare kind
 * (`none`, `tag`) or a plain command as an earlier setting kept it. Stored JSON that is not a recipe is never run as a
 * command: it reads as no recipe, with the `problem` that says so, so the owner sees it and replaces it.
 */
function parseRecipe(stored: string): { recipe: Recipe; problem?: string } {
  if (stored === '' || stored === 'none') return { recipe: { kind: 'none' } };
  if (stored === 'tag') return { recipe: { kind: 'tag' } };
  if (!stored.startsWith('{')) return { recipe: { kind: 'command', command: stored } };
  try {
    return { recipe: recipeSchema.parse({ recipe: JSON.parse(stored) }).recipe };
  } catch {
    return { recipe: { kind: 'none' }, problem: `The stored release recipe is not one Relay can read: ${stored}` };
  }
}

/** What went wrong in `check`, as the owner reads it, or null when it passes. */
function problemOf(check: () => void): string | null {
  try {
    check();
    return null;
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure);
  }
}

/** Why a registry recipe's Dockerfile or build context cannot be used from the repository as it stands, or null. */
function recipeProblem(recipe: Recipe, repoDir: string | undefined): string | null {
  if (recipe.kind !== 'registry' || repoDir === undefined) return null;
  return problemOf(() => validRecipe(recipe, repoDir));
}

/** Why a registry deployment's Dockerfile or build context cannot be used from the repository as it stands, or null. */
function deploymentProblem(target: DeploymentTarget, repoDir: string | undefined): string | null {
  if (!('registry' in target) || repoDir === undefined) return null;
  return problemOf(() => checkBuildPaths(repoDir, target));
}

/** A Dockerfile must be a file and a build context a folder, both inside the repository. */
function checkBuildPaths(repoDir: string | undefined, { dockerfile, context }: { readonly dockerfile?: string | undefined; readonly context?: string | undefined }): void {
  if (dockerfile !== undefined) checkInside(repoDir, dockerfile, 'file', 'Dockerfile');
  if (context !== undefined) checkInside(repoDir, context, 'folder', 'build context');
}

/**
 * The recipe as it is saved: a registry recipe's registry normalized to `host[:port]` and its image to a repository
 * path, its Dockerfile a file and its build context a folder inside the repository, wherever their links lead.
 */
function validRecipe(recipe: Recipe, repoDir: string | undefined): Recipe {
  if (recipe.kind !== 'registry') return recipe;
  const { dockerfile, context } = recipe;
  checkBuildPaths(repoDir, { dockerfile, context });
  return {
    kind: 'registry', registry: normalizeRegistry(recipe.registry), image: normalizeImage(recipe.image),
    ...(dockerfile === undefined ? {} : { dockerfile }), ...(context === undefined ? {} : { context }),
  };
}

/** `path` must be a relative `kind` inside the repository, wherever its links lead. */
function checkInside(repoDir: string | undefined, path: string, kind: 'file' | 'folder', what: string): void {
  if (repoDir === undefined) throw new Error(`This engine was not told where the repository is, so the ${what} cannot be checked`);
  if (isAbsolute(path)) throw new Error(`The ${what} ${path} is not inside the repository`);
  const full = resolve(repoDir, path);
  const stat = statSync(full, { throwIfNoEntry: false });
  if ((kind === 'file' ? stat?.isFile() : stat?.isDirectory()) !== true) throw new Error(`The repository has no ${kind} ${path}`);
  const inside = relative(realpathSync(repoDir), realpathSync(full));
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`The ${what} ${path} is not inside the repository`);
}
