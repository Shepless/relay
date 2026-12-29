// Sets a build worktree of this computer's repository up by the project's saved build recipe (`execution/workspace-setup`).
import { ENVIRONMENT_FILE } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { prepareWorkspace, WorktreeSetupError, type BuildRecipe, type InstallOptions } from '../execution/workspace-setup';
import { prepareEnvironment } from '../execution/environment';
import { gitStatus } from './git';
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

/**
 * Whether the project carries a tools file at `commit` (`dir` being no repository carries none): then its worktree is set up
 * only once placed, with those tools, and its jobs go only to a machine that fits. A commit that cannot be read throws.
 */
export async function declaresEnvironment(dir: string, commit: string): Promise<boolean> {
  const listed = await gitStatus(dir, ['ls-tree', '--name-only', commit, '--', ENVIRONMENT_FILE]);
  if (listed.code === 0) return listed.output.trim() !== '';
  if (/not a git repository/i.test(listed.output)) return false;
  throw new Error(`Could not read ${ENVIRONMENT_FILE} at ${commit}: ${listed.output.trim()}`);
}

/**
 * The project's declared tools as `repoDir`'s commands should see them (prepared once, then found in `toolsRoot`); empty when
 * it declares none or this computer keeps no tools folder.
 */
export async function projectToolsEnv(
  checkoutDir: string, toolsRoot: string | undefined, options: Pick<InstallOptions, 'signal' | 'onOutput' | 'onLaunch' | 'box'> = {},
): Promise<Readonly<Record<string, string>>> {
  if (toolsRoot === undefined) return {};
  const prepared = await prepareEnvironment(checkoutDir, { toolsRoot, platform: process.platform, arch: process.arch, ...options });
  return prepared?.env ?? {};
}
