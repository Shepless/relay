import * as fs from 'node:fs';
import * as path from 'node:path';
import { relativeInside } from '../shared/contracts/changes';
import type { ViewerFile } from '../shared/contracts/viewer';
import type { Runtime } from '../runtime/Runtime';
import { clean, findPage } from '../host/previewPage';
import { describe } from '../host/viewer';

/** Build and dependency folders a search for a file named by its end never looks in. */
const SKIPPED = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.venv', 'venv', '__pycache__']);

/**
 * Files under `folder` whose path ends with `tail`, without an editor's search: the folder is walked, skipping build
 * and dependency folders, and stops at `limit` found or after 20,000 entries.
 */
export async function searchFolder(folder: string, tail: string, limit = 50): Promise<string[]> {
  const found: string[] = [];
  const wanted = tail.split(/[\\/]/).filter(Boolean).join(path.sep);
  const queue = [folder];
  let seen = 0;
  while (queue.length && found.length < limit && seen < 20_000) {
    const dir = queue.shift() as string;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen++;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) {
          queue.push(full);
        }
      } else if (entry.isFile() && (full === path.join(folder, wanted) || full.endsWith(path.sep + wanted))) {
        found.push(full);
      }
    }
  }
  return found;
}

/**
 * Where a file a chat (or any Relay screen) names is, and what the Viewer says about it: the same in VS Code and in
 * the app. `folders` are the window's (or the project's) folders, `attachments` where Relay keeps attached files,
 * and `search` how files are found by the end of their path.
 */
export function viewerFiles(runtime: Runtime, options: { folders(): string[]; attachments: string; search(folder: string, tail: string): Promise<string[]> }) {
  /** Where a file that is nowhere was looked for, by the name it was asked for, for the Viewer to say. */
  const looked = new Map<string, string[]>();

  /**
   * Where a file is now. In turn: the path as given; in a job's copy that was removed, the same file in the project;
   * from the chat's folder, its jobs' copies and the folders; then by the end of its path. Undefined, with where it
   * looked, when it is nowhere.
   */
  async function resolve(target: string, from: { cwd?: string; sessionId?: string }): Promise<{ file: string | undefined; looked: string[] }> {
    const session = from.sessionId ? runtime.journal.getSession(from.sessionId) : undefined;
    const top = session?.parentSessionId ?? from.sessionId;
    const runs = from.sessionId ? runtime.orchestration.listRuns().filter((run) => run.coordinatorSessionId === from.sessionId || run.coordinatorSessionId === top) : [];
    const live = runs.map((run) => (run.worktreeId ? runtime.worktrees?.get(run.worktreeId) : undefined)).filter((copy) => copy?.state === 'ready');
    const folders = [from.cwd, session?.cwd, ...live.map((copy) => copy?.path).reverse(), ...options.folders()].filter((folder): folder is string => !!folder);
    // (every copy Relay has made, removed ones too: a file written in one is in the project once its work was added)
    const copies = runtime.worktrees?.list().map((copy) => ({ path: copy.path, repoRoot: copy.repoRoot })) ?? [];
    const file = await findPage(target, folders, copies, {
      exists: (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
      modified: (candidate) => fs.statSync(candidate).mtimeMs,
      search: options.search,
    });
    return { file, looked: [...new Set(folders)] };
  }

  /** In plain words, where a file is when that is not simply the project: a job's copy, or Relay's own storage. */
  function whereOf(file: string): string | null {
    const copy = runtime.worktrees?.list().find((candidate) => candidate.state === 'ready' && relativeInside(candidate.path, file) !== undefined && path.isAbsolute(file) && file.startsWith(candidate.path));
    if (copy) {
      const run = copy.runId ? runtime.orchestration.getRun(copy.runId) : undefined;
      return `In the copy of the project for ${run ? `"${run.objective.split('\n')[0].slice(0, 80)}"` : 'a job'}: not in your project yet.`;
    }
    if (file.startsWith(options.attachments)) {
      return 'A file you attached, kept by Relay.';
    }
    if (/[\\/]projects[\\/][^\\/]+[\\/]uploads[\\/]/.test(file)) {
      return 'A file you uploaded, staged by Relay.';
    }
    return null;
  }

  /** Whether the chat changed this file (and has not had it kept or undone): its changes can be shown. */
  async function changedIn(sessionId: string, file: string): Promise<boolean> {
    const session = runtime.journal.getSession(sessionId);
    const inside = session?.cwd ? relativeInside(session.cwd, file) : undefined;
    if (!inside) {
      return false;
    }
    const answer = await runtime.request('session.changes', { sessionId });
    return answer.ok && !!answer.value && answer.value.files.some((entry) => entry.path === inside);
  }

  return {
    resolve,
    whereOf,
    changedIn,
    /** Finds a file to show: the file when it is somewhere, else the name asked for, with where it was looked for remembered. */
    async find(target: string, from: { cwd?: string; sessionId?: string }): Promise<{ file: string | undefined; shown: string; looked: string[] }> {
      const cleaned = clean(target);
      const found = await resolve(cleaned, from);
      if (found.file) {
        looked.delete(found.file);
      } else {
        looked.set(cleaned, found.looked);
      }
      return { file: found.file, shown: found.file ?? cleaned, looked: found.looked };
    },
    /** Forgets where a file was looked for (it is somewhere now). */
    found(file: string): void {
      looked.delete(file);
    },
    /** Whether a name was looked for and is nowhere. */
    missing(file: string): boolean {
      return looked.has(file);
    },
    /** What the Viewer shows about a file: where it was looked for, when it is nowhere. */
    async read(file: string, sessionId?: string): Promise<ViewerFile> {
      const where = looked.get(file);
      if (where) {
        return describe(file, { looked: where });
      }
      return describe(file, { where: whereOf(file), changed: sessionId ? await changedIn(sessionId, file) : false });
    },
    /** Where a chat changed a file, as the path inside its folder; undefined when the file is not in it. */
    insideChat(sessionId: string, file: string): { cwd: string; inside: string; agentName: string } | undefined {
      const session = runtime.journal.getSession(sessionId);
      const inside = session?.cwd ? relativeInside(session.cwd, file) : undefined;
      return session?.cwd && inside ? { cwd: session.cwd, inside, agentName: session.agentName } : undefined;
    },
  };
}
export type ViewerFiles = ReturnType<typeof viewerFiles>;
