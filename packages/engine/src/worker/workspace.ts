// A run's one working folder on the worker: the step's exact input commit, set up by the shared workspace module. The
// folder outlives each job, so dependencies and build output stay warm; it goes when the worker next starts (`jobs/`).
import { isId, type JobId, type RunId } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { LOCKFILES, prepareWorkspace, type BuildRecipe, type InstallOptions } from '../execution/workspace-setup';
import { JOB_REF, unpackBundle } from '../git/bundle';
import { runGit } from '../git/git';

/** Files whose content decides what the recipe's installs would do, besides the lockfiles. */
const MANIFESTS = new Set([
  'package.json', 'requirements.txt', 'requirements-dev.txt', 'pyproject.toml', 'uv.lock', 'poetry.lock',
  'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile', 'Gemfile.lock',
]);

export interface WorkspaceInput {
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly inputCommit: string;
  readonly recipe: BuildRecipe;
  /** The transferred commits; left out when the folder already holds `inputCommit`. */
  readonly bundle?: { readonly file: string; readonly base?: string | undefined } | undefined;
  /** The recipe's `copy` and `link` files as the main computer authorized and sent them. */
  readonly stagedFilesDir?: string | undefined;
}

export interface RunWorkspace {
  /** The checkout the job works in. */
  readonly dir: string;
  /** Where the run's check logs are kept, outside the checkout. */
  readonly logDir: string;
}

/**
 * Brings the run's folder to `inputCommit` (tracked changes and untracked files dropped, ignored ones kept) and sets it
 * up. The recipe's files are placed every time; its installs run again only when they, or a dependency file, changed.
 * One job at a time per run (`jobs`). A failure or abort throws, and the next call installs again.
 */
export async function prepareRunWorkspace(
  home: string, input: WorkspaceInput, options: InstallOptions = {},
): Promise<RunWorkspace> {
  const { runId, jobId, inputCommit, recipe, bundle, stagedFilesDir } = input;
  if (!isId('run', runId) || !isId('job', jobId)) throw new Error('Not a run or job ID');
  const { signal } = options;
  const run = join(home, 'jobs', 'runs', runId);
  const dir = join(run, 'tree');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await runGit(dir, ['init', '--quiet'], signal);
  // A git command stopped by a cancelled job leaves its lock behind; no other job is in this folder now.
  await rm(join(dir, '.git', 'index.lock'), { force: true });
  if (bundle) await unpackBundle(dir, { ...bundle, ref: JOB_REF(jobId), tip: inputCommit }, signal);
  await runGit(dir, ['checkout', '--quiet', '--force', '--detach', inputCommit], signal);
  await runGit(dir, ['clean', '-fd', '--quiet'], signal);

  const marker = join(run, 'installed');
  const wanted = await installFingerprint(dir, recipe, signal);
  const installed = await readFile(marker, 'utf8').catch(() => null) === wanted;
  if (!installed) await rm(marker, { force: true });
  await prepareWorkspace(dir, installed ? { ...recipe, install: [] } : recipe, { ...options, stagedFilesDir });
  if (!installed) await writeFile(marker, wanted);
  return { dir, logDir: join(run, 'logs') };
}

/** The install commands and the content of every tracked dependency file, as one hash. */
async function installFingerprint(dir: string, recipe: BuildRecipe, signal: AbortSignal | undefined): Promise<string> {
  const tracked = (await runGit(dir, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], signal)).split('\0')
    .filter((line) => {
      const name = posix.basename(line.slice(line.indexOf('\t') + 1));
      return MANIFESTS.has(name) || LOCKFILES.has(name);
    });
  return createHash('sha256').update(JSON.stringify([recipe.install, tracked])).digest('hex');
}
