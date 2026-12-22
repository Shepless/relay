// The checks a repository suggests, found read-only (nothing is run, written or saved) and offered as advice only while the
// owner decides. What one folder's manifests name is `detectDirectory`'s rule, shared with the server's folder inspection;
// this reads the folders synchronously. The root decides alone; only a root without a check is searched, one folder deep (two
// under `apps/`, `services/` and the like).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DETECTION_TEXT_FILES, detectDirectory, isDetectionMarker, isProjectFolder, MAX_DETECT_SUBFOLDERS, MAX_PROJECT_CHECKS, MONOREPO_FOLDERS, normalizeCheckCwd,
  type DirectoryFiles, type ProjectCheck,
} from '@relay-v3/contract';

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** What `dir` holds of the files `detectDirectory` reads: one listing, then only the manifests' own text. */
function readDirectory(dir: string): DirectoryFiles {
  let present: Set<string>;
  try {
    present = new Set(readdirSync(dir));
  } catch {
    return {};
  }
  const files: Record<string, string> = {};
  for (const name of present) if (isDetectionMarker(name)) files[name] = '';
  for (const file of DETECTION_TEXT_FILES) {
    // A manifest that cannot be read counts as absent.
    const text = present.has(file) ? readText(join(dir, file)) : undefined;
    if (text !== undefined) files[file] = text;
  }
  return files;
}

/** The real, visible, non-ignored folders directly under `dir`, sorted by name (UTF-16 order, the same on every host), up to the cap. */
function projectFolders(dir: string): string[] {
  try {
    // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && isProjectFolder(entry.name))
      .map((entry) => entry.name).sort().slice(0, MAX_DETECT_SUBFOLDERS);
  } catch {
    return [];
  }
}

/** Checks of the folders under `root`, a monorepo folder without its own check being searched one level further. */
function subfolderChecks(root: string): ProjectCheck[] {
  const checks: ProjectCheck[] = [];
  let nested = 0;
  const add = (folder: string): boolean => {
    const { check } = detectDirectory(readDirectory(join(root, folder)));
    const cwd = normalizeCheckCwd(folder);
    if (check !== null && cwd.ok && checks.length < MAX_PROJECT_CHECKS) checks.push({ cwd: cwd.cwd, command: check });
    return check !== null;
  };
  for (const folder of projectFolders(root)) {
    if (add(folder) || !MONOREPO_FOLDERS.has(folder)) continue;
    for (const child of projectFolders(join(root, folder))) {
      if (nested++ < MAX_DETECT_SUBFOLDERS) add(`${folder}/${child}`);
    }
  }
  return checks;
}

/** The checks the repository shows: its root check alone, else those of its subfolders; none when it shows none. */
export function detectProjectChecks(repoDir: string): ProjectCheck[] {
  const { check } = detectDirectory(readDirectory(repoDir));
  return check === null ? subfolderChecks(repoDir) : [{ cwd: '.', command: check }];
}
