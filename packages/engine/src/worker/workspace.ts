// A run's one working folder on the worker: the step's exact input commit, set up by the shared workspace module. The
// folder outlives each job, so dependencies and build output stay warm; it goes when the worker next starts (`jobs/`).
// The project's declared tools are cached in `environments/`, beside `jobs/`, so a restart never rebuilds them.
import { isId, type JobId, type RunId } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ENVIRONMENTS_FOLDER } from '@relay-v3/storage/machine-probe';
import { prepareEnvironment, type PreparedEnvironment } from '../execution/environment';
import { isDependencyFile, prepareWorkspace, validateRecipePaths, type BuildRecipe, type InstallOptions } from '../execution/workspace-setup';
import { JOB_REF, unpackBundle } from '../git/bundle';
import { runGit } from '../git/git';
import type { BoxesFor, JobBoxes } from './boxes';
import type { Supervise } from './supervision';

/** What earlier jobs left in the run's folder, kept beside the checkout. */
interface WarmState {
  /** The recipe files last placed. */
  readonly placed: readonly string[];
  /** The last complete install: what decided it, and every untracked path there once it was done. */
  readonly installed?: { readonly fingerprint: string; readonly outputs: readonly string[] } | undefined;
}

export interface WorkspaceInput {
  readonly runId: RunId;
  readonly jobId: JobId;
  readonly inputCommit: string;
  readonly recipe: BuildRecipe;
  /** The transferred commits; left out when the folder already holds `inputCommit`. */
  readonly bundle?: { readonly file: string; readonly base?: string | undefined } | undefined;
  /** The recipe's `copy` and `link` files as the main computer authorized and sent them. */
  readonly stagedFilesDir?: string | undefined;
  /** The project the job is for, named in the saved tools' marker. */
  readonly projectId?: string | undefined;
}

export interface RunWorkspace {
  /** The checkout the job works in. */
  readonly dir: string;
  /** Where the run's check logs are kept, outside the checkout. */
  readonly logDir: string;
  /** Notes a process group started for the job. */
  readonly supervise?: Supervise | undefined;
  /** The project's prepared tools, for the job's commands. */
  readonly env: Readonly<Record<string, string>>;
  /** The safety boxes this job's processes run in; empty for a job that did not ask for one. */
  readonly boxes: JobBoxes;
}

/** This machine's facts, replaceable so the tool cache's routing is testable. */
export interface WorkspaceOptions extends InstallOptions {
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
  /** Makes the job's safety boxes once its checkout folder is known; absent for an unboxed job. */
  readonly boxesFor?: BoxesFor | undefined;
}

/**
 * Brings the run's folder to `inputCommit` (tracked changes and untracked files dropped, ignored ones kept) and sets it
 * up. The recipe's files are replaced every time, so one no longer supplied is gone; its installs run again only when
 * they, the tools or a file that decides them changed, or something they left there is missing.
 * One job at a time per run (`jobs`). A failure or abort throws, and the next call installs again.
 */
export async function prepareRunWorkspace(
  home: string, input: WorkspaceInput, options: WorkspaceOptions = {},
): Promise<RunWorkspace> {
  const { runId, jobId, inputCommit, recipe, bundle, stagedFilesDir, projectId } = input;
  if (!isId('run', runId) || !isId('job', jobId)) throw new Error('Not a run or job ID');
  const { platform, arch, boxesFor, ...install } = options;
  const { signal } = install;
  const run = join(home, 'jobs', 'runs', runId);
  const dir = join(run, 'tree');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await runGit(dir, ['init', '--quiet'], signal);
  // A git command that had to be killed leaves its lock behind; no other job is in this folder now.
  await rm(join(dir, '.git', 'index.lock'), { force: true });
  if (bundle) await unpackBundle(dir, { ...bundle, ref: JOB_REF(jobId), tip: inputCommit }, signal);
  await runGit(dir, ['checkout', '--quiet', '--force', '--detach', inputCommit], signal);
  await runGit(dir, ['clean', '-fd', '--quiet'], signal);

  const stateFile = join(run, 'state.json');
  const { placed, installed } = await readState(stateFile);
  // Git clears them: it never follows a symlink out of the checkout, and leaves a path that is tracked by now.
  if (placed.length > 0) await runGit(dir, ['--literal-pathspecs', 'clean', '-ffdx', '--quiet', '--', ...placed], signal);
  const supplied = await suppliedFiles(recipe, stagedFilesDir);
  // Saved before any is placed, so a job stopped midway still has its files cleared by the next.
  await writeFile(stateFile, JSON.stringify({ placed: supplied, installed } satisfies WarmState));
  await prepareWorkspace(dir, { ...recipe, install: [] }, { ...install, stagedFilesDir });

  const { boxes, boxed } = await boxedOptions(dir, install, boxesFor);
  // Before any install: the tools may be what installs need (a compiler, a package manager).
  const tools = await prepareTools(dir, home, { ...boxed, platform, arch, projectId });
  const env = tools?.env ?? {};
  const fingerprint = await installFingerprint(dir, recipe, tools, signal);
  if (installed?.fingerprint !== fingerprint || !(await allExist(dir, installed.outputs))) {
    await writeFile(stateFile, JSON.stringify({ placed: supplied } satisfies WarmState));
    await prepareWorkspace(dir, { install: recipe.install, copy: [], link: [] }, { ...boxed, env });
    // A folder with nothing tracked in it (`node_modules/`) is listed as one path.
    const outputs = (await runGit(dir, ['ls-files', '--others', '--directory', '-z'], signal)).split('\0').filter(Boolean);
    await writeFile(stateFile, JSON.stringify({ placed: supplied, installed: { fingerprint, outputs } } satisfies WarmState));
  }
  return { dir, logDir: join(run, 'logs'), env, boxes };
}

/** The job's safety boxes, and `install` with the one its installs and tool setup run in. */
async function boxedOptions(dir: string, install: InstallOptions, boxesFor: BoxesFor | undefined): Promise<{ boxes: JobBoxes; boxed: InstallOptions }> {
  const boxes = await boxesFor?.(dir) ?? {};
  return { boxes, boxed: boxes.command ? { ...install, box: boxes.command } : install };
}

/** The saved state; none yet, or one cut short by a crash, means installing again. */
async function readState(file: string): Promise<WarmState> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as WarmState;
  } catch {
    return { placed: [] };
  }
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

async function allExist(dir: string, paths: readonly string[]): Promise<boolean> {
  return (await Promise.all(paths.map((path) => exists(join(dir, path))))).every(Boolean);
}

/** The recipe's `copy` and `link` paths the staged folder holds; one that leaves the checkout is refused. */
async function suppliedFiles({ copy, link }: BuildRecipe, stagedFilesDir: string | undefined): Promise<string[]> {
  if (stagedFilesDir === undefined) return [];
  const paths = [...copy, ...link];
  validateRecipePaths('copy', paths); // staged links are copied too
  const held = await Promise.all(paths.map((path) => exists(join(stagedFilesDir, path))));
  return paths.filter((_, index) => held[index]);
}

/** The project's declared tools, built or found in the worker's cache; null when it declares none. */
function prepareTools(
  dir: string, home: string, { platform = process.platform, arch = process.arch, signal, onOutput, onLaunch, projectId, box }: WorkspaceOptions & { readonly projectId?: string | undefined },
): Promise<PreparedEnvironment | null> {
  return prepareEnvironment(dir, { toolsRoot: join(home, ENVIRONMENTS_FOLDER), platform, arch, signal, onOutput, onLaunch, projectId, ...(box ? { box } : {}) });
}

/**
 * The install commands, the tools they run with and the content of every tracked file that decides them, as one hash.
 * A project's `installInputs` replace the built-in dependency-file list, so it can narrow its triggers as well as add some.
 */
async function installFingerprint(
  dir: string, recipe: BuildRecipe, tools: PreparedEnvironment | null, signal: AbortSignal | undefined,
): Promise<string> {
  const inputs = tools?.installInputs;
  const decides = inputs ? (path: string): boolean => inputs.some((input) => path === input || path.startsWith(`${input}/`)) : isDependencyFile;
  const tracked = (await runGit(dir, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], signal)).split('\0')
    .filter((line) => decides(line.slice(line.indexOf('\t') + 1)));
  return createHash('sha256').update(JSON.stringify([recipe.install, tools?.key, tracked])).digest('hex');
}
