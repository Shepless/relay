// What the add-project wizard shows of a folder before it is added: whether it is a git repository, and its name,
// branch and check command as its manifest declares them. Read-only, and async so a slow disk never stalls the server.
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DETECTION_MARKER_FILES, DETECTION_TEXT_FILES, detectDirectory, IGNORED_SUBFOLDERS, MAX_DETECT_SUBFOLDERS, MAX_PROJECT_CHECKS, normalizeCheckCwd, type DirectoryFiles, type ProjectCheck } from '@relay-v3/contract';
import { checkRepository, git } from './projects';

export interface FolderInspection {
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly checkCommand: string | null;
  /** The root's check, else the checks of its immediate subfolders; empty when none. */
  readonly detectedChecks: readonly ProjectCheck[];
}

/** `~` and `~/…` mean the server host's home; anything else is returned as given. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') return home;
  return path.startsWith('~/') ? join(home, path.slice(2)) : path;
}

/** What one folder holds of the files `detectDirectory` reads: one listing, then only the manifests' own text. */
async function readDirectory(dir: string): Promise<DirectoryFiles> {
  const present = new Set(await readdir(dir).catch(() => [] as string[]));
  const files: Record<string, string> = {};
  for (const marker of DETECTION_MARKER_FILES) if (present.has(marker)) files[marker] = '';
  await Promise.all(
    DETECTION_TEXT_FILES.filter((file) => present.has(file)).map(async (file) => {
      // A manifest that cannot be read counts as absent.
      const text = await readFile(join(dir, file), 'utf8').catch(() => null);
      if (text !== null) files[file] = text;
    }),
  );
  return files;
}

/** Checks of the real, visible, non-ignored folders directly under `root`, sorted by name, up to the caps. */
async function subfolderChecks(root: string): Promise<ProjectCheck[]> {
  // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_SUBFOLDERS.has(entry.name))
    .map((entry) => entry.name)
    .sort() // default order is by UTF-16 code unit, the same on every host
    .slice(0, MAX_DETECT_SUBFOLDERS);
  const found = await Promise.all(names.map(async (folder) => ({ folder, check: detectDirectory(await readDirectory(join(root, folder))).check })));
  const checks: ProjectCheck[] = [];
  for (const { folder, check } of found) {
    const cwd = normalizeCheckCwd(folder);
    if (check !== null && cwd.ok) checks.push({ cwd: cwd.cwd, command: check });
    if (checks.length >= MAX_PROJECT_CHECKS) break;
  }
  return checks;
}

/** Inspects the git repository's top folder at `path` (`~` expanded); throws, naming why, when it is not one. */
export async function inspectFolder(path: string, home?: string): Promise<FolderInspection> {
  const top = await checkRepository(expandHome(path, home));
  const branch = (await git(top, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '')).trim();
  const root = detectDirectory(await readDirectory(top));
  // A root check decides the repository alone; only a root without one is searched for subfolder checks.
  const detectedChecks = root.check === null ? await subfolderChecks(top) : [{ cwd: '.', command: root.check }];
  return { path: top, name: root.name ?? basename(top), branch: branch && branch !== 'HEAD' ? branch : null, checkCommand: root.check, detectedChecks };
}
