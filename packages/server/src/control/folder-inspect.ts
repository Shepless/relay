// What the add-project wizard shows of a folder before it is added: whether it is a git repository, its name and branches,
// its local `.env*` and AI instruction files, and any legacy `.relay/`. Read-only, runs nothing from the repository, and
// async so a slow disk never stalls the server.
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { AI_DOC_FILES, isProjectFolder, MONOREPO_FOLDERS, type LegacyRelay } from '@relay-v3/contract';
import { readLegacyRelay } from '@relay-v3/storage';
import { checkRepository, git } from './projects';

export interface FolderInspection {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly branches: readonly string[];
  readonly envFiles: readonly string[];
  readonly aiDocFiles: readonly (typeof AI_DOC_FILES)[number][];
  readonly legacyRelay: LegacyRelay | null;
}

const MAX_BRANCHES = 200;
const MAX_ENV_FILES = 32;
const MAX_PROJECT_FOLDERS = 256;
/** A local environment file; the committed templates beside one hold no settings of this machine. */
const ENV_FILE = /^\.env(\..+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/;

/** `~` and `~/…` mean the server host's home; anything else is returned as given. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') return home;
  return path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

/** The names of the real folders directly under `dir`. */
async function foldersIn(dir: string): Promise<string[]> {
  // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** The project folders where projects usually are: the visible top folders, and those inside a monorepo folder (`apps/web`). */
async function projectFolders(root: string): Promise<string[]> {
  const top = (await foldersIn(root)).filter(isProjectFolder).sort().slice(0, MAX_PROJECT_FOLDERS);
  const nested = await Promise.all(top.filter((name) => MONOREPO_FOLDERS.has(name)).map(async (name) =>
    (await foldersIn(join(root, name))).filter(isProjectFolder).sort().map((child) => `${name}/${child}`)));
  return [...top, ...nested.flat()].slice(0, MAX_PROJECT_FOLDERS);
}

/**
 * The gitignored `.env*` files at the root and in its project folders: what a fresh worktree of it would lack. One git
 * does not ignore is left out, as a copy of it in a worktree would be committed with the slice's work.
 */
async function envFiles(top: string, folders: readonly string[]): Promise<string[]> {
  const found = await Promise.all(['', ...folders].map(async (folder) => {
    const entries = await readdir(join(top, folder), { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isFile() && ENV_FILE.test(entry.name) && !ENV_TEMPLATE.test(entry.name))
      .map((entry) => (folder === '' ? entry.name : `${folder}/${entry.name}`));
  }));
  const files = found.flat().sort().slice(0, MAX_ENV_FILES);
  if (files.length === 0) return [];
  const ignored = new Set((await git(top, '--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...files)).split('\0'));
  return files.filter((file) => ignored.has(file));
}

/** The AI instruction files at the root; a link counts when it leads to a file. */
async function aiDocFiles(top: string): Promise<(typeof AI_DOC_FILES)[number][]> {
  const present = await Promise.all(AI_DOC_FILES.map((file) => stat(join(top, file)).then((found) => found.isFile(), () => false)));
  return AI_DOC_FILES.filter((_, index) => present[index]);
}

/** The local branches by name, up to the cap; the checked-out one leads the list when the cap would have cut it. */
async function localBranches(top: string, current: string | null): Promise<string[]> {
  const listed = await git(top, 'for-each-ref', `--count=${MAX_BRANCHES}`, '--format=%(refname:lstrip=2)', 'refs/heads');
  const branches = listed.split('\n').filter(Boolean);
  if (current === null || branches.includes(current)) return branches;
  return [current, ...branches.slice(0, MAX_BRANCHES - 1)];
}

/** Inspects the git repository's top folder at `path` (`~` expanded); throws, naming why, when it is not one. */
export async function inspectFolder(path: string, home?: string): Promise<FolderInspection> {
  const top = await checkRepository(expandHome(path, home));
  const head = (await git(top, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '')).trim();
  const branch = head && head !== 'HEAD' ? head : null;
  const folders = await projectFolders(top);
  const [branches, env, aiDocs, legacyRelay] = await Promise.all([
    localBranches(top, branch), envFiles(top, folders), aiDocFiles(top), readLegacyRelay(top),
  ]);
  return { path: top, name: basename(top), branch, branches, envFiles: env, aiDocFiles: aiDocs, legacyRelay };
}
