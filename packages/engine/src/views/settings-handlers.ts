// The project's settings procedures (house rules, the project check and whether its folders run side by side, the deployment binding, the delivery and release settings, pull
// requests, probed through `git/github`, and the files' auto-clean window) and the `baseline` view, each answered from the one `project_settings` row or the newest `baselines` row:
// every read is one primary-key lookup, whatever the project's size. `pipeline.tests` `run` runs the check through `pipeline/project-check`.
import { normalizeProjectChecks, type CompanionImage, type DeploymentTarget, type DetectedCompanion, type ProjectCheck, type RpcHandlerMap, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { readProjectChecks, readsLegacyRelay, writeProjectChecks, type SqlConnection } from '@relay-v3/storage';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeGitHub, refused, repoOf, runCommand, type RunCommand } from '../git/github';
import { syncOpenPrStates, type MergedPullRequests } from '../git/milestone-branch';
import { checkoutMismatch, validateTargetBranch } from '../git/target-branch';
import type { Worktrees } from '../git/worktrees';
import { retentionDaysOf } from '../files/store';
import { ProjectIntegrationsStore, UnreadableTargetError } from '../integrations/registry';
import { detectCompanionCandidates } from '../release/detect-companions';
import { checkInside } from '../release/detect';
import type { Leased } from '../pipeline/containment';
import { environmentStatus, type Machine } from '../pipeline/machine-need';
import { detectProjectChecks } from '../pipeline/detect-check';
import { resolveCheckCwd } from '../execution/check-execution';
import { readSandbox, setSandbox } from '../pipeline/sandbox-setting';
import { checkCommand, checkRepository, type CheckPlacement, readParallelChecks, setParallelChecks, standaloneBox, standaloneToolsEnv, type CheckBlobs } from '../pipeline/project-check';
import type { ViewSource } from './hub';
import { resultOf } from './project-handlers';

type Baseline = RpcOutput<'pipeline.baseline'>;
type ReleaseSettings = RpcOutput<'release.settings'>['settings'];
type ReleaseChanges = Extract<RpcInput<'release.settings'>, { op: 'set' }>['changes'];
type DeliveryStatus = NonNullable<RpcOutput<'release.settings'>['status']>;
type PullRequests = RpcOutput<'release.pullRequests'>;

/** The house rules a repository carries itself, read (never written) while the owner has set none and keeps legacy `.relay/` files. */
const RULES_FILE = join('.relay', 'rules.md');

const SETTING = {
  /** The rules and when they were last imported from v2 (`import:v2`), in one statement. */
  rules: `SELECT house_rules AS value, (SELECT CAST(value AS INTEGER) FROM standing_consents WHERE key = 'import:v2') AS importedAt
    FROM project_settings WHERE id = 1`,
  release: `SELECT target_branch AS targetBranch, delivery_mode AS deliveryMode, pr_merge_mode AS prMergeMode,
    milestone_merge_mode AS milestoneMergeMode, release_policy AS releasePolicy, auto_push AS autoPush FROM project_settings WHERE id = 1`,
  /** A slice in the merge queue is landing on the branch the target names now. */
  merging: 'SELECT EXISTS (SELECT 1 FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL) AS busy',
} as const;
/**
 * The six delivery and release settings in one statement, a setting left out keeping its value; the two older columns
 * (`release_by_itself`, `merge_pull_requests`) are then re-derived from the policy and the mode, so they never disagree.
 */
const SET_RELEASE = `UPDATE project_settings SET target_branch = coalesce(?, target_branch), delivery_mode = coalesce(?, delivery_mode),
  pr_merge_mode = coalesce(?, pr_merge_mode), milestone_merge_mode = coalesce(?, milestone_merge_mode),
  release_policy = coalesce(?, release_policy), auto_push = coalesce(?, auto_push) WHERE id = 1`;
const SYNC_LEGACY = `UPDATE project_settings SET release_by_itself = release_policy = 'auto_on_milestone',
  merge_pull_requests = delivery_mode = 'pull_request' WHERE id = 1`;
/** The newest baseline, through the primary key read backwards. */
const BASELINE = 'SELECT outcome, created_at AS checkedAt FROM baselines ORDER BY id DESC LIMIT 1';

type SettingsProcedures = Pick<RpcHandlerMap,
  'roadmap.rules' | 'pipeline.tests' | 'integrations.bindings' | 'release.settings' | 'release.pullRequests' | 'files.settings'>;

/**
 * The settings procedures. `repoDir`: the project's repository, where its own rules file, a release's Dockerfile and
 * its GitHub remote are; without it, none of those can be found. `check`: where a run of the project check keeps its
 * output, what stops it (the session's drain), the clock its outcome is kept by, and the `test` lease it runs under
 * (contained by the lease's budget); without it, the check cannot run. `worktrees`: with them, reading the pull requests
 * also settles the open ones GitHub has merged or closed (telling `onMerged` which merged) and fast-forwards the local target.
 * `machines`: the computers connected now; with them, `pipeline.tests` `get` reports where the project's tools file says it runs.
 */
export function settingsHandlers(conn: SqlConnection, repoDir: string | undefined, run: RunCommand = runCommand,
  check?: { readonly blobs: CheckBlobs; readonly signal?: AbortSignal; readonly now?: () => number; readonly lease?: Leased; readonly placement?: CheckPlacement },
  env: Readonly<Record<string, string | undefined>> = process.env, worktrees?: Worktrees, onMerged?: (merged: MergedPullRequests) => void,
  machines?: () => Promise<readonly Machine[]>): SettingsProcedures {
  const environmentOf = async () => (repoDir === undefined || machines === undefined ? undefined : environmentStatus(repoDir, machines));
  const writeRules = (value: string | null): void => {
    conn.prepare('UPDATE project_settings SET house_rules = ? WHERE id = 1').run(value);
  };
  const pullRequests = async (): Promise<PullRequests> => {
    if (repoDir === undefined) return refused('This engine was not told where the repository is');
    const standing = await probeGitHub(repoDir, run);
    if (!standing.canOpen || worktrees === undefined) return standing;
    const synced = await syncOpenPrStates({ conn, worktrees, run, now: check?.now ?? Date.now }, true);
    if (synced.ok) onMerged?.(synced.merged);
    const problem = synced.ok ? synced.waiting[0]?.reason : synced.reason;
    return problem === undefined ? standing : { ...standing, reason: problem };
  };
  /** The target branch cannot move under a slice in the merge queue: it lands on the branch the target names now. */
  const refuseWhileMerging = (): void => {
    if ((conn.prepare(SETTING.merging).get() as { busy: number }).busy === 1) throw new Error('A slice is being merged: change the target branch once it has landed');
  };
  const releaseSettings = (): ReleaseSettings => {
    const row = conn.prepare(SETTING.release).get() as {
      targetBranch: string | null; deliveryMode: 'direct' | 'pull_request' | 'milestone_branch'; prMergeMode: 'manual' | 'auto';
      milestoneMergeMode: 'direct' | 'pull_request'; releasePolicy: 'manual' | 'auto_on_milestone'; autoPush: number;
    };
    const { targetBranch, ...modes } = row;
    return {
      ...(targetBranch === null ? {} : { targetBranch }), ...modes, autoPush: row.autoPush === 1,
      byItself: row.releasePolicy === 'auto_on_milestone', pullRequests: row.deliveryMode === 'pull_request',
    };
  };
  /** Where the repository stands against the settings; none without a repository or a target branch. `probed`: GitHub's standing, when already read. */
  const deliveryStatus = async (targetBranch: string | undefined, probed?: PullRequests): Promise<DeliveryStatus | undefined> => {
    if (repoDir === undefined || targetBranch === undefined) return undefined;
    const github = probed ?? await probeGitHub(repoDir, run);
    const repo = github.canOpen ? await repoOf(repoDir, run) : null;
    return {
      ...(await checkoutMismatch(repoDir, targetBranch)),
      github: { connected: github.canOpen, repo: repo?.ok === true ? repo.value.repo : null, reason: github.reason },
    };
  };
  /**
   * Refuses a change that cannot be carried out, before any of it is kept. `mode`: the delivery mode the change leaves
   * set (null when it leaves the mode alone). Only probes GitHub, never settles its pull requests; returns what the
   * probe found, when it ran.
   */
  const checkRelease = async (changes: ReleaseChanges, mode: ReleaseSettings['deliveryMode'] | null): Promise<PullRequests | undefined> => {
    if (changes.targetBranch !== undefined) {
      if (repoDir === undefined) throw new Error('This engine was not told where the repository is, so the target branch cannot be checked');
      await validateTargetBranch(repoDir, changes.targetBranch);
      refuseWhileMerging();
    }
    if (mode !== 'pull_request' && changes.milestoneMergeMode !== 'pull_request') return undefined;
    const standing = repoDir === undefined ? refused('This engine was not told where the repository is') : await probeGitHub(repoDir, run);
    if (!standing.canOpen) throw new Error(standing.reason ?? 'Pull requests cannot be opened');
    return standing;
  };
  /** Runs the project's check on the repository now, refusing when the engine lacks what it needs. */
  const runProjectCheck = async (): Promise<void> => {
    if (repoDir === undefined) throw new Error('This engine was not told where the repository is, so the check cannot run');
    if (check === undefined) throw new Error('This engine was not told where to keep the check\'s output, so the check cannot run');
    if (checkCommand(conn) === null) throw new Error('The project has no check command: set one in Project settings');
    await checkRepository(conn, repoDir, { ...check, env: standaloneToolsEnv(worktrees, repoDir, check.signal), ...standaloneBox(worktrees) });
  };
  return {
    'roadmap.rules': (input) => {
      if (input.op === 'set') writeRules(input.content);
      const rules = conn.prepare(SETTING.rules).get() as { value: string | null; importedAt: number | null };
      const imported = rules.importedAt === null ? {} : { importedFromV2At: rules.importedAt };
      return Promise.resolve({ content: rules.value ?? (readsLegacyRelay(conn) ? repositoryRules(repoDir) : ''), ...imported });
    },
    'pipeline.tests': async (input) => {
      if (input.op === 'set') {
        const checks = checksToSet(input, repoDir);
        conn.transaction(() => writeProjectChecks(conn, checks));
      }
      if (input.op === 'setSandbox') setSandbox(conn, input.enabled, (check?.now ?? Date.now)());
      if (input.op === 'setParallel') setParallelChecks(conn, input.enabled, (check?.now ?? Date.now)());
      if (input.op === 'run') await runProjectCheck();
      const checks = readProjectChecks(conn);
      const detectedChecks = repoDir === undefined ? [] : detectProjectChecks(repoDir);
      const environment = await environmentOf();
      return { checks, parallel: readParallelChecks(conn), sandbox: readSandbox(conn), command: rootCommandOf(checks), standing: readBaseline(conn).standing, detectedChecks, ...detectedCommandOf(detectedChecks), ...(environment ? { environment } : {}) };
    },
    'integrations.bindings': async (input) => {
      const store = new ProjectIntegrationsStore(conn);
      if (input.op === 'save') {
        const { area, integrationKey } = input.binding;
        if (area === 'deployment' && integrationKey !== 'relay') checkBuildPaths(repoDir, input.binding);
        conn.transaction(() => store.saveBinding(input.binding, (check?.now ?? Date.now)()));
      } else if (input.op === 'reset') {
        conn.transaction(() => store.reset(input.area, (check?.now ?? Date.now)()));
      }
      const { target, source, unreadable } = await readDeployment(store, repoDir, env);
      const suggestedCompanions = suggestionsFor(target, repoDir);
      return {
        deployment: { target, source, problem: unreadable ?? deploymentProblem(target, repoDir), ...(unreadable === undefined ? {} : { unreadable: true }), ...(suggestedCompanions.length > 0 ? { suggestedCompanions } : {}) },
        preview: store.areaBinding('preview'), events: store.areaBinding('events'), work: store.areaBinding('work'),
      };
    },
    'release.settings': async (input) => {
      let probed: PullRequests | undefined;
      if (input.op === 'set') {
        const changes = input.changes;
        // The older names are aliases: a mode or policy given beside them wins. Turning pull requests off only leaves the mode when it was that one.
        const current = releaseSettings();
        const mode = changes.deliveryMode ?? (changes.pullRequests === undefined ? null
          : changes.pullRequests ? 'pull_request' : current.deliveryMode === 'pull_request' ? 'direct' : null);
        const policy = changes.releasePolicy ?? (changes.byItself === undefined ? null : changes.byItself ? 'auto_on_milestone' : 'manual');
        probed = await checkRelease(changes, mode);
        conn.transaction(() => {
          // Checked again here: a slice may have joined the merge queue while the branch and GitHub were being checked.
          if (changes.targetBranch !== undefined) refuseWhileMerging();
          conn.prepare(SET_RELEASE).run(changes.targetBranch ?? null, mode, changes.prMergeMode ?? null, changes.milestoneMergeMode ?? null, policy,
            changes.autoPush === undefined ? null : Number(changes.autoPush));
          conn.prepare(SYNC_LEGACY).run();
          conn.changed('project_settings', 1);
        });
      }
      const settings = releaseSettings();
      const status = await deliveryStatus(settings.targetBranch, probed);
      return { settings, ...(status === undefined ? {} : { status }) };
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

/** The legacy single-command view of `checks`: the command when they are one at the repository root, else null. */
function rootCommandOf(checks: readonly ProjectCheck[]): string | null {
  const [only] = checks;
  return checks.length === 1 && only?.cwd === '.' ? only.command : null;
}

/** `detectedCommand` as a reply carries it: the detected check when it is the one root check, else nothing. */
function detectedCommandOf(detected: readonly ProjectCheck[]): { detectedCommand?: string } {
  const command = rootCommandOf(detected);
  return command === null ? {} : { detectedCommand: command };
}

/** `command` as the checks it stands for: one at the repository root, none when null or blank. */
const legacyChecks = (command: string | null | undefined): { command: string }[] => ((command ?? '').trim() === '' ? [] : [{ command: command ?? '' }]);

/** Refuses a check folder that is not a real folder inside the repository (a symlink out of it included). */
function checkFoldersExist(checks: readonly ProjectCheck[], repoDir: string | undefined): void {
  for (const { cwd } of checks) {
    if (cwd === '.') continue;
    if (repoDir === undefined) throw new Error('This engine was not told where the repository is, so the check folders cannot be checked');
    const folder = resolveCheckCwd(repoDir, cwd);
    if (!folder.ok) throw new Error(folder.reason);
  }
}

/** The checks a `pipeline.tests` `set` saves: `checks` (the ordered list) or the legacy `command`, never both, each folder a real one. */
function checksToSet({ checks, command }: Extract<RpcInput<'pipeline.tests'>, { op: 'set' }>, repoDir: string | undefined): ProjectCheck[] {
  if (checks !== undefined && command !== undefined) throw new Error('Provide either checks or command, not both');
  if (checks === undefined && command === undefined) throw new Error('Provide checks or command');
  const normalized = normalizeProjectChecks(checks ?? legacyChecks(command));
  if (!normalized.ok) throw new Error(normalized.reason);
  checkFoldersExist(normalized.checks, repoDir);
  return normalized.checks;
}

/** The deployment as the settings show it: an unreadable saved one still answers, with why, so the owner can fix it. */
async function readDeployment(store: ProjectIntegrationsStore, repoDir: string | undefined, env: Readonly<Record<string, string | undefined>>) {
  try {
    return { ...await store.getDeployment(repoDir, env), unreadable: undefined };
  } catch (error) {
    if (!(error instanceof UnreadableTargetError)) throw error;
    return { target: { integrationKey: 'relay', mode: 'none' } as const, source: 'saved' as const, unreadable: error.message };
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

/** Why a registry deployment's Dockerfile, build context or companions' build paths cannot be used from the repository as it stands, or null. */
function deploymentProblem(target: DeploymentTarget, repoDir: string | undefined): string | null {
  if (!('registry' in target) || repoDir === undefined) return null;
  return problemOf(() => checkBuildPaths(repoDir, target));
}

/** The companions the repository suggests that the registry deployment does not already have (by id or by image). */
function suggestionsFor(target: DeploymentTarget, repoDir: string | undefined): DetectedCompanion[] {
  if (!('registry' in target) || repoDir === undefined) return [];
  const have = target.companions ?? [];
  return detectCompanionCandidates(repoDir, target)
    .filter((found) => !have.some((saved) => saved.id === found.id || saved.image === found.image));
}

/** Each Dockerfile must be a file and each build context a folder, both inside the repository: the primary image's and every companion's. */
function checkBuildPaths(
  repoDir: string | undefined,
  { dockerfile, context, companions = [] }: { readonly dockerfile?: string | undefined; readonly context?: string | undefined; readonly companions?: readonly CompanionImage[] },
): void {
  if (dockerfile !== undefined) checkInside(repoDir, dockerfile, 'file', 'Dockerfile');
  if (context !== undefined) checkInside(repoDir, context, 'folder', 'build context');
  for (const companion of companions) {
    // A companion builds from `Dockerfile` and `.` when it names neither, so those must exist too.
    checkInside(repoDir, companion.dockerfile ?? 'Dockerfile', 'file', `Dockerfile of companion ${companion.id}`);
    checkInside(repoDir, companion.context ?? '.', 'folder', `build context of companion ${companion.id}`);
  }
}
