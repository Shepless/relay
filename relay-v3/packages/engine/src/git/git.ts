// The narrow git command runner: every git call the engine makes goes through `runGit`, asynchronously, so a slow
// repository never blocks the engine's event loop. Nothing here keeps state.
//
// A build worktree is written by an agent, so nothing in it is trusted: every call overrides the config keys that run
// programs (`core.fsmonitor`, `core.hooksPath`, `protocol.ext.allow`), and any folder at or under a managed worktree
// (`…/worktrees/{build,look}/<id>`) or whose `.git` is a file is run with an explicit `--git-dir`/`--work-tree` only
// once that file is proven to point at a worktree git itself made, owned by this user, whose back-link names this very
// folder. A planted `.git` folder, missing `.git`, or replaced `.git` pointing anywhere else is refused.
import { execFile } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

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

/** Config every engine git call runs with, over anything a repository or worktree sets: nothing it names is ever run. */
const SAFE_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['protocol.ext.allow', 'never'],
];

const SAFE_ARGS = SAFE_GIT_CONFIG.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** Inherited variables that would point git at another repository than the folder it is run in. */
const REDIRECTING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_PARAMETERS'] as const;

/** Prefixes `readOnlyGitEnv` rewrites every push URL of to a transport that does not exist. */
const PUSH_PREFIXES = ['https://', 'http://', 'ssh://', 'git@', 'git://', 'file://', '/'] as const;

/**
 * The environment for a read-only session's git (a look-only runner): it never prompts, ignores the system config,
 * has no credential helper (so stored credentials are never handed out), and every push URL is rewritten to
 * `invalid://read-only-sandbox`, so `git push` fails whatever remote or credentials exist. It also carries
 * `SAFE_GIT_CONFIG`, so a session's own git runs no hook or fsmonitor either.
 *
 * Defense-in-depth default only, not a standalone security boundary: an agent can unset `GIT_CONFIG_COUNT` or pass
 * `git -c`. Always pair this with M42/01's Landlock and credential-path isolation; never rely on it alone.
 */
export function readOnlyGitEnv(): Record<string, string> {
  const entries: (readonly [string, string])[] = [
    ['credential.helper', ''],
    ...PUSH_PREFIXES.map((prefix) => ['url.invalid://read-only-sandbox.pushInsteadOf', prefix] as const),
    ...SAFE_GIT_CONFIG,
  ];
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** A `.git` git did not make for this folder: git is not run in it. */
export class UntrustedGitDirError extends Error {
  constructor(readonly cwd: string, reason: string) {
    super(`Refusing to run git in ${cwd}: ${reason}`);
    this.name = 'UntrustedGitDirError';
  }
}

/**
 * Matches a Relay-managed worktree (`…/worktrees/{build,look}/<id>`) or any subfolder inside it, capturing the
 * worktree's top folder. Greedy `.+` takes the innermost match when tests create throwaway worktrees inside a build
 * worktree.
 */
const MANAGED_WORKTREE = /^(.+\/worktrees\/(?:build|look)\/[^/]+)(?:\/|$)/;

/**
 * The explicit `--git-dir`/`--work-tree` for `cwd` when it is at or under a Relay-managed worktree or has a `.git`
 * file, after proving the file points at `<repo>/.git/worktrees/<name>`, a folder this user owns whose `gitdir`
 * back-link names `<workTree>/.git`. A managed worktree must always have a valid `.git` file (a planted `.git` folder
 * or missing `.git` is refused, and subfolders are pinned to the worktree's top so a nested `.git` folder is never
 * discovered). Folders outside managed worktrees whose `.git` is a real folder or absent return no arguments.
 */
async function worktreeGitArgs(cwd: string): Promise<string[]> {
  const resolved = await realpath(resolve(cwd)).catch(() => resolve(cwd));
  const managed = MANAGED_WORKTREE.exec(resolved)?.[1];
  const workTree = managed ?? resolved;
  const dotGit = join(workTree, '.git');
  const entry = await lstat(dotGit).catch(() => null);
  const refuse = (reason: string): never => {
    throw new UntrustedGitDirError(workTree, reason);
  };
  if (entry === null || entry.isDirectory()) {
    if (managed !== undefined) refuse(entry === null ? 'its .git file is missing' : 'its .git is a folder, not a linked worktree file');
    return [];
  }
  if (!entry.isFile()) refuse('its .git is neither a folder nor a file');
  const named = /^gitdir: (.+?)\r?\n?$/.exec(await readFile(dotGit, 'utf8'))?.[1] ?? refuse('its .git file does not name a git dir');
  const gitDir = await realpath(resolve(workTree, named)).catch(() => refuse('its .git file names a missing git dir'));
  const problem = await worktreeGitDirProblem(gitDir, dotGit, workTree);
  if (problem !== null) refuse(problem);
  return [`--git-dir=${gitDir}`, `--work-tree=${workTree}`];
}

const ownedBySelf = (owner: number): boolean => {
  const uid = process.getuid?.();
  return uid === undefined || owner === uid;
};

/** Resolves the path named inside `gitDir/file` relative to `gitDir`, or empty string if missing or unreadable. */
async function resolveGitPointer(gitDir: string, file: string): Promise<string> {
  const target = (await readFile(join(gitDir, file), 'utf8').catch(() => '')).trim();
  return target ? realpath(resolve(gitDir, target)).catch(() => '') : '';
}

/** Why `gitDir` is not the git dir git made for the worktree at `workTree` (whose `.git` file is `dotGit`), or null. */
async function worktreeGitDirProblem(gitDir: string, dotGit: string, workTree: string): Promise<string | null> {
  if (gitDir === workTree || gitDir.startsWith(`${workTree}/`)) return 'its git dir lives inside the worktree';
  const info = await stat(gitDir);
  if (!info.isDirectory() || basename(dirname(gitDir)) !== 'worktrees') return 'its .git file does not name a worktree git dir';
  if (!ownedBySelf(info.uid)) return 'its git dir is not owned by this user';
  const backInfo = await lstat(join(gitDir, 'gitdir')).catch(() => null);
  if (!backInfo?.isFile() || !ownedBySelf(backInfo.uid)) return 'its git dir has no trusted gitdir back-link';
  const [linkedReal, ownReal] = await Promise.all([resolveGitPointer(gitDir, 'gitdir'), realpath(dotGit)]);
  if (linkedReal !== ownReal) return 'its git dir belongs to another worktree';
  const [commonReal, repoReal] = await Promise.all([resolveGitPointer(gitDir, 'commondir'), realpath(dirname(dirname(gitDir)))]);
  return commonReal === repoReal ? null : 'its git dir is not inside the repository it names';
}

/** Runs `git args` in `cwd`, never through a shell, never prompting for credentials; `signal` kills it (and rejects). */
async function exec(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<GitExit> {
  const location = await worktreeGitArgs(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of REDIRECTING_ENV) delete env[key];
  return new Promise((done, reject) => {
    const options = { cwd, env, signal, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' } as const;
    execFile('git', [...SAFE_ARGS, ...location, ...args], options, (error, stdout, stderr) => {
      if (!error) return done({ code: 0, stdout, stderr });
      if (typeof error.code === 'number') return done({ code: error.code, stdout, stderr });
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
