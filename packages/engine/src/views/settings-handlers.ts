// The project's settings procedures (house rules, the project check, the deployment binding and release settings, pull
// requests, probed through `git/github`, and the files' auto-clean window) and the `baseline` view, each answered from the one `project_settings` row or the newest `baselines` row:
// every read is one primary-key lookup, whatever the project's size. `pipeline.tests` `run` runs the check through `pipeline/project-check`.
import type { DeploymentTarget, RpcHandlerMap, RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { probeGitHub, refused, runCommand, type RunCommand } from '../git/github';
import { retentionDaysOf } from '../files/store';
import { ProjectIntegrationsStore } from '../integrations/registry';
import type { Leased } from '../pipeline/containment';
import { detectCheckCommand } from '../pipeline/detect-check';
import { checkCommand, checkRepository, type CheckBlobs } from '../pipeline/project-check';
import type { ViewSource } from './hub';
import { resultOf } from './project-handlers';

type Baseline = RpcOutput<'pipeline.baseline'>;
type ReleaseSettings = RpcOutput<'release.settings'>['settings'];

/** The house rules a repository carries itself, read (never written) while the owner has set none. */
const RULES_FILE = join('.relay', 'rules.md');

const SETTING = {
  /** The rules and when they were last imported from v2 (`import:v2`), in one statement. */
  rules: `SELECT house_rules AS value, (SELECT CAST(value AS INTEGER) FROM standing_consents WHERE key = 'import:v2') AS importedAt
    FROM project_settings WHERE id = 1`,
  check: 'SELECT check_command AS value FROM project_settings WHERE id = 1',
  release: 'SELECT release_by_itself AS byItself, merge_pull_requests AS pullRequests FROM project_settings WHERE id = 1',
} as const;
/** Both release settings in one statement; a setting left out keeps its value. */
const SET_RELEASE = `UPDATE project_settings SET release_by_itself = coalesce(?, release_by_itself),
  merge_pull_requests = coalesce(?, merge_pull_requests) WHERE id = 1`;
/** The newest baseline, through the primary key read backwards. */
const BASELINE = 'SELECT outcome, created_at AS checkedAt FROM baselines ORDER BY id DESC LIMIT 1';

type SettingsProcedures = Pick<RpcHandlerMap,
  'roadmap.rules' | 'pipeline.tests' | 'integrations.bindings' | 'release.settings' | 'release.pullRequests' | 'files.settings'>;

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
  const write = (column: 'house_rules' | 'check_command', value: string | null): void => {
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
        deployment: { target, source, problem: deploymentProblem(target, repoDir) },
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
    'files.settings': (input) => {
      if (input.op === 'set') {
        const { retentionDays } = input;
        if (retentionDays !== null && retentionDays < 1) throw new Error('The auto-clean window is a whole number of days of at least 1, or off');
        conn.transaction(() => (conn.prepare('UPDATE project_settings SET file_retention_days = ? WHERE id = 1').run(retentionDays), conn.changed('project_settings', 1)));
      }
      return Promise.resolve({ retentionDays: retentionDaysOf(conn) });
    },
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

/** What went wrong in `check`, as the owner reads it, or null when it passes. */
function problemOf(check: () => void): string | null {
  try {
    check();
    return null;
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure);
  }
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
