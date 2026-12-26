// The checks a repository suggests, found read-only (nothing is run, written or saved) and offered as advice only while the
// owner decides. Which checks the folders' manifests add up to is `planProjectChecks`, shared with the server's folder
// inspection; this only reads the folders, synchronously: the root, then (when the plan asks) the project folders below it.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DETECTION_TEXT_FILES, findSubfolders, isDetectionMarker, planProjectChecks, subfolderSearch,
  type DirectoryFiles, type FolderSearch, type FoundFolders, type ProjectCheck,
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

/** The names of the real folders directly under `dir`. */
function foldersIn(dir: string): string[] {
  try {
    // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function projectFolders(root: string, search: FolderSearch): FoundFolders {
  const walk = findSubfolders(search);
  let step = walk.next();
  while (step.done !== true) step = walk.next(foldersIn(join(root, step.value)));
  return step.value;
}

/** The checks the repository shows (`planProjectChecks`); none when it shows none. */
export function detectProjectChecks(repoDir: string): ProjectCheck[] {
  const root = readDirectory(repoDir);
  const search = subfolderSearch(root);
  if (search === null) return planProjectChecks(root, []);
  const { folders, complete } = projectFolders(repoDir, search);
  return planProjectChecks(root, folders.map((folder) => ({ folder, files: readDirectory(join(repoDir, folder)) })), complete);
}
