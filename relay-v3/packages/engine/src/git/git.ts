// The narrow git command runner: every git call the engine makes goes through `runGit`, asynchronously, so a slow
// repository never blocks the engine's event loop. Nothing here keeps state.
import { execFile } from 'node:child_process';

/** Enough for a large diff; past it git's output is an error, never silently cut. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Where a project's code lives: its repository, its main branch, and the folder its worktrees are made in. */
export interface GitProject {
  readonly repoDir: string;
  readonly mainBranch: string;
  readonly worktreeRoot: string;
}

/** The outcome of one git command that may fail for an expected reason (a conflict, a ref that is not an ancestor). */
interface GitExit {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `git args` in `cwd`, never through a shell, never prompting for credentials; `signal` kills it (and rejects). */
function exec(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<GitExit> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const options = { cwd, env, signal, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' } as const;
    execFile('git', [...args], options, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      if (typeof error.code === 'number') return resolve({ code: error.code, stdout, stderr });
      reject(error);
    });
  });
}

const failure = (args: readonly string[], result: GitExit): Error =>
  new Error(`git ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.code}`}`);

/** Runs `git args` in `cwd` and returns its output; a non-zero exit throws with git's own message. */
export async function runGit(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const result = await exec(cwd, args, signal);
  if (result.code !== 0) throw failure(args, result);
  return result.stdout;
}

/** Runs `git args` in `cwd`; false when it exits 1 (the expected "no"), throws on any other failure. */
export async function gitTest(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<boolean> {
  const result = await exec(cwd, args, signal);
  if (result.code === 0 || result.code === 1) return result.code === 0;
  throw failure(args, result);
}

/** Runs `git args` in `cwd` and returns its exit code and output, whatever the code: for checks that report by exit status (`diff --check`). */
export async function gitStatus(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<{ code: number; output: string }> {
  const result = await exec(cwd, args, signal);
  return { code: result.code, output: `${result.stdout}${result.stderr}` };
}

/** The branch ref HEAD is on in `cwd` (`refs/heads/...`), or null on a detached HEAD. */
export async function currentBranch(cwd: string, signal?: AbortSignal): Promise<string | null> {
  const result = await exec(cwd, ['symbolic-ref', '--quiet', 'HEAD'], signal);
  if (result.code === 0) return result.stdout.trim();
  if (result.code === 1) return null;
  throw failure(['symbolic-ref', 'HEAD'], result);
}

/** The commit `ref` names in `cwd`. */
export async function revParse(cwd: string, ref: string): Promise<string> {
  return (await runGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
}

/** Whether `ancestor` is reachable from `descendant` (true when they are the same commit). */
export function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return gitTest(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
}

/** The paths that differ between two commits, or between a commit and the working tree when `to` is omitted. */
export async function changedPaths(cwd: string, from: string, to?: string): Promise<string[]> {
  const out = await runGit(cwd, ['diff', '--name-only', '-z', from, ...(to ? [to] : []), '--']);
  return out.split('\0').filter(Boolean);
}
