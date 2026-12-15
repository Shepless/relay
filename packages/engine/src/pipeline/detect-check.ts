// The checks a repository suggests, found read-only (nothing is run, written or saved) and offered as advice only while the
// owner decides. What one folder's manifests name is `detectDirectory`'s rule, shared with the server's folder inspection;
// this reads the folders synchronously. The root decides alone; only a root without a check is searched, one folder deep.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DETECTION_MARKER_FILES, DETECTION_TEXT_FILES, detectDirectory, IGNORED_SUBFOLDERS, MAX_DETECT_SUBFOLDERS, MAX_PROJECT_CHECKS, normalizeCheckCwd,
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
  for (const marker of DETECTION_MARKER_FILES) if (present.has(marker)) files[marker] = '';
  for (const file of DETECTION_TEXT_FILES) {
    // A manifest that cannot be read counts as absent.
    const text = present.has(file) ? readText(join(dir, file)) : undefined;
    if (text !== undefined) files[file] = text;
  }
  return files;
}

/** Checks of the real, visible, non-ignored folders directly under `root`, sorted by name, up to the caps. */
function subfolderChecks(root: string): ProjectCheck[] {
  let entries;
  try {
    // `isDirectory()` is false for a symlink, so a link out of the repository is never followed.
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_SUBFOLDERS.has(entry.name))
    .map((entry) => entry.name)
    .sort() // default order is by UTF-16 code unit, the same on every host
    .slice(0, MAX_DETECT_SUBFOLDERS);
  const checks: ProjectCheck[] = [];
  for (const folder of names) {
    const { check } = detectDirectory(readDirectory(join(root, folder)));
    const cwd = normalizeCheckCwd(folder);
    if (check !== null && cwd.ok) checks.push({ cwd: cwd.cwd, command: check });
    if (checks.length >= MAX_PROJECT_CHECKS) break;
  }
  return checks;
}

/** The checks the repository shows: its root check alone, else those of its immediate subfolders; none when it shows none. */
export function detectProjectChecks(repoDir: string): ProjectCheck[] {
  const { check } = detectDirectory(readDirectory(repoDir));
  return check === null ? subfolderChecks(repoDir) : [{ cwd: '.', command: check }];
}
