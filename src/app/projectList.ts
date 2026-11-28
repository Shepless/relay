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

export function projectId(root: string): string {
  return crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 12);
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
  const resolved = path.resolve(root);
  const list = listProjects();
  const known = list.find((entry) => entry.root === resolved);
  if (known) {
    return known;
  }
  const entry: ProjectEntry = { id: projectId(resolved), root: resolved, name: path.basename(resolved), addedAt: now };
  fs.mkdirSync(path.dirname(listPath()), { recursive: true });
  fs.writeFileSync(listPath(), JSON.stringify([...list, entry], null, 2));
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
  fs.writeFileSync(listPath(), JSON.stringify(list.filter((entry) => entry.id !== id), null, 2));
  return gone;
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
    fs.mkdirSync(path.dirname(placePath()), { recursive: true });
    fs.writeFileSync(placePath(), JSON.stringify(place));
  } catch {
    // (where the window was is a convenience: Relay opens on the first project without it)
  }
}
