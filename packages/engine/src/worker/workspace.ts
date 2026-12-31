// A run's one working folder on the worker: the step's exact input commit, set up by the shared setup runner (the same one the
// main computer uses). The folder outlives each job, so dependencies and build output stay warm; it goes when the worker next
// starts (`jobs/`). The project's tools are cached in `environments/<projectId>/`, beside `jobs/`, so a restart never rebuilds them.
import { isId, type JobId, type RunId, type SetupConfig } from '@relay-v3/contract';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ENVIRONMENTS_FOLDER } from '@relay-v3/storage/machine-probe';
import { ensureWorkspace } from '../execution/setup-runner';
import { JOB_REF, unpackBundle } from '../git/bundle';
import { runGit } from '../git/git';
import type { Supervise } from './supervision';

export interface WorkspaceInput {
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly inputCommit: string;
  /** The project's saved Setup as the main computer sent it. */
  readonly setup: SetupConfig;
  /** The transferred commits; left out when the folder already holds `inputCommit`. */
  readonly bundle?: { readonly file: string; readonly base?: string | undefined } | undefined;
  /** The Setup's local files as the main computer authorized and sent them. */
  readonly stagedFilesDir?: string | undefined;
  /** The project the job is for: names the folder its tools are kept in. */
  readonly projectId?: string | undefined;
}

export interface RunWorkspace {
  /** The checkout the job works in. */
  readonly dir: string;
  /** Where the run's check logs are kept, outside the checkout. */
  readonly logDir: string;
  /** Records which commit the folder was set up at; see `checkpointWorkspace`. */
  readonly stampFile: string;
  /** Notes a process group started for the job. */
  readonly supervise?: Supervise | undefined;
  /** The project's prepared tools, for the job's commands. */
  readonly env: Readonly<Record<string, string>>;
}

/** An ignore rule naming exactly `path` from the checkout's root: glob characters and a trailing space taken literally. */
const keptPattern = (path: string): string => `/${path.replace(/[*?[\]\\]/g, '\\$&').replace(/ $/, '\\ ')}`;

/** This machine's facts, replaceable so the tool cache's routing is testable. */
export interface WorkspaceOptions {
  readonly signal?: AbortSignal | undefined;
  readonly onOutput?: (() => void) | undefined;
  readonly onLaunch?: ((pid: number | undefined, cwd: string) => () => void) | undefined;
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
}

/**
 * Brings the run's folder to `inputCommit` (tracked changes and untracked files dropped, ignored ones and the Setup's local files
 * kept) and sets it up when the shared runner says it is owed: never set up, other settings, or a commit the folder's own work
 * did not leave. One job at a time per run (`jobs`). A failure or abort throws, and the next call sets up again.
 */
export async function prepareRunWorkspace(home: string, input: WorkspaceInput, options: WorkspaceOptions = {}): Promise<RunWorkspace> {
  const { runId, jobId, inputCommit, setup, bundle, stagedFilesDir, projectId } = input;
  if (!isId('run', runId) || !isId('job', jobId)) throw new Error('Not a run or job ID');
  const { signal, platform, arch, onOutput, onLaunch } = options;
  const run = join(home, 'jobs', 'runs', runId);
  const dir = join(run, 'tree');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await runGit(dir, ['init', '--quiet'], signal);
  // Workers have no LFS remote. Keep pointers and raw files unchanged even when agents stage edits.
  await runGit(dir, ['config', '--local', 'filter.lfs.clean', ''], signal);
  await runGit(dir, ['config', '--local', 'filter.lfs.smudge', ''], signal);
  await runGit(dir, ['config', '--local', 'filter.lfs.process', ''], signal);
  await runGit(dir, ['config', '--local', 'filter.lfs.required', 'false'], signal);
  // A git command that had to be killed leaves its lock behind; no other job is in this folder now.
  await rm(join(dir, '.git', 'index.lock'), { force: true });
  if (bundle) await unpackBundle(dir, { ...bundle, ref: JOB_REF(jobId), tip: inputCommit }, signal);
  await runGit(dir, ['checkout', '--quiet', '--force', '--detach', inputCommit], signal);
  // The files the runner placed stay: they are untracked, and a current stamp would not place them again. Kept with ignore
  // rules, not pathspec excludes: git removes an untracked parent folder whole without testing excludes inside it.
  await runGit(dir, ['clean', '-fd', '--quiet', ...setup.localFiles.flatMap((path) => ['-e', keptPattern(path)])], signal);

  const stampFile = join(run, 'setup.json');
  const { env } = await ensureWorkspace({
    dir, stampFile, setup, localFilesFrom: stagedFilesDir, platform, arch,
    ...(projectId ? { toolsRoot: join(home, ENVIRONMENTS_FOLDER, projectId) } : {}),
  }, { signal, onOutput, onLaunch });
  return { dir, logDir: join(run, 'logs'), stampFile, env };
}
