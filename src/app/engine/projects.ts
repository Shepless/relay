import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectHome, type ProjectEntry } from '../projectList';

// (the list of projects is read by the main process too, before any store is open: it lives where both can use it)
export { addProject, listProjects, projectHome, projectId, type ProjectEntry } from '../projectList';

/**
 * Only one engine may open a project's store. The lock names the process holding it; a lock whose process is
 * gone is taken over. Returns a release function, or the pid that holds it.
 */
export function lockProject(id: string, pid = process.pid): { ok: true; release(): void } | { ok: false; heldBy: number } {
  const file = path.join(projectHome(id), 'lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(file, String(pid), { flag: 'wx' });
      return {
        ok: true,
        release: () => {
          try {
            if (Number(fs.readFileSync(file, 'utf8').trim()) === pid) {
              fs.rmSync(file, { force: true });
            }
          } catch {
            // (already removed)
          }
        },
      };
    } catch {
      let holder = 0;
      try {
        holder = Number(fs.readFileSync(file, 'utf8').trim());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        return { ok: false, heldBy: 0 };
      }
      if (holder && holder !== pid && alive(holder)) {
        return { ok: false, heldBy: holder };
      }
      try {
        if (Number(fs.readFileSync(file, 'utf8').trim()) === holder) {
          fs.rmSync(file, { force: true });
        }
      } catch {
        // (removed concurrently; retry)
      }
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
export function prepareStore(entry: ProjectEntry): { path: string; copiedFrom?: string; /** The project is new to Relay: it had no store here, and none from the extension. */ fresh: boolean } {
  const target = path.join(projectHome(entry.id), 'relay.db');
  if (fs.existsSync(target)) {
    return { path: target, fresh: false };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const source = findExtensionStore(entry.root);
  if (!source) {
    return { path: target, fresh: true };
  }
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  forgetExtensionProcesses(target);
  // (and the pictures and long outputs its rows name, kept beside it)
  const blobs = path.join(path.dirname(source), 'blobs');
  if (fs.existsSync(blobs)) {
    fs.cpSync(blobs, path.join(path.dirname(target), 'blobs'), { recursive: true });
  }
  return { path: target, copiedFrom: source, fresh: false };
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
