import type { Worktree, Worktrees } from '../git/worktrees';

/**
 * Runs `work` in a throwaway detached worktree of `commitId`, never the repository folder, so uncommitted or untracked
 * changes there cannot leak into a release's check or build. It is removed afterwards, whether `work` settles or throws.
 */
export async function withCleanTree<T>(
  worktrees: Pick<Worktrees, 'createReplay' | 'remove'>, runId: string | null, commitId: string, install: boolean, work: (tree: Worktree) => Promise<T>,
): Promise<T> {
  const tree = await worktrees.createReplay(runId, commitId, { install });
  try {
    return await work(tree);
  } finally {
    await worktrees.remove(tree);
  }
}
