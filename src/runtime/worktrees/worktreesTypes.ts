import type { GitRunner } from '../git/Git';
import type { GitActivity } from '../git/GitActivity';
import type { Changes } from '../changes/Changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Worktree } from '../../shared/contracts/worktrees';
import type { Consents } from '../store/Consents';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';

export const COLUMNS = `id, repo_root AS repoRoot, path, branch, base_commit AS baseCommit, base_tree AS baseTree, run_id AS runId, state, step,
  created_at AS createdAt, removed_at AS removedAt, kind, target_id AS targetId`;

export interface WorktreeDeps {
  core: StoreCore;
  git: GitRunner;
  changes: Changes;
  commands: CommandRunner;
  consents: Consents;
  log: RuntimeLog;
  /** Where worktrees are made: `<home>/<project>-<hash>/<name>`. */
  home: string;
}

/** The members of the build-copy manager the `.relay` folder functions reach. */
export interface WorktreesHost {
  readonly deps: WorktreeDeps;
  activity: GitActivity | undefined;
  readonly reworded: Map<string, string>;
  reword: ((input: { folder: string; message: string; refusal: string }) => Promise<string | undefined>) | undefined;
  queued<T>(repoRoot: string, work: () => Promise<T>): Promise<T>;
  note(worktree: Worktree, place: 'checkout' | 'copy', kind: string, text: string, more?: { outcome?: 'done' | 'failed' | 'note'; detail?: string | null; ref?: string | null }): void;
  into(worktree: Worktree): string;
  get(id: string): Worktree | undefined;
}
