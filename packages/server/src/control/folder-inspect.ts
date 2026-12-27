// What the add-project wizard shows of a folder before it is added: whether it is a git repository, its name, branches
// and checks as its manifests declare them, its local `.env*` and AI instruction files, any legacy `.relay/` and its
// environment file. Read-only (the file's setup script is never run), and async so a slow disk never stalls the server.
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { text } from 'node:stream/consumers';
import {
  AI_DOC_FILES, CONVENTIONAL_FOLDERS, DETECTION_TEXT_FILES, detectDirectory, ENVIRONMENT_FILE, ENVIRONMENT_LIMITS, findSubfolders, isDetectionMarker,
  parseEnvironment, planProjectChecks, subfolderSearch,
  type DirectoryFiles, type FolderSearch, type FoundFolders, type InspectedEnvironment, type LegacyRelay, type ProjectCheck,
} from '@relay-v3/contract';
import { readLegacyRelay } from '@relay-v3/storage';
import { checkRepository, git } from './projects';

export interface FolderInspection {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  /** The root's checks, its subfolders', or both for a workspace; empty when none. */
  readonly detectedChecks: readonly ProjectCheck[];
  readonly branches: readonly string[];
  readonly envFiles: readonly string[];
  readonly aiDocFiles: readonly (typeof AI_DOC_FILES)[number][];
  readonly legacyRelay: LegacyRelay | null;
  /** Absent when the repository has no environment file. */
  readonly environment?: InspectedEnvironment;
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

/** The names of the real folders directly under `dir`. */
async function foldersIn(dir: string): Promise<string[]> {
  // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function projectFolders(root: string, search: FolderSearch): Promise<FoundFolders> {
  const walk = findSubfolders(search);
  let step = walk.next();
  while (step.done !== true) step = walk.next(await foldersIn(join(root, step.value)));
  return step.value;
}

/** The checks the repository shows (`planProjectChecks`); `conventional` is what `CONVENTIONAL_FOLDERS` found, so it is not searched twice. */
async function detectChecks(top: string, root: DirectoryFiles, conventional: FoundFolders): Promise<ProjectCheck[]> {
  const search = subfolderSearch(root);
  if (search === null) return planProjectChecks(root, []);
  const { folders, complete } = search === CONVENTIONAL_FOLDERS ? conventional : await projectFolders(top, search);
  return planProjectChecks(root, await Promise.all(folders.map(async (folder) => ({ folder, files: await readDirectory(join(top, folder)) }))), complete);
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

/** The environment file as written; a link or other non-file is refused rather than followed out of the repository. */
async function readEnvironment(top: string): Promise<InspectedEnvironment | undefined> {
  const path = join(top, ENVIRONMENT_FILE);
  try {
    if (!(await lstat(path)).isFile()) return { status: 'invalid', reason: `${ENVIRONMENT_FILE} must be a regular file` };
    // one byte past the limit is enough for the parser to refuse an oversized file
    const parsed = parseEnvironment(await text(createReadStream(path, { end: ENVIRONMENT_LIMITS.bytes })));
    if (!parsed.ok) return { status: 'invalid', reason: parsed.reason };
    const { os, arch, requires, setup } = parsed.value;
    return {
      status: 'valid', os: [...os],
      ...(arch === undefined ? {} : { arch: [...arch] }), ...(requires === undefined ? {} : { requires: [...requires] }), ...(setup === undefined ? {} : { setup }),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { status: 'invalid', reason: `${ENVIRONMENT_FILE} could not be read` };
  }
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
  const root = await readDirectory(top);
  const conventional = await projectFolders(top, CONVENTIONAL_FOLDERS);
  const detectedChecks = await detectChecks(top, root, conventional);
  const [branches, env, aiDocs, legacyRelay, environment] = await Promise.all([
    localBranches(top, branch), envFiles(top, conventional.folders), aiDocFiles(top), readLegacyRelay(top), readEnvironment(top),
  ]);
  return {
    path: top, name: detectDirectory(root).name ?? basename(top), branch, detectedChecks,
    branches, envFiles: env, aiDocFiles: aiDocs, legacyRelay, ...(environment === undefined ? {} : { environment }),
  };
}
