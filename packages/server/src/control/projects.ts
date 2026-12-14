// The project folders the control plane makes, reads and checks: plain fs and git, run asynchronously so a slow disk
// never stalls the server's event loop.
import { execFile } from 'node:child_process';
import { access, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { withoutHostSecrets } from '../providers/launch';

const run = promisify(execFile);

/** Runs git in `cwd` without a shell or a credential prompt; a failure throws with git's own message. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, env: { ...withoutHostSecrets(process.env), GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8' });
  return stdout;
}

function absolute(path: string): string {
  if (!isAbsolute(path)) throw new Error(`${path} is not an absolute path`);
  return path;
}

/** `~` and `~/…` mean the host user's home folder; any other path is returned as given. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/** Whether `path` holds a `.git` entry (folder or worktree file); a read that fails (permissions, a dangling link) is "no". */
const hasGit = (path: string): Promise<boolean> => access(join(path, '.git')).then(() => true, () => false);

export interface FolderListing {
  readonly path: string;
  readonly homeDir: string;
  readonly isGitRepo: boolean;
  readonly entries: { name: string; isDir: boolean; isGitRepo?: boolean }[];
}

/** The folder resolved from `~`, whether it is a repository, and its entries: git repositories first, then other folders, then files, each by name. */
export async function listFolder(requested: string): Promise<FolderListing> {
  const path = absolute(expandHome(requested));
  const [isGitRepo, children] = await Promise.all([hasGit(path), readdir(path, { withFileTypes: true })]);
  const entries = await Promise.all(
    children.map(async (entry) => (entry.isDirectory() ? { name: entry.name, isDir: true, isGitRepo: await hasGit(join(path, entry.name)) } : { name: entry.name, isDir: false })),
  );
  const rank = (entry: { isDir: boolean; isGitRepo?: boolean }) => (entry.isGitRepo === true ? 0 : entry.isDir ? 1 : 2);
  entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { path, homeDir: homedir(), isGitRepo, entries };
}

export async function makeFolder(path: string): Promise<void> {
  await mkdir(absolute(expandHome(path)), { recursive: true });
}

/**
 * The repository's top folder with links and trailing slashes resolved, so one repository is one path however it was
 * named; refuses a path that is not an existing git repository's top folder.
 */
export async function checkRepository(path: string): Promise<string> {
  const real = await realpath(absolute(path));
  const top = (await git(real, 'rev-parse', '--show-toplevel')).trim();
  if (top !== real) throw new Error(`${path} is inside the repository at ${top}, not its top folder`);
  return top;
}

/**
 * Makes `path` a new repository on `main` with one empty initial commit, so worktrees have a base at once, and returns
 * its real path (links resolved, as `checkRepository` does). The folder is created when missing and must be empty when
 * it exists. The commit uses the host's git identity when it has one, and Relay's otherwise.
 */
export async function initRepository(path: string): Promise<string> {
  await mkdir(absolute(path), { recursive: true });
  const real = await realpath(path);
  if (!(await stat(real)).isDirectory() || (await readdir(real)).length > 0) throw new Error(`${path} is not an empty folder`);
  await git(real, 'init', '--quiet', '-b', 'main');
  const identity = [...(await fallback(real, 'user.name', 'Relay')), ...(await fallback(real, 'user.email', 'relay@localhost'))];
  await git(real, ...identity, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Initial commit');
  return real;
}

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

const CLONE_TIMEOUT_MS = 300_000;
/** Only these remotes are cloned: never `file://`, `ext::`, a local path or anything git would read as an option. */
const CLONE_URL = /^(?:https:\/\/[^\s/@]+(?::[^\s/@]*@|@)?[^\s/@]*\/\S+|ssh:\/\/\S+\/\S+|git@[\w.-]+:\S+)$/;
/** Host git config the clone runs with, over anything the host sets: no hook, fsmonitor or `ext::` command ever runs. */
const SAFE_CLONE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never'];
const FOLDER_NAME = /^[A-Za-z0-9_][\w.-]*$/;
const BRANCH_NAME = /^[A-Za-z0-9_][\w./-]*$/;

/** The URL with any `user:password@` removed, so git's messages can be shown without leaking a token. */
const redact = (text: string): string => text.replace(/(\w+:\/\/)[^/\s@]+@/g, '$1');

/** The folder a clone lands in when the owner names none: the URL's last path segment without `.git`. */
function defaultFolder(url: string): string {
  return url.replace(/\/+$/, '').split(/[/:]/).at(-1)?.replace(/\.git$/, '') ?? '';
}

function cloneFailure(error: unknown): Error {
  const failure = error as { stderr?: unknown; killed?: unknown; message?: unknown };
  if (failure.killed === true) return new Error(`Cloning timed out after ${CLONE_TIMEOUT_MS / 60_000} minutes: check the URL and the network, then try again`);
  const detail = redact(typeof failure.stderr === 'string' && failure.stderr.trim() !== '' ? failure.stderr.trim() : String(failure.message));
  if (/Authentication failed|could not read Username|Permission denied|Host key verification failed|terminal prompts disabled/i.test(detail)) {
    return new Error(`Git could not sign in to that repository (${detail}). Relay cannot prompt: use a URL that works non-interactively, such as an SSH URL with a key the host has, or an HTTPS URL with a token`);
  }
  return new Error(`Cloning failed: ${detail}`);
}

/** Refuses a URL, folder or branch that is not allowed, before anything touches the disk; returns the folder to use. */
function validateClone(url: string, folder: string | undefined, branch: string | undefined): string {
  if (!CLONE_URL.test(url)) throw new Error('Clone URL must start with https://, ssh:// or git@ (local paths and other transports are not allowed)');
  const name = folder ?? defaultFolder(url);
  if (!FOLDER_NAME.test(name) || name === '..') throw new Error(`"${name}" is not a valid folder name: use one plain name without slashes`);
  if (branch !== undefined && (!BRANCH_NAME.test(branch) || branch.includes('..'))) throw new Error(`"${branch}" is not a valid branch name`);
  return name;
}

/**
 * Clones `url` into `projectsRoot/<folder>` (the URL's own name when no folder is given) and returns the real path.
 * Only https, ssh and `git@` remotes are accepted, the folder must be a single new name inside the root, and git
 * never prompts and gives up after 5 minutes; whatever a failed clone leaves behind is removed.
 */
export async function cloneRepository(request: { url: string; projectsRoot: string; folder?: string | undefined; branch?: string | undefined }): Promise<string> {
  const { url, projectsRoot, branch } = request;
  const folder = validateClone(url, request.folder, branch);
  await mkdir(absolute(projectsRoot), { recursive: true });
  const root = await realpath(projectsRoot);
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
    await run('git', [...SAFE_CLONE_CONFIG, 'clone', '--quiet', ...(branch === undefined ? [] : ['--branch', branch]), '--', url, destination], {
      cwd: root, timeout: CLONE_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8',
      env: { ...withoutHostSecrets(process.env), GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: sshCommand },
    });
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw cloneFailure(error);
  }
  return realpath(destination);
}
