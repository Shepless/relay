import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

/**
 * The folders macOS guards (it asks "Relay would like to access files in your Documents folder" for whatever an agent
 * of Relay's reads there), by their place in the home folder.
 */
export const GUARDED = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Public', nodePath.join('Library', 'Mobile Documents')];

/** Whether a folder is the home folder itself, the disk's root, or one of the guarded folders itself (not a project inside one). */
export function unsafeToWorkIn(folder: string, home = os.homedir()): boolean {
  const at = nodePath.resolve(folder);
  return at === nodePath.parse(at).root || at === nodePath.resolve(home) || GUARDED.some((guarded) => at === nodePath.join(home, guarded));
}

/** Whether a path is in one of the guarded folders (under the home folder), so that reading it would make macOS ask. */
export function inGuarded(file: string, home = os.homedir()): boolean {
  const relative = nodePath.relative(home, nodePath.resolve(file));
  return !relative.startsWith('..') && !nodePath.isAbsolute(relative) && GUARDED.some((guarded) => relative === guarded || relative.startsWith(`${guarded}${nodePath.sep}`));
}

/**
 * THE folder an agent or a tool process starts in (the owner, 2026-11-30: macOS permission prompts gone). The folder
 * it was given when that is a project folder or a build copy; never the home folder, the disk's root or a guarded
 * folder itself (Documents, Desktop, Downloads…), and never none (a process given none would start where Relay's own
 * process is). In their place: an empty folder of Relay's own, `relay-probe` in the system's temporary folder (never
 * guarded, and nothing in Relay's home is touched for it), made again whenever it is needed. Every
 * spawn of an agent or a tool goes through it (`NodeProcessSpawner.spawn`, the agent's session in `AcpAdapter`).
 */
export function workingFolder(cwd: string | null | undefined, home = os.homedir(), own = nodePath.join(os.tmpdir(), 'relay-probe')): string {
  if (cwd && !unsafeToWorkIn(cwd, home)) {
    return cwd;
  }
  fs.mkdirSync(own, { recursive: true });
  return own;
}
