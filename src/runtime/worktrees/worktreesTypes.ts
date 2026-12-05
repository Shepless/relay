import type { GitRunner } from '../git/Git';
import type { GitActivity } from '../git/GitActivity';
import type { Changes } from '../changes/Changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Worktree } from '../../shared/contracts/worktrees';
import type { FileChange } from '../../shared/contracts/changes';
import type { Consents } from '../store/Consents';
import type { Outcome, RuntimeLog, StoreCore } from '../store/StoreCore';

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

/** The new core's hooks into making and keeping copies (set by the runtime; see `Worktrees.core`). */
export type WorktreesCore = { on(repoRoot: string): boolean; mainOf(repoRoot: string): Promise<string | undefined>; recipeOf(repoRoot: string): { link: string[]; copy: string[] } | undefined; prepare(repoRoot: string, copy: string, checkoutMs?: number): Promise<{ missing: string } | undefined>; /** The project's spare copy, when one is ready, becomes the copy at `target` on `branch` (see `NewCore.takeSpare`). */ takeSpare?(repoRoot: string, target: string, branch: string, start: string): Promise<boolean> };

/** The members of the build-copy manager the functions moved out of it reach. */
export interface WorktreesHost {
  readonly deps: WorktreeDeps;
  activity: GitActivity | undefined;
  readonly reworded: Map<string, string>;
  reword: ((input: { folder: string; message: string; refusal: string }) => Promise<string | undefined>) | undefined;
  queued<T>(repoRoot: string, work: () => Promise<T>): Promise<T>;
  note(worktree: Worktree, place: 'checkout' | 'copy', kind: string, text: string, more?: { outcome?: 'done' | 'failed' | 'note'; detail?: string | null; ref?: string | null }): void;
  into(worktree: Worktree): string;
  get(id: string): Worktree | undefined;
  core: WorktreesCore | undefined;
  list(): Worktree[];
  repoRootOf(folder: string): Promise<string | undefined>;
  keepRelay(repoRoot: string): Promise<boolean>;
  step(id: string, step: string): void;
  move(id: string, to: Worktree['state']): void;
  ignored(repoRoot: string, file: string): Promise<boolean>;
  headOf(folder: string): Promise<string>;
  diff(id: string): Promise<Outcome<FileChange[]>>;
  messageFor(folder: string, message: string): Promise<Outcome<string>>;
  hookless(repoRoot: string): string[];
  readonly syncHeads: Map<string, string>;
  leaving: ((folder: string) => Promise<void>) | undefined;
  ours(worktree: Worktree): boolean;
  unmerged(id: string): Promise<{ files: string[]; commits: number; made: number } | undefined>;
  hasUnmergedWork(id: string): Promise<boolean>;
  preview(id: string): Promise<{ jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] } | undefined>;
}
