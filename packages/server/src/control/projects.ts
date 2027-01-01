// The project folders the control plane makes, reads and checks: plain fs and git, run asynchronously so a slow disk
// never stalls the server's event loop.
import { progressDeadline } from '@relay-v3/storage/progress-deadline';
import { execFile, spawn } from 'node:child_process';
import { access, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { problem, type ProblemError } from '@relay-v3/contract';
import { withoutHostSecrets } from '../providers/launch';
import { CodedError } from '../ws/project-served';

const run = promisify(execFile);

/**
 * Runs git in `cwd` without a shell or a credential prompt; a failure throws with git's own message. The repository may
 * be one the owner is only looking at, so its own `core.fsmonitor` command never runs. Messages are always git's English
 * ones, so a caller can recognise a failure whatever the host's language.
 */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, env: { ...withoutHostSecrets(process.env), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, encoding: 'utf8' });
    return stdout;
  } catch (error) {
    throw await gitSpawnProblem(error, cwd) ?? error;
  }
}

const errnoOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

/** Node reports `spawn git ENOENT` both when git is not installed and when the working folder is gone; only the folder tells which. */
async function gitSpawnProblem(error: unknown, cwd: string): Promise<ProblemError | undefined> {
  if (errnoOf(error) !== 'ENOENT' || (error as { syscall?: unknown }).syscall !== 'spawn git') return undefined;
  const detail = String((error as Error).message);
  return (await access(cwd).then(() => true, () => false)) ? problem('git_missing', undefined, detail) : problem('folder_missing', { folder: cwd }, detail);
}

/** Maps what the file system says about `path` (`ENOENT`, `EACCES`, ...) to the reason an owner can act on; anything else is left as it was. */
function folderProblem(error: unknown, path: string): unknown {
  const code = errnoOf(error);
  const detail = String((error as Error).message);
  if (code === 'ENOENT' || code === 'ENOTDIR') return problem('folder_missing', { folder: path }, detail);
  if (code === 'EACCES' || code === 'EPERM') return problem('folder_not_allowed', undefined, detail);
  return error;
}

function absolute(path: string): string {
  if (!isAbsolute(path)) throw new Error(`${path} is not an absolute path`);
  return path;
}

/** Whether `path` holds a `.git` entry (folder or worktree file); a read that fails (permissions, a dangling link) is "no". */
const hasGit = (path: string): Promise<boolean> => access(join(path, '.git')).then(() => true, () => false);

interface FolderEntry {
  readonly name: string;
  readonly isDir: boolean;
  readonly isGitRepo?: boolean;
  readonly alreadyAdded?: boolean;
  readonly hasLegacyRelay?: boolean;
}

export interface FolderListing {
  readonly path: string;
  readonly homeDir: string;
  readonly isGitRepo: boolean;
  readonly alreadyAdded?: boolean;
  readonly hasLegacyRelay?: boolean;
  readonly entries: FolderEntry[];
}

/** A real `.relay/` folder, never a link to one. */
const hasLegacyRelay = (path: string): Promise<boolean> => lstat(join(path, '.relay')).then((found) => found.isDirectory(), () => false);

/**
 * The folder, whether it is a repository, and its entries: git repositories first, then other folders, then files, each
 * by name. `added` holds the projects' paths (real ones), so a repository already added says so; only a repository is
 * said to hold a legacy `.relay/` (the home folder's own is Relay's install).
 */
export async function listFolder(requested: string, added: ReadonlySet<string> = new Set()): Promise<FolderListing> {
  const path = absolute(requested);
  const [isGitRepo, children, real] = await Promise.all([hasGit(path), readdir(path, { withFileTypes: true }), realpath(path)]).catch((error: unknown) => {
    throw folderProblem(error, path);
  });
  const entries = await Promise.all(children.map(async (entry): Promise<FolderEntry> => {
    if (!entry.isDirectory()) return { name: entry.name, isDir: false };
    const repo = await hasGit(join(path, entry.name));
    return {
      name: entry.name, isDir: true, isGitRepo: repo,
      ...(added.has(join(real, entry.name)) ? { alreadyAdded: true } : {}),
      ...(repo && (await hasLegacyRelay(join(path, entry.name))) ? { hasLegacyRelay: true } : {}),
    };
  }));
  const rank = (entry: FolderEntry) => (entry.isGitRepo === true ? 0 : entry.isDir ? 1 : 2);
  entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return {
    path, homeDir: homedir(), isGitRepo, entries,
    ...(added.has(real) ? { alreadyAdded: true } : {}),
    ...(isGitRepo && (await hasLegacyRelay(path)) ? { hasLegacyRelay: true } : {}),
  };
}

export async function makeFolder(path: string): Promise<void> {
  await mkdir(absolute(path), { recursive: true });
}

/**
 * The repository's top folder with links and trailing slashes resolved, so one repository is one path however it was
 * named; refuses a path that is not an existing git repository's top folder (`notFound` when no repository is there).
 */
export async function checkRepository(path: string): Promise<string> {
  const real = await realpath(absolute(path)).catch((error: unknown) => {
    throw folderProblem(error, path);
  });
  const shown = await git(real, 'rev-parse', '--show-toplevel').catch((error: unknown) => {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '');
    if (/not a git repository/.test(stderr)) throw new CodedError('notFound', `No git repository at ${path}.`);
    throw error instanceof Error && error.name === 'ProblemError' ? error : problem('git_cannot_open', undefined, stderr.trim() || String((error as Error).message));
  });
  const top = shown.trim();
  if (top !== real) throw new Error(`${path} is inside the repository at ${top}, not its top folder`);
  return top;
}

/** Whether the repository has a local branch of exactly this name. */
export async function hasLocalBranch(repoDir: string, branch: string): Promise<boolean> {
  try {
    await git(repoDir, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch (error) {
    // exit 1 says there is none; anything else is a real failure
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** Refuses a branch name git or a command line could read as anything but a branch. */
function checkBranchName(branch: string): void {
  if (!BRANCH_NAME.test(branch) || branch.includes('..')) throw new Error(`"${branch}" is not a valid branch name`);
}

/**
 * Makes `path` a new repository on `branch` (`main` by default) with one empty initial commit, so worktrees have a base at once, and returns
 * its real path (links resolved, as `checkRepository` does). The folder is created when missing and must be empty when
 * it exists; a failure removes the `.git` it made, so the call can be repeated. The commit uses the host's git identity
 * when it has one, and Relay's otherwise.
 */
export async function initRepository(path: string, branch = 'main'): Promise<string> {
  checkBranchName(branch);
  await mkdir(absolute(path), { recursive: true });
  const real = await realpath(path);
  if (!(await stat(real)).isDirectory() || (await readdir(real)).length > 0) throw new Error(`${path} is not an empty folder`);
  try {
    await git(real, 'init', '--quiet', '-b', branch);
    const identity = [...(await fallback(real, 'user.name', 'Relay')), ...(await fallback(real, 'user.email', 'relay@localhost'))];
    await git(real, ...identity, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Initial commit');
  } catch (error) {
    await undoInit(real);
    throw error;
  }
  return real;
}

/** Undoes `initRepository`: removes the `.git` it made, and nothing else that has since appeared in the folder. */
export const undoInit = (path: string): Promise<void> => rm(join(path, '.git'), { recursive: true, force: true });

/** `-c key=value` when the host's git config leaves `key` unset or empty; nothing when it has one. */
async function fallback(path: string, key: string, value: string): Promise<string[]> {
  try {
    if ((await git(path, 'config', '--get', key)).trim() !== '') return [];
  } catch (error) {
    // `git config --get` exits 1 when the key is unset; anything else is a real failure
    if ((error as { code?: unknown }).code !== 1) throw error;
  }
  return ['-c', `${key}=${value}`];
}

/** A clone is stopped once git reports nothing this long; a large repository that keeps transferring is not. */
const CLONE_IDLE_MS = 5 * 60_000;
const CLONE_CEILING_MS = 4 * 60 * 60_000;
/** How much of the end of git's stderr is kept: its error comes last. */
const STDERR_CHARS = 8192;
/** Only these remotes are cloned: never `file://`, `ext::`, a local path or anything git would read as an option. */
const CLONE_URL = /^(?:https:\/\/[^\s/@]+(?::[^\s/@]*@|@)?[^\s/@]*\/\S+|ssh:\/\/\S+\/\S+|git@[\w.-]+:\S+)$/;
/** Host git config the clone runs with, over anything the host sets: no hook, fsmonitor or `ext::` command ever runs. */
const SAFE_CLONE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never'];
const FOLDER_NAME = /^[A-Za-z0-9_][\w.-]*$/;
const BRANCH_NAME = /^[A-Za-z0-9_][\w./-]*$/;

/** The URL with any `user:password@` removed, so git's messages can be shown without leaking a token. */
const redact = (text: string): string => text.replace(/(\w+:\/\/)[^/\s@]+@/g, '$1');

/** What a clone prints on its way (its greeting and the finished progress lines), which explains no failure. */
const CLONE_CHATTER = /^(?:Cloning into '.*'\.\.\.|(?:remote: )?(?:(?:Enumerating|Counting|Compressing|Receiving) objects|Resolving deltas|Updating files|Filtering content): .*|remote: Total \d+ .*)(?:\n|$)/gm;

/** The folder a clone lands in when the owner names none: the URL's last path segment without `.git`. */
function defaultFolder(url: string): string {
  return url.replace(/\/+$/, '').split(/[/:]/).at(-1)?.replace(/\.git$/, '') ?? '';
}

function cloneFailure(error: unknown, branch: string | undefined): Error {
  const failure = error as { stderr?: unknown; killed?: unknown; message?: unknown };
  if (failure.killed === true) return new Error(`Cloning timed out (${String(failure.message)}): check the address and the network, then try again`);
  const printed = typeof failure.stderr === 'string' ? failure.stderr.replace(CLONE_CHATTER, '').trim() : '';
  const detail = redact(printed || String(failure.message));
  if (errnoOf(error) === 'ENOENT') return problem('git_missing', undefined, detail);
  if (/Authentication failed|could not read Username|Permission denied|Host key verification failed|terminal prompts disabled/i.test(detail)) return problem('repository_needs_sign_in', undefined, detail);
  // the branch the owner typed, not the address, is what git could not find
  if (branch !== undefined && /Remote branch .* not found/i.test(detail)) return problem('repository_not_found', { branch }, detail);
  if (/repository '.*' not found|does not appear to be a git repository|Could not resolve host/i.test(detail)) return problem('repository_not_found', undefined, detail);
  return problem('something_went_wrong', undefined, detail);
}

/** Refuses a URL, folder or branch that is not allowed, before anything touches the disk; returns the folder to use. */
function validateClone(url: string, folder: string | undefined, branch: string | undefined): string {
  if (!CLONE_URL.test(url)) throw new Error('Clone URL must start with https://, ssh:// or git@ (local paths and other transports are not allowed)');
  const name = folder ?? defaultFolder(url);
  if (!FOLDER_NAME.test(name) || name === '..') throw new Error(`"${name}" is not a valid folder name: use one plain name without slashes`);
  if (branch !== undefined) checkBranchName(branch);
  return name;
}

/** `git clone`, its whole process group stopped once it goes silent. Rejects with what git printed last. */
function gitClone(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, idleMs: number): Promise<void> {
  const deadline = progressDeadline(idleMs, CLONE_CEILING_MS);
  return new Promise<void>((done, reject) => {
    const child = spawn('git', args, { cwd, env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let failed: Error | undefined;
    child.once('error', (error) => { failed = error; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      deadline.heard();
      // Progress redraws one line with carriage returns: only its last state is kept.
      stderr = (stderr + chunk).replace(/[^\r\n]*\r(?!\n)/g, '').slice(-STDERR_CHARS);
    });
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // ESRCH: the group has already exited.
      }
    };
    deadline.signal.addEventListener('abort', kill, { once: true });
    child.once('close', (code) => {
      if (failed) return reject(failed);
      if (deadline.signal.aborted) return reject(Object.assign(new Error((deadline.signal.reason as Error).message), { killed: true }));
      if (code === 0) return done();
      reject(Object.assign(new Error(`git clone exited ${code}`), { stderr }));
    });
  }).finally(() => deadline.end());
}

/**
 * Clones `url` into `projectsRoot/<folder>` (the URL's own name when no folder is given) and returns the real path.
 * Only https, ssh and `git@` remotes are accepted, the folder must be a single new name inside the root, and git
 * never prompts and gives up only when it stops making progress; whatever a failed clone leaves behind is removed.
 */
export async function cloneRepository(
  request: { url: string; projectsRoot: string; folder?: string | undefined; branch?: string | undefined }, idleMs = CLONE_IDLE_MS,
): Promise<string> {
  const { url, projectsRoot, branch } = request;
  const folder = validateClone(url, request.folder, branch);
  const root = await mkdir(absolute(projectsRoot), { recursive: true }).then(() => realpath(projectsRoot)).catch((error: unknown) => {
    throw folderProblem(error, projectsRoot);
  });
  const destination = join(root, folder);
  if (!destination.startsWith(root + sep)) throw new Error(`${folder} would be outside the projects folder`);
  // Claiming the folder with a plain mkdir is atomic: of two clones racing for one name only the one that made it goes
  // on, so a failure only ever removes a folder its own call created (and a dangling link counts as taken).
  await mkdir(destination).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 'EEXIST') throw new Error(`${destination} already exists: choose another folder name`);
    throw error;
  });
  const sshCommand = `${process.env['GIT_SSH_COMMAND']?.trim() || 'ssh'} -o BatchMode=yes`;
  try {
    // Never `--quiet`: even with `--progress` it silences the whole download, which would then look stalled.
    await gitClone(
      [...SAFE_CLONE_CONFIG, 'clone', '--progress', ...(branch === undefined ? [] : ['--branch', branch]), '--', url, destination],
      root, { ...withoutHostSecrets(process.env), GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: sshCommand }, idleMs,
    );
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw cloneFailure(error, branch);
  }
  return realpath(destination);
}
