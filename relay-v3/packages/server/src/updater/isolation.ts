// Option B, checked on the real files: what the `relay-agent` UID could reach, worked out from owner, group and mode
// bits the way the kernel does. Only `node:*` modules may be imported here.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** A UID and the groups it is in. */
export interface Identity {
  readonly uid: number;
  readonly gids: readonly number[];
}

/** The owner, group and mode of a path, and whether it is a folder: what `statSync` answers. */
interface Owned {
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  isDirectory(): boolean;
}

export type StatOf = (path: string) => Owned;

const READ = 4;
const WRITE = 2;
const SEARCH = 1;

/** The rwx bits of `path` that apply to `who`: owner's, else group's, else everyone's; root gets them all. */
function bitsFor(path: string, who: Identity, stat: StatOf = statSync): number {
  if (who.uid === 0) return READ | WRITE | SEARCH;
  const { uid, gid, mode } = stat(path);
  if (uid === who.uid) return (mode >> 6) & 7;
  if (who.gids.includes(gid)) return (mode >> 3) & 7;
  return mode & 7;
}

/**
 * Whether `who` could open `path` to read or to write (create, for a folder), counting the search bit on every folder
 * from `root` down. A refusal here is what the kernel answers with `EACCES`.
 */
export function mayAccess(root: string, path: string, who: Identity, want: 'read' | 'write', stat: StatOf = statSync): boolean {
  const steps = relative(root, path).split(sep).filter(Boolean);
  let folder = root;
  for (const step of [undefined, ...steps.slice(0, -1)]) {
    if (step !== undefined) folder = join(folder, step);
    if ((bitsFor(folder, who, stat) & SEARCH) === 0) return false;
  }
  const bits = bitsFor(path, who, stat);
  if (want === 'read') return (bits & READ) !== 0;
  return (bits & WRITE) !== 0 && (!stat(path).isDirectory() || (bits & SEARCH) !== 0);
}

/** Relay's own databases under `home`: `global.db` and every `projects/<id>/project.db`. */
function databases(home: string): string[] {
  const projects = join(home, 'projects');
  const own = existsSync(projects) ? readdirSync(projects).map((id) => join(projects, id, 'project.db')) : [];
  return [join(home, 'global.db'), ...own].filter((file) => existsSync(file));
}

/**
 * Every Option B rule `home` breaks for `agent`: the agent may neither list nor enter Relay's home, nor read or write
 * any of its databases. Empty when the layout is sound.
 */
export function optionBFaults(home: string, agent: Identity): string[] {
  const faults: string[] = [];
  // judged on home's own bits, whatever its parent allows: Option B must not lean on a folder Relay does not own
  if ((bitsFor(home, agent) & (READ | SEARCH)) !== 0) faults.push(`${home} is open to the agent UID (want mode 0700)`);
  for (const db of databases(home)) {
    if (mayAccess(home, db, agent, 'read') || mayAccess(home, db, agent, 'write')) faults.push(`${db} is reachable by the agent UID`);
  }
  return faults;
}
