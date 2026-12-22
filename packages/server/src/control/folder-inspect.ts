// What the add-project wizard shows of a folder before it is added: whether it is a git repository, its name, branches
// and checks as its manifests declare them, its local `.env*` and AI instruction files and any legacy `.relay/`.
// Read-only, and async so a slow disk never stalls the server.
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  AI_DOC_FILES, DETECTION_TEXT_FILES, detectDirectory, isDetectionMarker, isProjectFolder, MAX_DETECT_SUBFOLDERS, MAX_PROJECT_CHECKS, MONOREPO_FOLDERS,
  normalizeCheckCwd, type DirectoryFiles, type LegacyRelay, type ProjectCheck,
} from '@relay-v3/contract';
import { readLegacyRelay } from '@relay-v3/storage';
import { checkRepository, git } from './projects';

export interface FolderInspection {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly checkCommand: string | null;
  /** The root's check, else the checks of its subfolders; empty when none. */
  readonly detectedChecks: readonly ProjectCheck[];
  readonly branches: readonly string[];
  readonly envFiles: readonly string[];
  readonly aiDocFiles: readonly (typeof AI_DOC_FILES)[number][];
  readonly legacyRelay: LegacyRelay | null;
}

const MAX_BRANCHES = 200;
const MAX_ENV_FILES = 32;
/** A local environment file; the committed templates beside one hold no settings of this machine. */
const ENV_FILE = /^\.env(\..+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/;

/** `~` and `~/…` mean the server host's home; anything else is returned as given. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') return home;
  return path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

/** What one folder holds of the files `detectDirectory` reads: one listing, then only the manifests' own text. */
async function readDirectory(dir: string): Promise<DirectoryFiles> {
  const present = new Set(await readdir(dir).catch(() => [] as string[]));
  const files: Record<string, string> = {};
  for (const name of present) if (isDetectionMarker(name)) files[name] = '';
  await Promise.all(
    DETECTION_TEXT_FILES.filter((file) => present.has(file)).map(async (file) => {
      // A manifest that cannot be read counts as absent.
      const text = await readFile(join(dir, file), 'utf8').catch(() => null);
      if (text !== null) files[file] = text;
    }),
  );
  return files;
}

/** The real, visible, non-ignored folders directly under `dir`, sorted by name (UTF-16 order, the same on every host), up to the cap. */
async function projectFolders(dir: string): Promise<string[]> {
  // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && isProjectFolder(entry.name)).map((entry) => entry.name).sort().slice(0, MAX_DETECT_SUBFOLDERS);
}

/** The folders directly under `root`, and under each monorepo folder among them, as paths within it. */
async function workspaceFolders(root: string): Promise<string[]> {
  const top = await projectFolders(root);
  const nested = await Promise.all(top.filter((folder) => MONOREPO_FOLDERS.has(folder))
    .map(async (folder) => (await projectFolders(join(root, folder))).map((child) => `${folder}/${child}`)));
  return [...top, ...nested.flat().slice(0, MAX_DETECT_SUBFOLDERS)];
}

/** Checks of `folders`, a monorepo folder's own check standing for everything under it, sorted by folder, up to the cap. */
async function subfolderChecks(root: string, folders: readonly string[]): Promise<ProjectCheck[]> {
  const found = await Promise.all(folders.map(async (folder) => ({ folder, check: detectDirectory(await readDirectory(join(root, folder))).check })));
  const checked = new Set(found.filter(({ check }) => check !== null).map(({ folder }) => folder));
  const checks: ProjectCheck[] = [];
  for (const { folder, check } of found.sort((a, b) => (a.folder < b.folder ? -1 : 1))) {
    const cwd = normalizeCheckCwd(folder);
    const parent = folder.slice(0, Math.max(0, folder.indexOf('/')));
    if (check !== null && cwd.ok && !checked.has(parent)) checks.push({ cwd: cwd.cwd, command: check });
    if (checks.length >= MAX_PROJECT_CHECKS) break;
  }
  return checks;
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
  const root = detectDirectory(await readDirectory(top));
  const folders = await workspaceFolders(top);
  // A root check decides the repository alone; only a root without one is searched for subfolder checks.
  const detectedChecks = root.check === null ? await subfolderChecks(top, folders) : [{ cwd: '.', command: root.check }];
  const [branches, env, aiDocs, legacyRelay] = await Promise.all([localBranches(top, branch), envFiles(top, folders), aiDocFiles(top), readLegacyRelay(top)]);
  return {
    path: top, name: root.name ?? basename(top), branch, checkCommand: root.check, detectedChecks,
    branches, envFiles: env, aiDocFiles: aiDocs, legacyRelay,
  };
}
