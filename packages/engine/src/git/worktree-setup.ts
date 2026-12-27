// Sets a build worktree of this computer's repository up by the project's saved build recipe (`execution/workspace-setup`).
import type { SqlConnection } from '@relay-v3/storage';
import { prepareWorkspace, WorktreeSetupError, type BuildRecipe, type InstallOptions } from '../execution/workspace-setup';
import { RecipeStore } from '../recipes/store';

const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []);

/** The saved build recipe, or an empty one when none is saved; a recipe that does not read throws. */
export function readBuildRecipe(conn: SqlConnection): BuildRecipe {
  let saved: Record<string, unknown> | null;
  try {
    saved = new RecipeStore(conn).read('build');
  } catch (error) {
    throw new WorktreeSetupError('read recipe:build', error instanceof Error ? error.message : String(error));
  }
  const fields = saved ?? {};
  return { install: texts(fields.install), link: texts(fields.link), copy: texts(fields.copy) };
}

/** Sets the worktree up, seeded from the repository. */
export function prepareWorktree(repoDir: string, worktreePath: string, recipe: BuildRecipe, install: InstallOptions = {}): Promise<void> {
  return prepareWorkspace(worktreePath, recipe, { ...install, seedRepoDir: repoDir });
}
