// Isolated build worktrees and the rows that track them in `worktrees`. A row is written before git makes the folder
// and marked removed after git drops it, so a crash between the two is found and cleaned up by `recover`.
import { discardWorktreeSession, isWorktreeSessionDiscarded, registerWorktreeSession, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { backToBranch, changedPaths, clearRunRefs, currentBranch, gitStatus, gitTest, revParse, runGit, type GitProject } from './git';
import type { CommandBoxFactory } from '../sandbox/box';
import { isDependencyFile, type BuildRecipe, type InstallOptions } from '../execution/workspace-setup';
import { adoptReturned, dropAdoptions, finishAdoption, isUnfinished, pendingAdoptions, type Adoption, type AdoptTarget, type ReturnedWork } from './adopt';
import { RepoEventBus } from './events';
import { SerialQueue } from './serial-queue';
import { declaresEnvironment, prepareWorktree, projectToolsEnv, readBuildRecipe } from './worktree-setup';

/**
 * `creating` until git has the folder; a build is then `ready`, a look clone `busy` or `idle`. A build whose commits
 * reached main is `merged` (kept so a restart knows it landed); an idle clone being pruned is `removing`.
 */
type WorktreeState = 'creating' | 'ready' | 'busy' | 'idle' | 'removing' | 'merged' | 'removed';

export interface Worktree {
  readonly id: string;
  readonly runId: string | null;
  readonly kind: 'build' | 'look';
  readonly path: string;
  /** The branch a build commits to; null for a look clone, which stays on a detached HEAD. */
  readonly branch: string | null;
  /** The commit the worktree was made or last reset at. */
  readonly baseCommit: string;
  readonly state: WorktreeState;
}

const COLUMNS = 'id, run_id AS runId, kind, path, branch, base_commit AS baseCommit, state';

const INSERT = `INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
  VALUES (?, ?, ?, ?, ?, ?, 'creating', ?)`;
// A milestone's preview worktree keeps one id for life, so a re-made one revives the row its removal closed.
const UPSERT_MILESTONE = `INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
  VALUES (?, NULL, 'build', ?, ?, ?, 'creating', ?)
  ON CONFLICT (id) DO UPDATE SET run_id = NULL, kind = 'build', path = excluded.path, branch = excluded.branch,
    base_commit = excluded.base_commit, state = 'creating', created_at = excluded.created_at, removed_at = NULL`;
// A conversation's pairing workspace keeps one id, so a retry after a failed, crashed or discarded one revives the closed
// row; a live one is never overwritten (no row changes), so its folder stays tracked.
const REVIVE_PAIR = `INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
  VALUES (?, NULL, 'build', ?, ?, ?, 'creating', ?)
  ON CONFLICT (id) DO UPDATE SET run_id = NULL, kind = 'build', path = excluded.path, branch = excluded.branch,
    base_commit = excluded.base_commit, state = 'creating', created_at = excluded.created_at, removed_at = NULL
  WHERE worktrees.removed_at IS NOT NULL`;
const LIVE_BY_ID = `SELECT ${COLUMNS} FROM worktrees WHERE id = ? AND removed_at IS NULL`;
const SET_STATE = 'UPDATE worktrees SET state = ? WHERE id = ? AND removed_at IS NULL';
const SET_SETUP_PENDING = 'UPDATE worktrees SET setup_pending = ? WHERE id = ? AND removed_at IS NULL';
const SETUP_PENDING = 'SELECT 1 FROM worktrees WHERE id = ? AND setup_pending = 1 AND removed_at IS NULL';
const SET_BASE = 'UPDATE worktrees SET base_commit = ? WHERE id = ? AND removed_at IS NULL';
const MARK_REMOVED = 'UPDATE worktrees SET state = ?, removed_at = ? WHERE id = ? AND removed_at IS NULL';
const TAKE = `UPDATE worktrees SET state = ? WHERE kind = ? AND state = ? AND removed_at IS NULL RETURNING ${COLUMNS}`;
const MERGED_BUILD = "SELECT 1 FROM worktrees WHERE run_id = ? AND kind = 'build' AND state = 'merged' LIMIT 1";
const LIVE_BUILD = `SELECT ${COLUMNS} FROM worktrees WHERE run_id = ? AND kind = 'build' AND removed_at IS NULL LIMIT 1`;
const LIVE_OF_RUN = `SELECT ${COLUMNS} FROM worktrees WHERE run_id = ? AND removed_at IS NULL`;
const LIVE_IN_STATE = `SELECT ${COLUMNS} FROM worktrees WHERE kind = ? AND state = ? AND removed_at IS NULL`;
const FIRST_IN_STATE = `${LIVE_IN_STATE} LIMIT 1`;
const COUNT_LIVE = 'SELECT count(*) AS n FROM worktrees WHERE kind = ? AND removed_at IS NULL';
/** Detached build worktrees (replays, a release's clean tree): none is alive when the engine starts, so any still live was leaked by a crash. */
const LIVE_DETACHED = `SELECT ${COLUMNS} FROM worktrees WHERE kind = 'build' AND branch IS NULL AND removed_at IS NULL`;
const LIVE_IDS = 'SELECT id FROM worktrees WHERE kind = ? AND removed_at IS NULL';
const FREE_LOOKS = "UPDATE worktrees SET state = 'idle' WHERE kind = 'look' AND state = 'busy' AND removed_at IS NULL";

const ANY_BY_ID = 'SELECT removed_at FROM worktrees WHERE id = ?';
const DETACH = 'UPDATE worktrees SET run_id = NULL WHERE id = ? AND removed_at IS NULL';

const MILESTONE_PREFIX = 'milestone-';
/** A pairing workspace: the id `pair-<chat id>` and the branch `pair/<chat id>`. It belongs to its chat, never to a run. */
const PAIR_PREFIX = 'pair-';
const isPair = (worktree: Pick<Worktree, 'id'>): boolean => worktree.id.startsWith(PAIR_PREFIX);

const milestoneWorktreeId = (milestoneId: string): string => `${MILESTONE_PREFIX}${milestoneId}`;

/** What a new worktree is: its kind, the run it serves, and the branch a build commits to. */
interface WorktreeSpec {
  /** Given for a pairing workspace; otherwise a fresh id is made. */
  readonly id?: string;
  readonly kind: Worktree['kind'];
  readonly runId: string | null;
  readonly branch: string | null;
}

/** The project's git service: its main branch, and the worktrees made from it. */
export class Worktrees {
  readonly events = new RepoEventBus();

  /** Milestone worktrees being made, by milestone: parallel slices of one milestone share the one in flight rather than each clearing the other's half-made folder. */
  private readonly milestoneBuilds = new Map<string, Promise<Worktree>>();

  /** Aborted by `stopMilestoneSetups`; a milestone worktree being made is shared, so no one caller's signal may stop it. */
  private readonly milestoneStop = new AbortController();

  /** `setUpIfPending` calls in flight, by worktree id. */
  private readonly setups = new Map<string, Promise<void>>();

  /** Git races when worktrees are added or pruned in one repository at once, so those calls queue here, one at a time. */
  private readonly worktreeGit = new SerialQueue();

  constructor(
    private readonly conn: SqlConnection,
    readonly project: GitProject,
    private readonly now: () => number = Date.now,
    /** How a build recipe's install commands run: under a `test` lease, contained, timed out. */
    private readonly install: InstallOptions = {},
    /** Boxes the project's own commands (installs, tool setup, and the checks that ask for it) when its Safety Box switch is on. */
    readonly boxFactory?: CommandBoxFactory,
  ) {}

  /** The commit `main` is on now. */
  mainHead(): Promise<string> {
    return revParse(this.project.repoDir, `refs/heads/${this.project.mainBranch}`);
  }

  /**
   * A fresh build worktree for `runId` on a new `branch` made from `main`, its dependencies set up by the saved build
   * recipe, ready to build in. It is made from `main` unless `baseCommit` says otherwise (a milestone branch's tip). A setup
   * that fails removes the worktree and throws `WorktreeSetupError`. With `deferSetup` (the work runs elsewhere) nothing
   * is set up yet: the worktree is marked for `setUpIfPending`.
   */
  async createBuild(runId: string, branch: string, baseCommit?: string, { deferSetup = false }: { readonly deferSetup?: boolean } = {}): Promise<Worktree> {
    return this.makeBuild({ kind: 'build', runId, branch }, baseCommit, deferSetup);
  }

  /**
   * The pairing workspace of chat `sessionId`: a build worktree `pair-<id>` on its own new branch `pair/<id>`, tied to
   * no run, recorded in `worktree_sessions` (with the milestone or slice it is for). A run later takes it over and
   * lets go of it again without it being deleted; only `discardPair` removes it.
   */
  async createPair(sessionId: string, link: { readonly milestoneId?: string; readonly sliceId?: string } = {}, baseCommit?: string, inTx?: () => void): Promise<Worktree> {
    if (this.conn.prepare(LIVE_BY_ID).get(`${PAIR_PREFIX}${sessionId}`)) throw new Error('This conversation already has a pairing workspace');
    // `inTx` (a work link) is reserved with the row, before git runs, so a crash leaves both or neither.
    this.conn.transaction(() => {
      registerWorktreeSession(this.conn, { sessionId, ...link }, this.now());
      inTx?.();
    });
    return this.makeBuild({ id: `${PAIR_PREFIX}${sessionId}`, kind: 'build', runId: null, branch: `pair/${sessionId}` }, baseCommit, false);
  }

  /** Deletes the pairing workspace's folder and branch, on the owner's say-so; recovery sweeps a discarded one's folder. Safe to run again. */
  async discardPair(sessionId: string): Promise<void> {
    this.conn.transaction(() => discardWorktreeSession(this.conn, sessionId, this.now()));
    const live = this.conn.prepare(LIVE_BY_ID).get(`${PAIR_PREFIX}${sessionId}`) as Worktree | undefined;
    if (live) await this.remove(live);
  }

  private async makeBuild(spec: WorktreeSpec, baseCommit: string | undefined, deferSetup: boolean): Promise<Worktree> {
    const base = baseCommit ?? await this.mainHead();
    // A project with its own tools is set up once placed on the machine that will run it, with the tools of that machine.
    const later = deferSetup || await declaresEnvironment(this.project.repoDir, base);
    const recipe = later ? undefined : readBuildRecipe(this.conn);
    const worktree = this.reserve(spec, base);
    // Marked before git makes the folder, so no crash can leave a ready copy that looks set up and is not.
    if (later) this.setSetupPending(worktree, true);
    return this.add(worktree, 'ready', recipe && ((path) => this.installHere(path, recipe, {})));
  }

  /**
   * Makes the worktree ready before anything on this computer uses it: finishes landing returned work that was cut off
   * (never later, when it would overwrite a turn's edits), then runs the setup `createBuild` deferred. Does nothing when
   * neither is owed. Callers take turns, so what one finished the next does not repeat. A failure or an aborted `signal` throws and leaves it owed (the worktree, which may
   * hold commits made elsewhere, is kept). `onOutput` hears what its installs print.
   */
  async setUpIfPending(worktree: Worktree, options: Pick<InstallOptions, 'signal' | 'onOutput'> = {}): Promise<void> {
    for (let running = this.setups.get(worktree.id); running; running = this.setups.get(worktree.id)) {
      // Its failure belongs to whoever started it (who may have been stopped): this caller then tries for itself.
      await running.catch(() => undefined);
    }
    options.signal?.throwIfAborted();
    const setup = this.setUpOwed(worktree, options).finally(() => this.setups.delete(worktree.id));
    this.setups.set(worktree.id, setup);
    await setup;
  }

  private async setUpOwed(worktree: Worktree, options: Pick<InstallOptions, 'signal' | 'onOutput'>): Promise<void> {
    await this.finishAdoptions(worktree);
    if (this.conn.prepare(SETUP_PENDING).get(worktree.id) === undefined) return;
    await this.installHere(worktree.path, readBuildRecipe(this.conn), options);
    this.setSetupPending(worktree, false);
  }

  /** Sets `path` up by `recipe` on this computer, its installs seeing the project's prepared tools. */
  private async installHere(path: string, recipe: BuildRecipe, options: Pick<InstallOptions, 'signal' | 'onOutput'>): Promise<void> {
    const tools = await this.toolsEnv(path, options);
    const box = await this.boxFactory?.();
    await prepareWorktree(this.project.repoDir, path, recipe, { ...this.install, ...options, env: { ...this.install.env, ...tools }, ...(box ? { box } : {}) });
  }

  /** The project's declared tools as commands run in `path` should see them: prepared on first use, then found in the cache. */
  async toolsEnv(path: string, options: Pick<InstallOptions, 'signal' | 'onOutput'> = {}): Promise<Readonly<Record<string, string>>> {
    // asked only when the project declares tools to set up: a cache hit never needs it
    const box = this.project.toolsRoot === undefined ? undefined : await this.boxFactory?.();
    return projectToolsEnv(path, this.project.toolsRoot, { ...options, onLaunch: this.install.onLaunch, ...(box ? { box } : {}) });
  }

  private setSetupPending(worktree: Worktree, pending: boolean): void {
    this.conn.transaction(() => {
      this.conn.prepare(SET_SETUP_PENDING).run(pending ? 1 : 0, worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
  }

  /**
   * A throwaway detached worktree at `baseCommit` (no branch is made), optionally tied to `runId` (null outside a run),
   * for replaying work; with `install` its dependencies are set up by the saved build recipe. A missing commit or a failed
   * setup removes it and throws.
   */
  async createReplay(runId: string | null, baseCommit: string, { install }: { readonly install: boolean }): Promise<Worktree> {
    if ((await gitStatus(this.project.repoDir, ['cat-file', '-e', `${baseCommit}^{commit}`])).code !== 0) throw new Error(`Commit ${baseCommit} does not exist: not making a replay worktree`);
    const recipe = install ? readBuildRecipe(this.conn) : undefined;
    const worktree = this.reserve({ kind: 'build', runId, branch: null }, baseCommit);
    return this.add(worktree, 'ready', recipe && ((path) => this.installHere(path, recipe, {})));
  }

  /**
   * The managed preview worktree of a milestone, on its `branch` (made from `baseCommit` when the branch is new), under
   * the id `milestone-<id>` and tied to no run, so `recover` keeps it. One already there is returned as it is; one whose
   * folder was lost is checked out again on the same branch, its commits intact. A new or restored one has its
   * dependencies set up; a setup that fails removes the folder, keeps the branch, and throws `WorktreeSetupError`.
   */
  ensureMilestoneWorktree(milestoneId: string, branch: string, baseCommit: string): Promise<Worktree> {
    const running = this.milestoneBuilds.get(milestoneId);
    if (running) return running;
    const made = this.makeMilestoneWorktree(milestoneId, branch, baseCommit).finally(() => this.milestoneBuilds.delete(milestoneId));
    this.milestoneBuilds.set(milestoneId, made);
    return made;
  }

  private async makeMilestoneWorktree(milestoneId: string, branch: string, baseCommit: string): Promise<Worktree> {
    const id = milestoneWorktreeId(milestoneId);
    const live = this.conn.prepare(LIVE_BY_ID).get(id) as Worktree | undefined;
    if (live?.state === 'ready' && existsSync(live.path)) return live;
    const worktree: Worktree = { id, runId: null, kind: 'build', path: join(this.project.worktreeRoot, 'build', id), branch, baseCommit, state: 'creating' };
    this.conn.transaction(() => {
      this.conn.prepare(UPSERT_MILESTONE).run(id, worktree.path, branch, baseCommit, this.now());
      this.conn.changed('worktrees', id);
    });
    const repo = this.project.repoDir;
    try {
      await this.dropFolder(worktree);
      const exists = await gitTest(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
      await this.worktreeGit.run(() => runGit(repo, ['worktree', 'add', ...(exists ? [worktree.path, branch] : ['-b', branch, worktree.path, baseCommit])]));
      await this.prepareMilestoneWorktree(worktree, this.milestoneStop.signal);
    } catch (error) {
      await this.discardKeepingBranch(worktree);
      throw error;
    }
    this.setState(worktree, 'ready');
    return { ...worktree, state: 'ready' };
  }

  /** Sets a milestone worktree's dependencies up by the saved build recipe; safe to run again on one already set up. `signal` stops it. */
  prepareMilestoneWorktree({ path }: Worktree, signal: AbortSignal): Promise<void> {
    return this.installHere(path, readBuildRecipe(this.conn), { signal });
  }

  /** For the engine's close: ends the setup of every milestone worktree being made (each caller's promise rejects) and refuses later ones. */
  stopMilestoneSetups(): void {
    this.milestoneStop.abort();
  }

  /** Removes the milestone's preview worktree and, as `remove` does, its branch once nothing else has it checked out. Safe to run again. */
  async removeMilestoneWorktree(milestoneId: string): Promise<void> {
    const live = this.conn.prepare(LIVE_BY_ID).get(milestoneWorktreeId(milestoneId)) as Worktree | undefined;
    if (live) await this.remove(live);
  }

  /** The run's live build worktree, if it has one. */
  buildFor(runId: string): Worktree | undefined {
    return this.conn.prepare(LIVE_BUILD).get(runId) as Worktree | undefined;
  }

  /** Whether the run's build already landed on main and was removed. */
  mergedBuildOf(runId: string): boolean {
    return this.conn.prepare(MERGED_BUILD).get(runId) !== undefined;
  }

  /** Writes the row of a new worktree at `base`, in state `creating`; synchronous, so a caller can count and claim at once. */
  reserve(spec: WorktreeSpec, base: string): Worktree {
    const id = spec.id ?? randomUUID();
    const worktree: Worktree = { id, ...spec, path: join(this.project.worktreeRoot, spec.kind, id), baseCommit: base, state: 'creating' };
    this.conn.transaction(() => {
      if (!isPair(worktree)) this.conn.prepare(INSERT).run(id, spec.runId, spec.kind, worktree.path, spec.branch, base, this.now());
      else if (this.conn.prepare(REVIVE_PAIR).run(id, worktree.path, spec.branch, base, this.now()).changes === 0) throw new Error('This pairing workspace is already live');
      this.conn.changed('worktrees', id);
    });
    return worktree;
  }

  /**
   * Makes a reserved worktree's folder in git, sets it up with `prepare` if given, and moves it to `state`; on failure
   * the worktree is removed and the error thrown. A branch that already exists is never taken over (or deleted): only
   * the reserved row is dropped.
   */
  async add(worktree: Worktree, state: 'ready' | 'busy', prepare?: (path: string) => Promise<void>): Promise<Worktree> {
    const repo = this.project.repoDir;
    if (worktree.branch && (await gitTest(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${worktree.branch}`]))) {
      this.markRemoved(worktree, 'removed');
      throw new Error(`Branch ${worktree.branch} already exists: not making a worktree on it`);
    }
    const target = worktree.branch ? ['-b', worktree.branch] : ['--detach'];
    try {
      await this.worktreeGit.run(() => runGit(repo, ['worktree', 'add', ...target, worktree.path, worktree.baseCommit]));
      await prepare?.(worktree.path);
    } catch (error) {
      await this.remove(worktree);
      throw error;
    }
    this.setState(worktree, state);
    return { ...worktree, state };
  }

  setState(worktree: Worktree, state: 'ready' | 'busy' | 'idle' | 'merged'): void {
    this.conn.transaction(() => {
      this.conn.prepare(SET_STATE).run(state, worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
    this.events.emit({ type: 'worktree.changed', path: worktree.path });
  }

  /** Puts the worktree back at `commit`: tracked changes reset, untracked files removed, ignored ones (its dependencies) kept. */
  async resetTo(worktree: Worktree, commit: string = worktree.baseCommit): Promise<Worktree> {
    await runGit(worktree.path, ['reset', '--hard', '--quiet', commit]);
    await runGit(worktree.path, ['clean', '-fd', '--quiet']);
    return this.setBase(worktree, commit);
  }

  /** Records that the worktree's work now sits on `commit` (rebased onto it), its files left as they are. */
  setBase(worktree: Worktree, commit: string): Worktree {
    this.conn.transaction(() => {
      this.conn.prepare(SET_BASE).run(commit, worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
    this.events.emit({ type: 'worktree.changed', path: worktree.path });
    return { ...worktree, baseCommit: commit };
  }

  /**
   * Lands the commits a remote worker returned on the build's branch and files (`adoptReturned`), its base unchanged, so
   * the post-turn rules see them as they would local work.
   */
  async adopt(worktree: Worktree, work: ReturnedWork, signal?: AbortSignal): Promise<void> {
    const target = this.adoptTarget(worktree);
    if (!target) throw new Error(`Worktree ${worktree.id} is not a run's build: nothing to adopt onto`);
    await this.finishAdoptions(worktree);
    await adoptReturned(this.project.repoDir, target, work, signal);
    this.landed(target);
  }

  /**
   * A run's build as somewhere to land returned work; undefined for none, or one with no branch. Returned work that
   * changes a dependency file was installed only on its worker, so landing it leaves this folder's setup owed again.
   */
  private adoptTarget(worktree: Worktree | undefined): AdoptTarget | undefined {
    if (!worktree?.branch || !worktree.runId) return undefined;
    const { path, branch, runId } = worktree;
    const beforeLanding = async ({ inputCommit, tip }: Adoption): Promise<void> => {
      if ((await changedPaths(path, inputCommit, tip)).some(isDependencyFile)) this.setSetupPending(worktree, true);
    };
    return { path, branch, runId, beforeLanding };
  }

  /** Finishes landing returned work that was cut off, before anything reads where the build stands. */
  async finishAdoptions(worktree: Worktree): Promise<void> {
    const target = this.adoptTarget(worktree);
    if (!target) return;
    for (const adoption of await pendingAdoptions(this.project.repoDir, target.runId)) await this.finish(target, adoption);
  }

  private async assertNoneLanding(worktree: Worktree): Promise<void> {
    const target = this.adoptTarget(worktree);
    if (!target) return;
    for (const adoption of await pendingAdoptions(this.project.repoDir, target.runId)) {
      if (await isUnfinished(target, adoption)) throw new Error(`Not committing in ${target.path}: the returned work of job ${adoption.jobId} is only half landed there`);
    }
  }

  private async finish(target: AdoptTarget | undefined, adoption: Adoption): Promise<void> {
    if ((await finishAdoption(this.project.repoDir, target, adoption)) && target) this.landed(target);
  }

  private landed({ path, branch }: AdoptTarget): void {
    this.events.emit({ type: 'branch.moved', branch });
    this.events.emit({ type: 'worktree.changed', path });
  }

  /**
   * Commits whatever is left uncommitted in the worktree, so its branch tip is exactly what was built and tested. Throws,
   * touching nothing, while returned work is half landed there: a commit would mix old and new files, and finishing it
   * now could overwrite a turn's edits (`setUpIfPending` finishes it before a turn).
   */
  async commitPending(worktree: Worktree, message: string): Promise<void> {
    await this.assertNoneLanding(worktree);
    // A job can rewrite its own HEAD (or a `.git` file), and its own branch ref into a symref (`ref: refs/heads/main`); this
    // commit runs outside any box, so it must land on the recorded branch only.
    const ref = worktree.branch && `refs/heads/${worktree.branch}`;
    if (ref && ((await currentBranch(worktree.path)) !== ref || (await gitTest(worktree.path, ['symbolic-ref', '--quiet', ref])))) {
      throw new Error(`${worktree.path} is no longer on its branch ${worktree.branch}: refusing to commit`);
    }
    if ((await runGit(worktree.path, ['status', '--porcelain'])).trim() === '') return;
    await runGit(worktree.path, ['add', '-A']);
    await runGit(worktree.path, ['commit', '--quiet', '--no-verify', '-m', message]);
    if (worktree.branch) this.events.emit({ type: 'branch.moved', branch: worktree.branch });
  }

  /** The paths the worktree has changed since its base: committed, staged, unstaged and untracked. */
  async changedFiles(worktree: Worktree): Promise<string[]> {
    const tracked = await changedPaths(worktree.path, worktree.baseCommit);
    const untracked = (await runGit(worktree.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    return [...new Set([...tracked, ...untracked])].sort();
  }

  /** The tracked changes since the worktree's base, committed or not, as a unified diff. */
  diff(worktree: Worktree): Promise<string> {
    return runGit(worktree.path, ['diff', worktree.baseCommit, '--']);
  }

  /**
   * Deletes the worktree's folder and branch, forgets it in git, and closes its row as `final` (kept for history). The
   * branch is left alone while any other worktree, or the repository itself, has it checked out. Safe to run again.
   */
  async remove(worktree: Worktree, final: 'removed' | 'merged' = 'removed'): Promise<void> {
    const repo = this.project.repoDir;
    await this.dropFolder(worktree);
    const ref = worktree.branch && `refs/heads/${worktree.branch}`;
    if (ref && !(await runGit(repo, ['worktree', 'list', '--porcelain'])).split('\n').includes(`branch ${ref}`)) {
      await runGit(repo, ['update-ref', '-d', ref]);
    }
    this.markRemoved(worktree, final);
  }

  /** Deletes the worktree's folder and closes its row, leaving its branch: a milestone branch may hold merged slice commits. */
  private async discardKeepingBranch(worktree: Worktree): Promise<void> {
    await this.dropFolder(worktree);
    this.markRemoved(worktree, 'removed');
  }

  private async dropFolder(worktree: Worktree): Promise<void> {
    // A stopped test or build process may still be writing here while it exits: retry ENOTEMPTY/EBUSY briefly.
    await rm(worktree.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await this.prune();
  }

  private prune(): Promise<void> {
    return this.worktreeGit.run(async () => void (await runGit(this.project.repoDir, ['worktree', 'prune'])));
  }

  /** Moves every live worktree of `kind` in state `from` to `to` at once, so no other caller can claim them; returns them. */
  take(kind: Worktree['kind'], from: WorktreeState, to: 'removing'): Worktree[] {
    return this.conn.transaction(() => {
      const taken = this.conn.prepare(TAKE).all(to, kind, from) as unknown as Worktree[];
      for (const worktree of taken) this.conn.changed('worktrees', worktree.id);
      return taken;
    });
  }

  /**
   * Removes every live worktree of the run — what a finished, held or abandoned run leaves behind, except a pairing
   * workspace, which is only let go of (its folder and branch hold the owner's work) — and the refs it kept (pre-resolve rollback, untested mark, returned work), which nothing else would delete once the run is gone.
   */
  async removeForRun(runId: string): Promise<void> {
    for (const worktree of this.conn.prepare(LIVE_OF_RUN).all(runId) as unknown as Worktree[]) {
      if (isPair(worktree)) this.conn.transaction(() => { this.conn.prepare(DETACH).run(worktree.id); this.conn.changed('worktrees', worktree.id); });
      else await this.remove(worktree);
    }
    // Best effort: a stale ref is harmless, so failing to drop one must not fail the teardown.
    await Promise.all([clearRunRefs(this.project.repoDir, runId), dropAdoptions(this.project.repoDir, runId)])
      .catch((error: unknown) => console.error(`relay-engine: clearing the refs of ${runId}:`, error));
  }

  /** Live worktrees of `kind` in `state`. */
  live(kind: Worktree['kind'], state: WorktreeState): Worktree[] {
    return this.conn.prepare(LIVE_IN_STATE).all(kind, state) as unknown as Worktree[];
  }

  /** One live worktree of `kind` in `state`, if any. */
  firstLive(kind: Worktree['kind'], state: WorktreeState): Worktree | undefined {
    return this.conn.prepare(FIRST_IN_STATE).get(kind, state) as Worktree | undefined;
  }

  /** How many worktrees of `kind` are live, in any state. */
  countLive(kind: Worktree['kind']): number {
    return (this.conn.prepare(COUNT_LIVE).get(kind) as { n: number }).n;
  }

  /**
   * Run once when the engine starts: a worktree a crash left half made (a pairing workspace with its new branch), or a clone left half pruned, is removed (a
   * milestone worktree's branch is kept, as it may hold the milestone's commits), and a look clone the dead engine had
   * lent out is idle again (it is reset before anyone reads it), a milestone worktree left detached by an interrupted landing is put back on its branch, a detached build worktree (a replay, or a release's clean
   * tree) the dead engine never removed is removed, returned work it was landing is landed, and a folder no live row owns is deleted.
   * A pairing folder no live row owns is deleted only when its workspace was discarded or already closed; any other
   * (say, after a backup restore) is left alone and returned, for the owner to decide.
   */
  async recover(): Promise<string[]> {
    for (const kind of ['build', 'look'] as const) {
      for (const worktree of this.live(kind, 'creating')) {
        // A half-made pair holds no owner work yet (it was never ready) and its branch is new: removing both lets a retry make it again.
        await (worktree.id.startsWith(MILESTONE_PREFIX) ? this.discardKeepingBranch(worktree) : this.remove(worktree));
      }
    }
    for (const clone of this.live('look', 'removing')) await this.remove(clone);
    for (const detached of this.conn.prepare(LIVE_DETACHED).all() as unknown as Worktree[]) await this.remove(detached);
    for (const milestone of this.live('build', 'ready').filter((each) => each.id.startsWith(MILESTONE_PREFIX))) await this.reattachMilestone(milestone);
    await this.recoverAdoptions();
    this.conn.transaction(() => this.conn.prepare(FREE_LOOKS).run());
    return this.sweepOrphans();
  }

  /**
   * Lands what a dead engine was landing. Whatever fails here, a repository git cannot read included, keeps its refs for
   * `setUpIfPending` to try again (and `commitPending` to refuse meanwhile); it must not stop the engine starting.
   */
  private async recoverAdoptions(): Promise<void> {
    const pending = await pendingAdoptions(this.project.repoDir).catch((error: unknown) => {
      console.error('relay-engine: listing returned work still landing:', error);
      return [];
    });
    for (const adoption of pending) {
      await this.finish(this.adoptTarget(this.buildFor(adoption.runId)), adoption)
        .catch((error: unknown) => console.error(`relay-engine: landing the returned work of ${adoption.runId}:`, error));
    }
  }

  /**
   * A milestone landing interrupted while its worktree was detached leaves it off its branch, which fails every later
   * slice merge into the milestone: put it back on the branch. A lost folder is left to `ensureMilestoneWorktree`.
   */
  private async reattachMilestone({ path, branch }: Worktree): Promise<void> {
    if (!branch || !existsSync(path)) return;
    if ((await currentBranch(path)) !== `refs/heads/${branch}`) await backToBranch(path, branch);
  }

  /** Deletes every folder under the build and look roots whose name is not a live worktree's id; if any went, prunes git's list. */
  private async sweepOrphans(): Promise<string[]> {
    let swept = 0;
    const kept: string[] = [];
    for (const kind of ['build', 'look'] as const) {
      const root = join(this.project.worktreeRoot, kind);
      const live = new Set((this.conn.prepare(LIVE_IDS).all(kind) as { id: string }[]).map((row) => row.id));
      const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const name of names.filter((each) => !live.has(each))) {
        if (name.startsWith(PAIR_PREFIX) && !this.pairIsClosed(name)) {
          kept.push(join(root, name));
          continue;
        }
        await rm(join(root, name), { recursive: true, force: true });
        swept += 1;
      }
    }
    if (swept > 0) await this.prune();
    for (const path of kept) console.warn(`relay-engine: not deleting the unrecognised pairing folder ${path}`);
    return kept;
  }

  /** Whether a pairing folder's workspace was discarded by the owner, or its worktree closed (removed or merged). */
  private pairIsClosed(id: string): boolean {
    const row = this.conn.prepare(ANY_BY_ID).get(id) as { removed_at: number | null } | undefined;
    return row?.removed_at != null || isWorktreeSessionDiscarded(this.conn, id.slice(PAIR_PREFIX.length));
  }

  private markRemoved(worktree: Worktree, final: 'removed' | 'merged'): void {
    this.conn.transaction(() => {
      this.conn.prepare(MARK_REMOVED).run(final, this.now(), worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
    this.events.emit({ type: 'worktree.changed', path: worktree.path });
  }
}
