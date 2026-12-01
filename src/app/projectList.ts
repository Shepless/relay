import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { relayDir } from '../utils/RelayHome';

/**
 * The projects the app works on (docs/plans/relay-app.md, A.2 and A.12), read by the main process and by each
 * project's engine. A project's id is a hash of its full folder path, so two folders with the same name never share
 * anything. Nothing here opens a store: the main process reads it before any engine is up.
 */
export interface ProjectEntry {
  id: string;
  root: string;
  name: string;
  addedAt: number;
}

/**
 * Canonicalizes a project path through symlinks (falling back to the deepest existing ancestor so adding a
 * not-yet-created path and re-adding it after creation produce the exact same id).
 */
export function canonicalProjectRoot(root: string): string {
  const resolved = path.resolve(root);
  const missing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Writes a file atomically via a sibling temp file and rename, so concurrent readers never see partial JSON. */
function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // (temp file was never created or already removed)
    }
    throw error;
  }
}

export function projectId(root: string): string {
  return crypto.createHash('sha1').update(canonicalProjectRoot(root)).digest('hex').slice(0, 12);
}

/** `~/.relay/projects/<id>/`: the project's store, log, lock, backups and records. */
export function projectHome(id: string): string {
  return path.join(relayDir(), 'projects', id);
}

const listPath = () => path.join(relayDir(), 'projects.json');

export function listProjects(): ProjectEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(listPath(), 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as ProjectEntry[]).filter((entry) => typeof entry?.root === 'string' && typeof entry?.id === 'string') : [];
  } catch {
    return [];
  }
}

/** Adds a project (once: adding the same folder again returns the entry it already has). */
export function addProject(root: string, now = Date.now()): ProjectEntry {
  const resolved = canonicalProjectRoot(root);
  const id = projectId(resolved);
  const list = listProjects();
  const known = list.find((entry) => entry.id === id || canonicalProjectRoot(entry.root) === resolved);
  if (known) {
    return known;
  }
  const entry: ProjectEntry = { id, root: resolved, name: path.basename(resolved), addedAt: now };
  writeAtomic(listPath(), JSON.stringify([...list, entry], null, 2));
  // (a folder removed with its data kept is the same project again: its data is found by its id, the folder's)
  forgetRemoved(entry.id);
  return entry;
}

/**
 * Takes a project out of Relay's list (A.12). Only the list changes: its folder is never touched, and its store,
 * chats and records stay in `~/.relay/projects/<id>/`, so adding the same folder again brings it all back.
 */
export function removeProject(id: string): ProjectEntry | undefined {
  const list = listProjects();
  const gone = list.find((entry) => entry.id === id);
  if (!gone) {
    return undefined;
  }
  writeAtomic(listPath(), JSON.stringify(list.filter((entry) => entry.id !== id), null, 2));
  return gone;
}

/**
 * Projects taken out of Relay with their data kept (the owner, 2026-11-30, docs/design/mockups/question-cards.html,
 * B3): the project menu lists them under "Removed · data kept", each with "Add it again". Adding the same folder
 * again finds the kept data by the folder (its id is the folder's), and takes it off this list.
 */
const removedPath = () => path.join(relayDir(), 'removed.json');

export function removedProjects(): ProjectEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(removedPath(), 'utf8')) as unknown;
    const listed = new Set(listProjects().map((entry) => entry.id));
    // (only while its data is still there, and while it is not in Relay's list again)
    return Array.isArray(parsed) ? (parsed as ProjectEntry[]).filter((entry) => typeof entry?.root === 'string' && typeof entry?.id === 'string' && !listed.has(entry.id) && fs.existsSync(projectHome(entry.id))) : [];
  } catch {
    return [];
  }
}

function writeRemoved(list: ProjectEntry[]): void {
  writeAtomic(removedPath(), JSON.stringify(list, null, 2));
}

/** A project removed with its data kept: listed to be added again. */
export function rememberRemoved(entry: ProjectEntry): void {
  writeRemoved([...removedProjects().filter((one) => one.id !== entry.id), entry]);
}

/** Taken off the list of removed projects: it was added again, or its data was deleted. */
export function forgetRemoved(id: string): void {
  if (fs.existsSync(removedPath())) {
    writeRemoved(removedProjects().filter((one) => one.id !== id));
  }
}

/**
 * Deletes Relay's data for a project, completely: `<home>/projects/<id>` (its store, log, records, backups and kept
 * work) and its place on the list of removed projects. Only once its engine is gone. Its build copies were removed by
 * its engine (src/app/engine/removal.ts); its folder is never touched.
 */
export function forgetProjectData(id: string): void {
  if (!/^[0-9a-f]{12}$/.test(id)) {
    return;
  }
  fs.rmSync(projectHome(id), { recursive: true, force: true });
  forgetRemoved(id);
}

/**
 * What the window showed last: one project, or every project together ('all'), and the project it shows when that
 * is all of them (its chats, agents and settings). Kept in Relay's own folder so Relay opens where it was left.
 */
export interface WindowPlace {
  shown: string;
  project: string | null;
}

const placePath = () => path.join(relayDir(), 'window.json');

/** Where the window opens: as it was left, when what it showed is still a project; else the first project. */
export function windowPlace(projects: ProjectEntry[]): WindowPlace {
  let saved: Partial<WindowPlace> = {};
  try {
    saved = JSON.parse(fs.readFileSync(placePath(), 'utf8')) as Partial<WindowPlace>;
  } catch {
    // (nothing saved yet: the first project)
  }
  const known = (id: unknown): id is string => typeof id === 'string' && projects.some((entry) => entry.id === id);
  const project = known(saved.project) ? saved.project : known(saved.shown) ? saved.shown : (projects[0]?.id ?? null);
  const shown = saved.shown === 'all' && projects.length > 1 ? 'all' : (project ?? 'all');
  return { shown, project };
}

export function saveWindowPlace(place: WindowPlace): void {
  try {
    writeAtomic(placePath(), JSON.stringify(place));
  } catch {
    // (where the window was is a convenience: Relay opens on the first project without it)
  }
}
