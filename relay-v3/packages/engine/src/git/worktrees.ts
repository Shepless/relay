// Isolated build worktrees and the rows that track them in `worktrees`. A row is written before git makes the folder
// and marked removed after git drops it, so a crash between the two is found and cleaned up by `recover`.
import type { SqlConnection } from '@relay-v3/storage';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_WORK_ROOT, optionBWorktrees, type SandboxHostState } from '../sandbox/launch';
import { changedPaths, gitTest, revParse, runGit, type GitProject } from './git';
import { prepareWorktree, readBuildRecipe, type InstallOptions } from './worktree-setup';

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
const SET_STATE = 'UPDATE worktrees SET state = ? WHERE id = ? AND removed_at IS NULL';
const SET_BASE = 'UPDATE worktrees SET base_commit = ? WHERE id = ? AND removed_at IS NULL';
const MARK_REMOVED = 'UPDATE worktrees SET state = ?, removed_at = ? WHERE id = ? AND removed_at IS NULL';
const TAKE = `UPDATE worktrees SET state = ? WHERE kind = ? AND state = ? AND removed_at IS NULL RETURNING ${COLUMNS}`;
const MERGED_BUILD = "SELECT 1 FROM worktrees WHERE run_id = ? AND kind = 'build' AND state = 'merged' LIMIT 1";
const LIVE_BUILD = `SELECT ${COLUMNS} FROM worktrees WHERE run_id = ? AND kind = 'build' AND removed_at IS NULL LIMIT 1`;
const LIVE_OF_RUN = `SELECT ${COLUMNS} FROM worktrees WHERE run_id = ? AND removed_at IS NULL`;
const LIVE_IN_STATE = `SELECT ${COLUMNS} FROM worktrees WHERE kind = ? AND state = ? AND removed_at IS NULL`;
const FIRST_IN_STATE = `${LIVE_IN_STATE} LIMIT 1`;
const COUNT_LIVE = 'SELECT count(*) AS n FROM worktrees WHERE kind = ? AND removed_at IS NULL';
const LIVE_IDS = 'SELECT id FROM worktrees WHERE kind = ? AND removed_at IS NULL';
const FREE_LOOKS = "UPDATE worktrees SET state = 'idle' WHERE kind = 'look' AND state = 'busy' AND removed_at IS NULL";

/** What a new worktree is: its kind, the run it serves, and the branch a build commits to. */
interface WorktreeSpec {
  readonly kind: Worktree['kind'];
  readonly runId: string | null;
  readonly branch: string | null;
}

/**
 * Where a project's worktrees go: under `AGENT_WORK_ROOT/<project>/worktrees` when Option B would hold their builders (handed
 * over to `relay-agent`'s group once made), else in the project's own folder; the other root is the inactive one,
 * where worktrees left from before a switch are only warned about.
 */
export interface WorktreePlacement {
  readonly worktreeRoot: string;
  /** Build worktrees are handed over to `relay-agent`'s group (Option B). */
  readonly agentShared: boolean;
  readonly inactiveRoot: string | null;
}

/** The placement for project `projectId` (data folder `projectDir`) on `host`, as `optionBWorktrees` decides it. */
export function placeWorktrees(projectDir: string, projectId: string, host: SandboxHostState | null): WorktreePlacement {
  const own = join(projectDir, 'worktrees');
  // The `worktrees` folder is what `git.ts`'s managed-worktree match keys on: without it an Option B build's `.git`
  // could be replaced by a folder git would trust (relay-agent UID writing a config Relay's UID then runs).
  const agent = join(host?.agentWorkRoot ?? AGENT_WORK_ROOT, projectId, 'worktrees');
  return optionBWorktrees(host) ? { worktreeRoot: agent, agentShared: true, inactiveRoot: own } : { worktreeRoot: own, agentShared: false, inactiveRoot: agent };
}

/** Fixed paths, never PATH (consistent with `sandbox/launch.ts`). */
const FIND = '/usr/bin/find';
const CHMOD = '/usr/bin/chmod';

/**
 * Gives a build worktree to `relay-agent`'s group (the setgid work root already made it theirs): every folder and file
 * group-writable, except symlinks (GNU chmod follows them, which would open a hard-linked dependency's read-only inode
 * or an outside path) and the files of a hard-linked `node_modules`, whose read-only inodes the repository shares.
 */
export function handOverWorktree(path: string): Promise<void> {
  const args = [
    '-P', path,
    '-type', 'l', '-prune',
    '-o', '(', '-type', 'f', '-path', '*/node_modules/*', ')', '-prune',
    '-o', '-exec', CHMOD, 'g+rwX', '--', '{}', '+',
  ];
  return new Promise((resolve, reject) => {
    execFile(FIND, args, { timeout: 120_000 }, (error) => (error ? reject(new Error(`Could not hand ${path} over to relay-agent: ${error.message}`)) : resolve()));
  });
}

/** The project's git service: its main branch, and the worktrees made from it. */
export class Worktrees {
  constructor(
    private readonly conn: SqlConnection,
    readonly project: GitProject,
    private readonly now: () => number = Date.now,
    /** How a build recipe's install commands run: under a `test` lease, contained, timed out. */
    private readonly install: InstallOptions = {},
    /** Option B: build worktrees handed over to `relay-agent`, and the inactive root checked for stale ones. */
    private readonly placement: Partial<Pick<WorktreePlacement, 'agentShared' | 'inactiveRoot'>> = {},
    private readonly warn: (message: string) => void = (message) => console.warn(`relay-engine: ${message}`),
  ) {}

  /** The commit `main` is on now. */
  mainHead(): Promise<string> {
    return revParse(this.project.repoDir, `refs/heads/${this.project.mainBranch}`);
  }

  /**
   * A fresh build worktree for `runId` on a new `branch` made from `main`, its dependencies set up by the saved build
   * recipe, ready to build in. A setup that fails removes the worktree and throws `WorktreeSetupError`.
   */
  async createBuild(runId: string, branch: string): Promise<Worktree> {
    const recipe = readBuildRecipe(this.conn);
    const worktree = this.reserve({ kind: 'build', runId, branch }, await this.mainHead());
    return this.add(worktree, 'ready', async (path) => {
      await prepareWorktree(this.project.repoDir, path, recipe, this.install);
      if (this.placement.agentShared === true) await handOverWorktree(path);
    });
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
    const id = randomUUID();
    const worktree: Worktree = { id, ...spec, path: join(this.project.worktreeRoot, spec.kind, id), baseCommit: base, state: 'creating' };
    this.conn.transaction(() => {
      this.conn.prepare(INSERT).run(id, spec.runId, spec.kind, worktree.path, spec.branch, base, this.now());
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
      await runGit(this.project.repoDir, ['worktree', 'add', ...target, worktree.path, worktree.baseCommit]);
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
  }

  /** Puts the worktree back at `commit`: tracked changes reset, untracked files removed, ignored ones (its dependencies) kept. */
  async resetTo(worktree: Worktree, commit: string = worktree.baseCommit): Promise<Worktree> {
    await runGit(worktree.path, ['reset', '--hard', '--quiet', commit]);
    await runGit(worktree.path, ['clean', '-fd', '--quiet']);
    this.conn.transaction(() => {
      this.conn.prepare(SET_BASE).run(commit, worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
    return { ...worktree, baseCommit: commit };
  }

  /** Records that the worktree's work now sits on `commit` (rebased onto it), its files left as they are. */
  setBase(worktree: Worktree, commit: string): Worktree {
    this.conn.transaction(() => {
      this.conn.prepare(SET_BASE).run(commit, worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
    return { ...worktree, baseCommit: commit };
  }

  /** Commits whatever is left uncommitted in the worktree, so its branch tip is exactly what was built and tested. */
  async commitPending(worktree: Worktree, message: string): Promise<void> {
    if ((await runGit(worktree.path, ['status', '--porcelain'])).trim() === '') return;
    await runGit(worktree.path, ['add', '-A']);
    await runGit(worktree.path, ['commit', '--quiet', '--no-verify', '-m', message]);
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
    await rm(worktree.path, { recursive: true, force: true });
    await runGit(repo, ['worktree', 'prune']);
    const ref = worktree.branch && `refs/heads/${worktree.branch}`;
    if (ref && !(await runGit(repo, ['worktree', 'list', '--porcelain'])).split('\n').includes(`branch ${ref}`)) {
      await runGit(repo, ['update-ref', '-d', ref]);
    }
    this.markRemoved(worktree, final);
  }

  /** Moves every live worktree of `kind` in state `from` to `to` at once, so no other caller can claim them; returns them. */
  take(kind: Worktree['kind'], from: WorktreeState, to: 'removing'): Worktree[] {
    return this.conn.transaction(() => {
      const taken = this.conn.prepare(TAKE).all(to, kind, from) as unknown as Worktree[];
      for (const worktree of taken) this.conn.changed('worktrees', worktree.id);
      return taken;
    });
  }

  /** Removes every live worktree of the run: what a finished, held or abandoned run leaves behind. */
  async removeForRun(runId: string): Promise<void> {
    for (const worktree of this.conn.prepare(LIVE_OF_RUN).all(runId) as unknown as Worktree[]) await this.remove(worktree);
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
   * Run once when the engine starts: a worktree a crash left half made, or a clone left half pruned, is removed, and a
   * look clone the dead engine had lent out is idle again (it is reset before anyone reads it), and a folder no live
   * row owns is deleted.
   */
  async recover(): Promise<void> {
    for (const kind of ['build', 'look'] as const) {
      for (const worktree of this.live(kind, 'creating')) await this.remove(worktree);
    }
    for (const clone of this.live('look', 'removing')) await this.remove(clone);
    this.conn.transaction(() => this.conn.prepare(FREE_LOOKS).run());
    await this.sweepOrphans();
    await this.warnStale();
  }

  /**
   * Warns of worktrees left under the inactive root (Option B switched on or off since they were made): never deleted
   * here, as their builds may still be wanted; a live row keeps its own path and is cleaned up through it as usual.
   */
  private async warnStale(): Promise<void> {
    const root = this.placement.inactiveRoot;
    if (!root) return;
    for (const kind of ['build', 'look'] as const) {
      const names = await readdir(join(root, kind)).catch(() => [] as string[]);
      if (names.length > 0) this.warn(`${names.length} stale ${kind} worktree(s) under the inactive root ${join(root, kind)} (Option B is ${this.placement.agentShared ? 'on' : 'off'}): remove them once no build needs them`);
    }
  }

  /** Deletes every folder under the build and look roots whose name is not a live worktree's id; if any went, prunes git's list. */
  private async sweepOrphans(): Promise<void> {
    let swept = 0;
    for (const kind of ['build', 'look'] as const) {
      const root = join(this.project.worktreeRoot, kind);
      const live = new Set((this.conn.prepare(LIVE_IDS).all(kind) as { id: string }[]).map((row) => row.id));
      const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const name of names.filter((each) => !live.has(each))) {
        await rm(join(root, name), { recursive: true, force: true });
        swept += 1;
      }
    }
    if (swept > 0) await runGit(this.project.repoDir, ['worktree', 'prune']);
  }

  private markRemoved(worktree: Worktree, final: 'removed' | 'merged'): void {
    this.conn.transaction(() => {
      this.conn.prepare(MARK_REMOVED).run(final, this.now(), worktree.id);
      this.conn.changed('worktrees', worktree.id);
    });
  }
}
