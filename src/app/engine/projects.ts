import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { relayDir } from '../../utils/RelayHome';

/**
 * The projects the app works on, and where each one's own things live (docs/plans/relay-app.md, A.2 and A.12).
 * A project's id is a hash of its full folder path, so two folders with the same name never share anything.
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
    return Array.isArray(parsed) ? (parsed as ProjectEntry[]).filter((entry) => typeof entry?.root === 'string') : [];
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
 * Only one engine may open a project's store. The lock names the process holding it; a lock whose process is
 * gone is taken over. Returns a release function, or the pid that holds it.
 */
export function lockProject(id: string, pid = process.pid): { ok: true; release(): void } | { ok: false; heldBy: number } {
  const file = path.join(projectHome(id), 'lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let tries = 0; tries < 2; tries++) {
    try {
      fs.writeFileSync(file, String(pid), { flag: 'wx' });
      return { ok: true, release: () => fs.rmSync(file, { force: true }) };
    } catch {
      const holder = Number(fs.readFileSync(file, 'utf8').trim());
      if (holder && holder !== pid && alive(holder)) {
        return { ok: false, heldBy: holder };
      }
      fs.rmSync(file, { force: true });
    }
  }
  return { ok: false, heldBy: 0 };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The store the VS Code extension kept for this folder, if there is one: each folder under VS Code's
 * workspace storage has a `workspace.json` naming the folder it belongs to (A.11).
 */
export function findExtensionStore(root: string, storage = path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage')): string | undefined {
  const wanted = path.resolve(root);
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(storage);
  } catch {
    return undefined;
  }
  for (const folder of folders) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(storage, folder, 'workspace.json'), 'utf8')) as { folder?: string };
      if (!meta.folder?.startsWith('file://') || path.resolve(decodeURIComponent(new URL(meta.folder).pathname)) !== wanted) {
        continue;
      }
      const store = path.join(storage, folder, 'shepless.relay', 'relay.db');
      if (fs.existsSync(store)) {
        return store;
      }
    } catch {
      // (a folder without a readable workspace.json is not one of ours)
    }
  }
  return undefined;
}

/**
 * The project's store, `~/.relay/projects/<id>/relay.db`. The first time, the extension's store is copied in
 * whole and consistent (SQLite's own VACUUM INTO, read-only on the original, which is never written).
 */
export function prepareStore(entry: ProjectEntry): { path: string; copiedFrom?: string } {
  const target = path.join(projectHome(entry.id), 'relay.db');
  if (fs.existsSync(target)) {
    return { path: target };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const source = findExtensionStore(entry.root);
  if (!source) {
    return { path: target };
  }
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  forgetExtensionProcesses(target);
  return { path: target, copiedFrom: source };
}

/**
 * The processes the extension's store lists are the extension's own, perhaps running now: an engine starting on
 * the copy would take them for its own leftovers and stop them. The copy forgets them.
 */
export function forgetExtensionProcesses(store: string): void {
  const db = new DatabaseSync(store);
  try {
    db.exec('DELETE FROM processes');
  } catch {
    // (a store from before processes were recorded has none to forget)
  } finally {
    db.close();
  }
}
