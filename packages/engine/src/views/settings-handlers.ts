import { latestBaselineDetail } from './baseline';
import { DIFF_LIMITS, formatCheckLabel, normalizeProjectChecks, renderEngineeringStandards, type CompanionImage, type DeploymentTarget, type DetectedCompanion, type ProjectCheck, type RpcHandlerMap, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { EngineeringStandardsStore, OwnersStore, readProjectChecks, writeProjectChecks, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { probeGitHub, refused, repoOf, runCommand, type RunCommand } from '../git/github';
import { reconcileTarget, serializePublication, syncOpenPrStates, type MergedPullRequests, type PrSync } from '../git/milestone-branch';
import { lookupOwner } from '../guardrails/lookup';
import { inspectOwnerPaths, OwnerService } from '../guardrails/owners';
import { draftOwners } from '../guardrails/draft';
import { currentBranch, gitStatus } from '../git/git';
import { checkoutMismatch, resolveTargetBranch, validateTargetBranch } from '../git/target-branch';
import type { Worktrees } from '../git/worktrees';
import { retentionDaysOf } from '../files/store';
import { ProjectIntegrationsStore, UnreadableTargetError } from '../integrations/registry';
import { detectCompanionCandidates } from '../release/detect-companions';
import { checkInside } from '../release/detect';
import type { Leased } from '../pipeline/containment';
import { resolveCheckCwd } from '../execution/check-execution';
import { extractHighlights, stripAnsi } from '../pipeline/log-excerpt';
import { checkCommand, checkRepository, type CheckPlacement, readParallelChecks, setParallelChecks, standaloneToolsEnv, type CheckBlobs } from '../pipeline/project-check';
import type { ViewSource } from './hub';
import { resultOf } from './project-handlers';

type Baseline = RpcOutput<'pipeline.baseline'>;
type ReleaseSettings = RpcOutput<'release.settings'>['settings'];
type ReleaseChanges = Extract<RpcInput<'release.settings'>, { op: 'set' }>['changes'];
type DeliveryStatus = NonNullable<RpcOutput<'release.settings'>['status']>;
type PullRequests = RpcOutput<'release.pullRequests'>;

const SETTING = {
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

type SettingsProcedures = Pick<RpcHandlerMap,
  'roadmap.rules' | 'pipeline.tests' | 'integrations.bindings' | 'release.settings' | 'release.pullRequests' | 'files.settings'>;

/**
 * The settings procedures. `repoDir`: the project's repository, where a release's Dockerfile and
 * its GitHub remote are; without it, none of those can be found. `check`: where a run of the project check keeps its
 * output, what stops it (the session's drain), the clock its outcome is kept by, and the `test` lease it runs under
 * (contained by the lease's budget); without it, the check cannot run. `worktrees`: with them, reading the pull requests
 * also settles the open ones GitHub has merged or closed and fast-forwards the local target.
 */
export function settingsHandlers(conn: SqlConnection, repoDir: string | undefined, run: RunCommand = runCommand,
  check?: { readonly blobs: CheckBlobs; readonly signal?: AbortSignal; readonly now?: () => number; readonly lease?: Leased; readonly placement?: CheckPlacement },
  env: Readonly<Record<string, string | undefined>> = process.env, worktrees?: Worktrees,
  pipeline?: { syncPullRequests(alwaysFastForward: boolean): Promise<PrSync> } | ((merged: MergedPullRequests) => void)): SettingsProcedures {
  const standards = new EngineeringStandardsStore(conn, 'project');
  const owners = new OwnersStore(conn);
  const lookupSignal = check?.signal ? { signal: check.signal } : {};
  const ownerProject = async () => {
    if (!repoDir) throw new Error('No repository available for module approval');
    const target = await resolveTargetBranch(conn, repoDir);
    return {
      repoDir,
      get mainBranch() { return target.mainBranch; },
      // Lead can reconcile committed files without a checkout manager.
      get worktreeRoot() {
        if (!worktrees) throw new Error('No worktrees available');
        return worktrees.project.worktreeRoot;
      },
    };
  };
  const ownerTarget = async (savedBase?: string | null) => {
    if (repoDir === undefined) return null;
    const branch = releaseSettings().targetBranch;
    const ref = branch ? 'refs/heads/' + branch : 'HEAD';
    const deadline = AbortSignal.timeout(DIFF_LIMITS.gitTimeoutMs);
    const stop = check?.signal ? AbortSignal.any([check.signal, deadline]) : deadline;
    const result = await gitStatus(repoDir, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', ref + '^{commit}'], stop);
    if (result.code === 0) return result.output.trim();
    // Keep the last verified list readable when its branch is missing.
    if (result.code === 1 && savedBase) return savedBase;
    // An unborn target has no commit. A missing target on another checkout is a scan failure.
    if (result.code === 1 && (!branch || await currentBranch(repoDir, stop) === ref)) return null;
    throw new Error('Could not resolve the target commit for modules.');
  };
  const readOwnerTarget = async () => {
    const saved = owners.read();
    const base = await ownerTarget(saved.base);
    if (!saved.configured) return { ...saved, base };
    if (!base || base === saved.base) return saved;
    const project = await ownerProject();
    const signal = check?.signal;
    await serializePublication(conn, () => reconcileTarget(conn, project, signal), signal);
    signal?.throwIfAborted();
    const refreshed = owners.read();
    if (refreshed.base !== base) throw new Error('Module target changed. Reload before saving.');
    return refreshed;
  };
  const readOwners = async () => {
    const list = await readOwnerTarget();
    if (!repoDir || !list.base || !list.rows.length) return list;
    const missing = await inspectOwnerPaths(repoDir, list.base, list.rows, check?.signal);
    return missing.length ? { ...list, missing } : list;
  };
  const draftTargetOwners = async () => {
    const base = await ownerTarget().catch(() => {
      check?.signal?.throwIfAborted();
      return undefined;
    });
    if (!repoDir || base === undefined) return { hasCode: null, rows: [], error: 'Could not inspect the repository target.' };
    return base ? draftOwners(repoDir, base, check?.signal) : { hasCode: false, rows: [] };
  };
  const pullRequests = async (limit?: number): Promise<PullRequests> => {
    if (repoDir === undefined) return refused('This engine was not told where the repository is');
    const standing = await probeGitHub(repoDir, run, limit);
    if (!standing.canOpen || worktrees === undefined) return standing;
    const synced = typeof pipeline === 'object' ? await pipeline.syncPullRequests(true)
      : await syncOpenPrStates({ conn, worktrees, run, now: check?.now ?? Date.now, ...(pipeline && { onCommitted: pipeline }) }, true);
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
  return {
    'roadmap.rules': async (input) => {
      if (input.op === 'lookupOwner') {
        if (!repoDir) throw new Error('No repository available for owner lookup');
        const { id, op: _op, ...page } = input;
        return lookupOwner(repoDir, owners.read(), id, { ...page, ...lookupSignal });
      }
      if (input.op === 'previewOwners') {
        const { op: _op, expectedRev, base, rows, ...page } = input;
        return new OwnerService(await ownerProject(), owners).preview({ expectedRev, base, rows }, { ...page, ...lookupSignal });
      }
      if (input.op === 'saveOwners') return new OwnerService(await ownerProject(), owners).saveApproved(input, check?.signal);
      if (input.op === 'owners') return readOwners();
      if (input.op === 'draftOwners') return draftTargetOwners();
      const result = input.op === 'standards' ? standards.read() : standards.save(input.expectedRev, input.rows);
      return { ...result, tokens: renderEngineeringStandards([], result.rows).tokens };
    },
    'pipeline.tests': async (input) => {
      if (input.op === 'set') {
        const checks = checksToSet(input, repoDir);
        conn.transaction(() => writeProjectChecks(conn, checks));
      }
      if (input.op === 'setParallel') setParallelChecks(conn, input.enabled, (check?.now ?? Date.now)());
      if (input.op === 'run') {
        if (repoDir === undefined) throw new Error('This engine was not told where the repository is, so the check cannot run');
        if (check === undefined) throw new Error('This engine was not told where to keep the check\'s output, so the check cannot run');
        if (checkCommand(conn) === null) throw new Error('The project has no check command: set one in Project settings');
        await checkRepository(conn, repoDir, { ...check, env: standaloneToolsEnv(worktrees, repoDir, check.signal) });
      }
      const checks = readProjectChecks(conn);
      return { checks, parallel: readParallelChecks(conn), command: rootCommandOf(checks), standing: readBaseline(conn).standing };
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
    'release.pullRequests': ({ limit }) => pullRequests(limit),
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

/** The `baseline` view (what `pipeline.baseline` answers): the newest baseline's standing and failing check details. */
export function baselineSource(conn: Pick<SqlConnection, 'prepare'>, blobs?: Pick<BlobStore, 'read'>): ViewSource<Baseline> {
  return {
    tables: new Set(['baselines']),
    load: () => readBaseline(conn, blobs),
    update: (current) => {
      const next = readBaseline(conn, blobs);
      return sameBaseline(current, next) ? current : next;
    },
  };
}

function sameBaseline(a: Baseline, b: Baseline): boolean {
  if (a.standing !== b.standing || a.checkedAt !== b.checkedAt) return false;
  if ((a.checkLabel ?? null) !== (b.checkLabel ?? null) || (a.detail ?? null) !== (b.detail ?? null)) return false;
  const ah = a.highlights ?? [];
  const bh = b.highlights ?? [];
  return ah.length === bh.length && ah.every((line, i) => line === bh[i]);
}

function readBaselineOutput(blobs: Pick<BlobStore, 'read'> | undefined, outputHash: string | null): string | null {
  if (!blobs || !outputHash) return null;
  try {
    return blobs.read(outputHash);
  } catch {
    return null;
  }
}

function readBaseline(conn: Pick<SqlConnection, 'prepare'>, blobs?: Pick<BlobStore, 'read'>): Baseline {
  const row = latestBaselineDetail(conn);
  if (!row) return { standing: 'unknown', checkedAt: null };
  const standing = standingOf(row.outcome);
  if (standing !== 'failing') return { standing, checkedAt: row.at };
  const checkLabel = row.command === null ? null : formatCheckLabel({ cwd: row.cwd ?? '.', command: row.command });
  const raw = readBaselineOutput(blobs, row.outputHash);
  const clean = raw === null ? '' : stripAnsi(raw.trim());
  const highlights = clean === '' ? [] : extractHighlights(clean, 5);
  return {
    standing,
    checkedAt: row.at,
    ...(checkLabel === null ? {} : { checkLabel }),
    ...(highlights.length === 0 ? {} : { highlights }),
    ...(clean === '' ? {} : { detail: clean }),
  };
}

/** A baseline's recorded outcome as the standing the owner sees. */
const STANDING = { passed: 'passing', failed: 'failing', unknown: 'unknown' } as const;
const standingOf = (outcome: string): Baseline['standing'] => STANDING[resultOf(outcome)];

/** The legacy single-command view of `checks`: the command when they are one at the repository root, else null. */
function rootCommandOf(checks: readonly ProjectCheck[]): string | null {
  const [only] = checks;
  return checks.length === 1 && only?.cwd === '.' ? only.command : null;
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
