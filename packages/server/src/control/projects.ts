// The project folders the control plane makes, reads and checks: plain fs and git, run asynchronously so a slow disk
// never stalls the server's event loop.
import { execFile } from 'node:child_process';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Runs git in `cwd` without a shell or a credential prompt; a failure throws with git's own message. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8' });
  return stdout;
}

function absolute(path: string): string {
  if (!isAbsolute(path)) throw new Error(`${path} is not an absolute path`);
  return path;
}

/** The folder's entries, folders first, then by name. */
export async function listFolder(path: string): Promise<{ name: string; isDir: boolean }[]> {
  const entries = await readdir(absolute(path), { withFileTypes: true });
  return entries
    .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }))
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
}

export async function makeFolder(path: string): Promise<void> {
  await mkdir(absolute(path), { recursive: true });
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
