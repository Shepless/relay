// Reads a build worktree's setup (the project's saved Setup) and where its stamp is kept, for `execution/setup-runner`.
import { readSetup, type SqlConnection } from '@relay-v3/storage';
import type { WorkspaceInput } from '../execution/setup-runner';
import { ENVIRONMENT_FILE } from '@relay-v3/contract';
import { gitStatus, runGit, type GitProject } from './git';

/** The stamp of the working copy at `dir`: inside its own git folder, so it is never committed and goes with the worktree. */
export async function workspaceStampFile(dir: string): Promise<string> {
  return (await runGit(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'workspace-setup.json'])).trim();
}

/** What the shared setup runner needs to prepare machine tools for `dir` on this computer, from the project's saved Setup (no git is read). */
export function toolsInput(conn: SqlConnection, project: GitProject, dir: string): Omit<WorkspaceInput, 'stampFile'> {
  return { dir, setup: readSetup(conn), toolsRoot: project.toolsRoot, projectRoot: project.repoDir, localFilesFrom: project.repoDir };
}

/** `toolsInput` with the stamp, for setting the worktree up. */
export async function workspaceInput(conn: SqlConnection, project: GitProject, dir: string): Promise<WorkspaceInput> {
  return { ...toolsInput(conn, project, dir), stampFile: await workspaceStampFile(dir) };
}

/**
 * Whether the project carries a tools file at `commit` (`dir` being no repository carries none). A commit that cannot be
 * read throws.
 */
export async function declaresEnvironment(dir: string, commit: string): Promise<boolean> {
  const listed = await gitStatus(dir, ['ls-tree', '--name-only', commit, '--', ENVIRONMENT_FILE]);
  if (listed.code === 0) return listed.output.trim() !== '';
  if (/not a git repository/i.test(listed.output)) return false;
  throw new Error(`Could not read ${ENVIRONMENT_FILE} at ${commit}: ${listed.output.trim()}`);
}
