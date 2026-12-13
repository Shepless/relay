// The project's target branch: the one local branch slices branch from and land on. It is decided once, on the first
// wake, and kept in `project_settings.target_branch`, so a repository later left on another branch never moves it.
import type { SqlConnection } from '@relay-v3/storage';
import { currentBranch, gitStatus, gitTest } from './git';

const READ = 'SELECT target_branch AS name FROM project_settings WHERE id = 1';
const FIRST_WAKE = 'UPDATE project_settings SET target_branch = ? WHERE id = 1 AND target_branch IS NULL';
const SET = 'UPDATE project_settings SET target_branch = ? WHERE id = 1';

/** The persisted target branch, read live: it satisfies `GitProject.mainBranch`, so a settings change applies without a restart. */
export class TargetBranchRef {
  constructor(private readonly conn: SqlConnection) {}

  get mainBranch(): string {
    const row = this.conn.prepare(READ).get() as { name: string | null };
    if (!row.name) throw new Error('The target branch is not set: resolveTargetBranch must run first');
    return row.name;
  }

  /** Persists `branch` (already validated) as the target. */
  set(branch: string): void {
    this.conn.transaction(() => (this.conn.prepare(SET).run(branch), this.conn.changed('project_settings', 1)));
  }
}

const hasBranch = (repoDir: string, name: string): Promise<boolean> => gitTest(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);

/** The first branch that exists locally: the one checked out, `origin/HEAD`'s, `main`, then `master`; null in a repository with none. */
async function firstWakeBranch(repoDir: string): Promise<string | null> {
  const head = await currentBranch(repoDir);
  if (head) return head.replace('refs/heads/', '');
  const origin = await gitStatus(repoDir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const fromOrigin = origin.code === 0 ? origin.output.trim().replace(/^origin\//, '') : null;
  for (const name of [fromOrigin, 'main', 'master']) if (name && (await hasBranch(repoDir, name))) return name;
  return null;
}

/**
 * The project's target branch: the persisted one, or on the first wake the first of the checked-out branch, `origin/HEAD`,
 * `main` and `master` that exists, persisted so it never drifts. A repository with no branch yet gets `main`, persisted
 * too, so the target is always set once the project has woken.
 */
export async function resolveTargetBranch(conn: SqlConnection, repoDir: string): Promise<TargetBranchRef> {
  const ref = new TargetBranchRef(conn);
  const row = conn.prepare(READ).get() as { name: string | null };
  if (row.name) return ref;
  const chosen = (await firstWakeBranch(repoDir)) ?? 'main';
  conn.transaction(() => {
    conn.prepare(FIRST_WAKE).run(chosen);
    conn.changed('project_settings', 1);
  });
  return ref;
}

/** Throws unless `branch` is a well-formed name of an existing local branch. */
export async function validateTargetBranch(repoDir: string, branch: string): Promise<void> {
  if (branch.startsWith('-') || (await gitStatus(repoDir, ['check-ref-format', '--branch', branch])).code !== 0) throw new Error(`"${branch}" is not a valid branch name`);
  if (!(await hasBranch(repoDir, branch))) throw new Error(`Branch ${branch} does not exist in the repository`);
}

/** The branch the repository folder has checked out (null when detached), and whether it is the target. */
export async function checkoutMismatch(repoDir: string, target: string): Promise<{ checkoutBranch: string | null; checkoutMatchesTarget: boolean }> {
  const checkoutBranch = (await currentBranch(repoDir))?.replace('refs/heads/', '') ?? null;
  return { checkoutBranch, checkoutMatchesTarget: checkoutBranch === target };
}
