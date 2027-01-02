// The narrow git command runner: every git call the engine makes goes through `runGit`, asynchronously, so a slow
// repository never blocks the engine's event loop. Nothing here keeps state.
//
// A build worktree is written by an agent, so nothing in it is trusted: every call overrides the config keys that run
// programs (`core.fsmonitor`, `core.hooksPath`, `protocol.ext.allow`, `diff.external` plus `--no-ext-diff`), and any folder at or under a managed worktree
// (`…/worktrees/{build,look}/<id>`) or whose `.git` is a file is run with an explicit `--git-dir`/`--work-tree` only
// once that file is proven to point at a worktree git itself made, owned by this user, whose back-link names this very
// folder. A planted `.git` folder, missing `.git`, or replaced `.git` pointing anywhere else is refused.
import { progressDeadline } from '@relay-v3/storage/progress-deadline';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { ProcessGroup } from '../pipeline/run-command';

/** Enough for a large diff; past it git's output is an error, never silently cut. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** A backstop far above any real read, for one that trickles forever. */
export const GIT_READ_CEILING_MS = 30 * 60_000;

/** Where a project's code lives: its repository, its main branch, and the folder its worktrees are made in. */
export interface GitProject {
  readonly repoDir: string;
  readonly mainBranch: string;
  readonly worktreeRoot: string;
  /** Where the project's declared tools (its Setup settings) are prepared; without it a project's tools are not used on this computer. */
  readonly toolsRoot?: string;
}

/** The outcome of one git command that may fail for an expected reason (a conflict, a ref that is not an ancestor). */
interface GitExit {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Config every engine git call runs with, over anything a repository or worktree sets: nothing it names is ever run.
 * `diff.external=` blanks a planted external diff program; it would make a patch-producing command try to run "", so
 * every `diff`/`log`/`show` the engine runs also gets `--no-ext-diff` (`withNoExtDiff`), which skips both it and any
 * `diff.<driver>.command` a `.gitattributes` selects.
 */
const SAFE_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['protocol.ext.allow', 'never'],
  ['diff.external', ''],
];

/** How long a call that reports progress may stay silent, and may run at all. */
export interface ProgressLimits {
  readonly idleMs: number;
  readonly ceilingMs: number;
}

/** A restore writes as much as the tree differs: only silence means it is stuck. */
const RESTORE_LIMITS: ProgressLimits = { idleMs: 120_000, ceilingMs: 30 * 60_000 };

const SAFE_ARGS = SAFE_GIT_CONFIG.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** Subcommands that can produce a patch, and so run an external diff program unless told not to. */
const PATCH_COMMANDS: ReadonlySet<string> = new Set(['diff', 'log', 'show']);

/** Global options before the subcommand that take a separate value (`-c key=value`, `-C dir`). */
const GLOBAL_WITH_VALUE: ReadonlySet<string> = new Set(['-c', '-C']);

/** `args` with `--no-ext-diff` right after a `diff`/`log`/`show` subcommand (before any `--`), else unchanged. */
export function withNoExtDiff(args: readonly string[]): readonly string[] {
  let index = 0;
  while (index < args.length && (args[index] ?? '').startsWith('-')) index += GLOBAL_WITH_VALUE.has(args[index] ?? '') ? 2 : 1;
  const command = args[index];
  if (command === undefined || !PATCH_COMMANDS.has(command) || args.includes('--no-ext-diff')) return args;
  return [...args.slice(0, index + 1), '--no-ext-diff', ...args.slice(index + 1)];
}

/** Inherited variables that would point git at another repository than the folder it is run in, or name a program for it to run. */
const REDIRECTING_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_PARAMETERS', 'GIT_EXTERNAL_DIFF'] as const;

/** A `.git` git did not make for this folder: git is not run in it. */
export class UntrustedGitDirError extends Error {
  constructor(readonly cwd: string, reason: string) {
    super(`Refusing to run git in ${cwd}: ${reason}`);
    this.name = 'UntrustedGitDirError';
  }
}

/**
 * Matches a Relay-managed worktree or any subfolder inside it (`<project data>/worktrees/{build,look}/<id>`), capturing
 * the worktree's top folder. Greedy `.+` takes the innermost match when tests create throwaway worktrees inside a build worktree.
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

const OFFLINE_ARGS = [
  '--no-replace-objects', '--no-optional-locks', '--no-pager',
  '-c', 'remote.origin.promisor=false', '-c', 'credential.helper=', '-c', 'protocol.allow=never',
];

async function gitCommand(cwd: string, args: readonly string[], offline = false) {
  const location = await worktreeGitArgs(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of REDIRECTING_ENV) delete env[key];
  if (offline) {
    // Older Git ignores GIT_NO_LAZY_FETCH. An empty protocol allowlist also blocks
    // named promisor remotes, even when local config explicitly allows their transport.
    const readConfig = args[0] === 'config';
    for (const key of Object.keys(env)) {
      if (readConfig && ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'].includes(key)) continue;
      if (key.startsWith('GIT_')) delete env[key];
    }
    if (!readConfig) Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    });
  }
  return { argv: [...SAFE_ARGS, ...location, ...(offline ? OFFLINE_ARGS : []), ...withNoExtDiff(args)], env };
}

interface ProcessRun {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly input?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** The most bytes either stream may hold; past it the run is an error, never silently cut. */
  readonly limit?: number | undefined;
  /** Called on every chunk the process prints. */
  readonly heard?: (() => void) | undefined;
}

/**
 * Runs `program argv`, never through a shell, and keeps its output. `signal` stops it and every helper it started
 * (`index-pack`, a filter), which signalling it alone would leave running; it rejects with the signal's reason only
 * once they are gone, so the caller may use the folder again.
 */
export function collectProcess(
  program: string, argv: readonly string[], { cwd, env, input, signal, limit = MAX_OUTPUT_BYTES, heard }: ProcessRun,
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  signal?.throwIfAborted();
  return new Promise((done, reject) => {
    const child = spawn(program, argv, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const group = new ProcessGroup(child.pid);
    let error: Error | undefined;
    const fail = (cause: Error): void => {
      if (error) return;
      error = cause;
      group.kill();
    };
    const collect = (stream: typeof child.stdout): (() => Buffer) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on('error', fail).on('data', (chunk: Buffer) => {
        heard?.();
        bytes += chunk.length;
        if (bytes > limit) return fail(new Error(`${program} output exceeds ${limit} bytes`));
        chunks.push(chunk);
      });
      return () => Buffer.concat(chunks, bytes);
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const onAbort = (): void => fail(new Error(`${program} was interrupted`));
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', fail);
    child.once('close', (code, killedBy) => {
      signal?.removeEventListener('abort', onAbort);
      if (error) return void group.ended().then(() => reject(signal?.aborted ? signal.reason : error));
      if (code === null) return reject(new Error(`${program} ${argv.join(' ')} was killed by ${killedBy}`));
      done({ code, stdout: stdout(), stderr: stderr().toString('utf8') });
    });
    // A process that exits before reading it all closes the pipe: its exit status already says why.
    child.stdin.on('error', () => undefined).end(input);
  });
}

/** Runs `git args` in `cwd` through `collectProcess`, never prompting for credentials. */
async function execBytes(
  cwd: string, args: readonly string[], signal?: AbortSignal, input?: string, limit = MAX_OUTPUT_BYTES, offline = false,
  heard?: () => void,
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_OUTPUT_BYTES) throw new Error('Invalid Git output limit');
  const { argv, env } = await gitCommand(cwd, args, offline);
  return collectProcess('git', argv, { cwd, env, input, signal, limit, heard });
}

/** What git prints on stderr only to show it is working. */
const PROGRESS_LINE = /^(remote: )?((Enumerating|Counting|Compressing|Writing|Receiving|Resolving|Unpacking|Updating) [\w ]+:|Delta compression|Total \d+)/;

/**
 * Like `runGit`, but stopped only once git goes silent (or passes the ceiling), never for being slow. Pass `--progress`
 * in `args` where git would otherwise stay quiet without a terminal.
 */
export async function runGitWhileProgressing(cwd: string, args: readonly string[], limits: ProgressLimits, signal?: AbortSignal): Promise<string> {
  const deadline = progressDeadline(limits.idleMs, limits.ceilingMs);
  const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    const result = await execBytes(cwd, args, stop, undefined, MAX_OUTPUT_BYTES, false, deadline.heard);
    if (result.code === 0) return result.stdout.toString('utf8');
    const said = result.stderr.split('\n').map((line) => line.split('\r').filter(Boolean).at(-1) ?? '')
      .filter((line) => !PROGRESS_LINE.test(line)).join('\n');
    throw failure(args, { code: result.code, stderr: said });
  } catch (error) {
    if (signal?.aborted || !deadline.signal.aborted) throw error;
    throw new Error(`git ${args.join(' ')} was stopped: ${(deadline.signal.reason as Error).message}`);
  } finally {
    deadline.end();
  }
}

async function exec(cwd: string, args: readonly string[], signal?: AbortSignal, input?: string): Promise<GitExit> {
  const result = await execBytes(cwd, args, signal, input);
  return { ...result, stdout: result.stdout.toString('utf8') };
}

const failure = (args: readonly string[], result: Pick<GitExit, 'code' | 'stderr'>): Error =>
  new Error(`git ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.code}`}`);

/** Keep byte offsets intact for length-framed objects and NUL-delimited paths. */
export async function runGitBytes(
  cwd: string, args: readonly string[], signal: AbortSignal, limit: number, input?: string,
): Promise<Buffer> {
  const result = await execBytes(cwd, args, signal, input, limit);
  if (result.code !== 0) throw failure(args, result);
  return result.stdout;
}

/** Runs `git args` in `cwd` and returns its output; a non-zero exit throws with git's own message. */
export async function runGit(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const result = await exec(cwd, args, signal);
  if (result.code !== 0) throw failure(args, result);
  return result.stdout;
}

/**
 * Retain only the first `limit` records of a -z listing. Stop there unless the caller
 * needs the full count. Keep the prefix in bytes so chunk boundaries can split UTF-8 names.
 */
async function readRecords(
  cwd: string, args: readonly string[], signal: AbortSignal, limit: number, countAll = false, offline = false,
): Promise<{ records: string[]; count: number }> {
  const { argv, env } = await gitCommand(cwd, args, offline);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('git', argv, { cwd, env, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let count = 0;
    let stderr = '';
    let error: Error | undefined;
    const fail = (cause: Error) => {
      error ??= cause;
      if (!child.killed) child.kill('SIGKILL');
    };
    child.on('error', fail);
    child.stderr.on('error', fail).setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
    });
    child.stdout.on('error', fail).on('data', (chunk: Buffer) => {
      if (error || (!countAll && count >= limit)) return;
      let end = count < limit ? chunk.length : 0;
      for (let i = chunk.indexOf(0); i !== -1; i = chunk.indexOf(0, i + 1)) {
        if (++count === limit) {
          end = i + 1;
          if (!countAll) {
            child.kill('SIGKILL');
            break;
          }
        }
      }
      if (end === 0) return;
      bytes += end;
      if (bytes > MAX_OUTPUT_BYTES) return fail(new Error('Git listing exceeds output limit'));
      chunks.push(chunk.subarray(0, end));
    });
    // Wait for process exit and both pipes even on cancellation or deliberate early stop.
    child.once('close', (code, killedBy) => {
      if (signal.aborted) return reject(signal.reason);
      if (error) return reject(error);
      if (code !== 0 && !(!countAll && count === limit && killedBy === 'SIGKILL')) {
        return reject(failure(args, { code: code ?? -1, stderr }));
      }
      const raw = Buffer.concat(chunks, bytes);
      if (offline && raw.length && raw.at(-1) !== 0) return reject(new Error('Truncated Git listing'));
      resolve({ records: raw.toString('utf8').split('\0', Math.min(count, limit)), count });
    });
  });
}

export function gitRecords(cwd: string, args: readonly string[], signal: AbortSignal, limit: number, countAll = false) {
  return readRecords(cwd, args, signal, limit, countAll);
}

// Async iteration keeps Git backpressured while a consumer commits a page.
async function* offlineStream(cwd: string, args: readonly string[], signal: AbortSignal, input = '', offline = true) {
  const { argv, env } = await gitCommand(cwd, args, offline);
  signal.throwIfAborted();
  const deadline = progressDeadline(30_000, GIT_READ_CEILING_MS);
  const stop = AbortSignal.any([signal, deadline.signal]);
  const child = spawn('git', argv, { cwd, env, signal: stop, killSignal: 'SIGKILL' });
  let stderr = '';
  let error: Error | undefined;
  const fail = (cause: Error) => { error ??= cause; child.kill('SIGKILL'); };
  const closed = new Promise<number>(resolve => child.once('close', code => resolve(code ?? -1)));
  child.on('error', fail);
  child.stderr.on('error', fail).setEncoding('utf8').on('data', (chunk: string) => {
    if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
  });
  // As in execBytes, a Git that exits first closes the pipe. Its status and output decide the result.
  child.stdin.on('error', () => undefined).end(input);
  try {
    for await (const chunk of child.stdout) {
      stop.throwIfAborted();
      // The consumer's time is not git's silence: it is held back while we are, and counted again once asked for more.
      deadline.pause();
      yield chunk as Buffer;
      stop.throwIfAborted();
      deadline.heard();
    }
    const code = await closed;
    stop.throwIfAborted();
    if (error) throw error;
    if (code !== 0) throw failure(args, { code, stderr });
  } finally {
    deadline.end();
    if (child.exitCode === null) child.kill('SIGKILL');
    await closed;
  }
}

/** A command's output in chunks, for a reader that holds only part of it and may stop early. */
export const streamGit = (cwd: string, args: readonly string[], signal: AbortSignal): AsyncIterable<Buffer> =>
  offlineStream(cwd, args, signal, '', false);

/** Whether a blob is binary, streamed so that its size never matters to memory. */
export async function gitBlobHasNul(cwd: string, oid: string, signal: AbortSignal): Promise<boolean> {
  for await (const chunk of offlineStream(cwd, ['cat-file', 'blob', oid], signal)) {
    if (chunk.includes(0)) return true;
  }
  return false;
}

async function* recordPages(stream: AsyncIterable<Buffer>) {
  let tail: Buffer = Buffer.alloc(0);
  let rows: string[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let start = 0;
    for (let end = data.indexOf(0); end >= 0; end = data.indexOf(0, start)) {
      rows.push(data.toString('utf8', start, end));
      bytes += end + 1 - start;
      start = end + 1;
      if (rows.length >= 1024 || bytes >= 512 * 1024) {
        yield rows;
        rows = [];
        bytes = 0;
      }
    }
    tail = data.subarray(start);
    if (tail.length > 512 * 1024) throw new Error('Git record exceeds the page size');
  }
  if (tail.length) throw new Error('Truncated Git listing');
  if (rows.length) yield rows;
}

/** `ls-files` with the user's excludes file, without loading unrelated user settings into the listing. */
async function withExcludes(cwd: string, args: readonly string[], signal: AbortSignal) {
  const query = ['config', '--null', '--get', 'core.excludesFile'];
  const result = await execBytes(cwd, query, signal, undefined, 64 * 1024, true);
  if (result.code === 1) return args;
  if (result.code !== 0) throw failure(query, result);
  return ['-c', `core.excludesFile=${result.stdout.subarray(0, -1).toString('utf8')}`, ...args];
}

/** Only raw object and name reads. No filters, text conversion or checkout. Listings arrive in pages. */
export const offlineGit = {
  /** Every entry of a commit with its size, folders included; or, with `paths`, only those entries and their parents. */
  tree(cwd: string, pin: string, signal: AbortSignal, paths?: readonly string[]) {
    const target = pin + '^{commit}';
    return recordPages(offlineStream(cwd, paths
      ? ['--literal-pathspecs', 'ls-tree', '-tz', '--full-tree', target, '--', ...paths]
      : ['ls-tree', '-rltz', '--full-tree', target], signal));
  },
  /** Raw status and path records between two trees. */
  changes(cwd: string, from: string, to: string, signal: AbortSignal) {
    return recordPages(offlineStream(cwd, ['diff-tree', '--raw', '--no-abbrev', '--no-renames',
      '--no-textconv', '--ignore-submodules=none', '-r', '-z', from, to, '--'], signal));
  },
  /** Tracked and untracked files of a checkout, ignored ones left out. */
  async *files(cwd: string, signal: AbortSignal) {
    const args = await withExcludes(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal);
    yield* recordPages(offlineStream(cwd, [...args], signal));
  },
  objects(cwd: string, input: string, signal: AbortSignal) {
    return offlineStream(cwd, ['cat-file', '--batch'], signal, input);
  },
  blob(cwd: string, oid: string, signal: AbortSignal): AsyncIterable<Buffer> {
    return offlineStream(cwd, ['cat-file', 'blob', oid], signal);
  },
  async head(cwd: string, signal: AbortSignal) {
    const args = ['rev-parse', '--verify', '--quiet', 'HEAD'];
    const result = await execBytes(cwd, args, signal, undefined, MAX_OUTPUT_BYTES, true);
    if (result.code !== 0 && result.code !== 1) throw failure(args, result);
    return result.code === 0 ? result.stdout.toString('utf8').trim() : null;
  },
  async records(cwd: string, args: readonly string[], signal: AbortSignal, limit: number) {
    const command = args[0] === '--literal-pathspecs' ? args[1] : args[0];
    if (command !== 'ls-tree' && command !== 'ls-files') throw new Error('Expected a Git listing');
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid Git listing limit');
    return (await readRecords(cwd, args, signal, limit, false, true)).records;
  },
  async batch(cwd: string, signal: AbortSignal, input: string, limit: number) {
    const args = ['cat-file', '--batch'];
    const result = await execBytes(cwd, args, signal, input, limit, true);
    if (result.code !== 0) throw failure(args, result);
    return result.stdout;
  },
};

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

/**
 * Drops a rebase in progress, checks `branch` out again exactly and removes untracked files; ignored installs stay.
 * Pass `signal` only where a stop may cut it short: the recovery after an aborted landing, or of a crashed one found on
 * restart, must still run. A slow checkout is never cut off; only a silent one is.
 */
export async function backToBranch(cwd: string, branch: string, signal?: AbortSignal): Promise<void> {
  const rebaseDir = (await runGit(cwd, ['rev-parse', '--git-path', 'rebase-merge'], signal)).trim();
  if (existsSync(resolve(cwd, rebaseDir))) await runGit(cwd, ['rebase', '--quit'], signal);
  await runGitWhileProgressing(cwd, ['checkout', '--force', '--progress', branch], RESTORE_LIMITS, signal);
  await runGitWhileProgressing(cwd, ['clean', '-fd'], RESTORE_LIMITS, signal);
}

/** The commit `ref` names in `cwd`. */
export async function revParse(cwd: string, ref: string): Promise<string> {
  return (await runGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])).trim();
}

/** The commit `ref` names, or null when there is none. */
export async function refOf(cwd: string, ref: string): Promise<string | null> {
  return (await runGit(cwd, ['for-each-ref', '--format=%(objectname)', ref])).trim() || null;
}

/** The refs a merge-conflict resolution or rebase repair of `runId` keeps so it can roll back: the branch tip and the worktree base. */
export const TIP_REF = (runId: string): string => `refs/relay/pre-resolve/${runId}`;
export const BASE_REF = (runId: string): string => `refs/relay/pre-resolve-base/${runId}`;

/** Set while run `runId`'s branch holds a commit no check has passed on, so a restart or retry of its merge still tests it. */
export const UNTESTED_REF = (runId: string): string => `refs/relay/untested/${runId}`;

/** What a slice stacked into run `runId`'s batch needs to be settled after a crash: the tip it was stacked from and its commits in the stack. */
export const CARRIED_SOURCE_REF = (runId: string): string => `refs/relay/carried/${runId}/source`;
export const CARRIED_FROM_REF = (runId: string): string => `refs/relay/carried/${runId}/from`;
export const CARRIED_TO_REF = (runId: string): string => `refs/relay/carried/${runId}/to`;

export const carriedRefs = (runId: string): readonly string[] => [CARRIED_SOURCE_REF(runId), CARRIED_FROM_REF(runId), CARRIED_TO_REF(runId)];

async function updateRefs(repoDir: string, commands: readonly string[]): Promise<void> {
  const args = ['update-ref', '--stdin'];
  const result = await exec(repoDir, args, undefined, commands.map((command) => `${command}\n`).join(''));
  if (result.code !== 0) throw failure(args, result);
}

/** Points every ref at its commit in one transaction: all of them move, or none does. */
export function writeRefs(repoDir: string, refs: readonly (readonly [ref: string, commit: string])[]): Promise<void> {
  return updateRefs(repoDir, refs.map(([ref, commit]) => `update ${ref} ${commit}`));
}

/** Deletes the refs in one transaction; those not there are ignored. */
export function deleteRefs(repoDir: string, refs: readonly string[]): Promise<void> {
  return updateRefs(repoDir, refs.map((ref) => `delete ${ref}`));
}

/** Deletes the rollback refs of `runId`'s resolution, whichever are present. */
export function clearResolutionRefs(repoDir: string, runId: string): Promise<void> {
  return deleteRefs(repoDir, [TIP_REF(runId), BASE_REF(runId)]);
}

/** Deletes every ref Relay keeps for `runId`, whichever are present: for a run that is not worked in again. */
export function clearRunRefs(repoDir: string, runId: string): Promise<void> {
  return deleteRefs(repoDir, [TIP_REF(runId), BASE_REF(runId), UNTESTED_REF(runId), ...carriedRefs(runId)]);
}

/** The commit at the tip of local `branch`. Fails when the branch does not exist. */
export async function branchTip(cwd: string, branch: string, signal?: AbortSignal): Promise<string> {
  return (await runGit(cwd, ['--no-replace-objects', 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`], signal)).trim();
}

/** Whether `ancestor` is reachable from `descendant` (true when they are the same commit). */
export function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return gitTest(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
}

/** The paths that differ between two commits (a rename reports both its old and new path), or between a commit and the working tree when `to` is omitted. */
export async function changedPaths(cwd: string, from: string, to?: string): Promise<string[]> {
  const out = await runGit(cwd, ['diff', '--name-only', '--no-renames', '-z', from, ...(to ? [to] : []), '--']);
  return out.split('\0').filter(Boolean);
}
