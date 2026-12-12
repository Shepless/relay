// Where a project's checkout is, and the checks every project-scoped request passes: a well-formed project id and a
// file path that stays inside the checkout. Only `node:*` modules may be imported here.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RunCommand } from './commands';

/** A request refused with an HTTP status; any other throw is answered 500. */
export class Refusal extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** The checkout folder of a project, or null when there is no such project. */
export type ProjectPath = (projectId: string) => string | null;

const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `projectId` is a well-formed project id. */
export const isValidProjectId = (projectId: string): boolean => PROJECT_ID.test(projectId);

/**
 * Reads a project's folder from `global.db`, one row per call, on a read-only connection opened for that call and
 * closed after it. Lookups are rare, and a connection kept open would read through stale WAL state once a rollback has
 * put a backed-up `global.db` back in place.
 */
export function globalDbProjects(globalDb: string): ProjectPath {
  return (projectId) => {
    if (!existsSync(globalDb)) return null;
    const db = new DatabaseSync(globalDb, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const row = db.prepare('SELECT path FROM projects WHERE id = ?').get(projectId) as { path?: unknown } | undefined;
      return typeof row?.path === 'string' ? row.path : null;
    } finally {
      db.close();
    }
  };
}

/** The project's checkout, refused when the id is malformed or names no project. */
export function checkoutOf(projectPath: ProjectPath, projectId: string): string {
  if (!PROJECT_ID.test(projectId)) throw new Refusal(400, 'Malformed project id');
  const path = projectPath(projectId);
  if (path === null) throw new Refusal(404, `No project ${projectId}`);
  return path;
}

/** `path` with every symlink resolved, or null when nothing is there. */
function realOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Whether a `relative()` result climbs out of its base or crosses onto another root. */
const climbs = (rel: string): boolean => rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);

/** Whether `real` is `root` itself or lies below it; both already symlink-free. */
function within(root: string, real: string): boolean {
  const rel = relative(root, real);
  return rel === '' || !climbs(rel);
}

/** The checkout with its symlinks resolved, refused when it is not there. */
function realCheckout(checkout: string): string {
  const root = realOf(checkout);
  if (root === null || statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Refusal(400, 'The project checkout is not a folder');
  }
  return root;
}

/**
 * `file` resolved inside `checkout`: refused when it is absolute, climbs out lexically, or (once every symlink on the
 * way is followed) is not a regular file inside the checkout's own real path. Answers the symlink-free path under `checkout`,
 * so what Docker is handed is what was checked, written as the project's registered path.
 */
export function insideCheckout(checkout: string, file: string): string {
  const refuse = (): never => {
    throw new Refusal(400, `${file} must be a file inside the project`);
  };
  const rel = relative(checkout, resolve(checkout, file));
  if (file === '' || isAbsolute(file) || rel === '' || climbs(rel)) refuse();
  const root = realCheckout(checkout);
  const real = realOf(resolve(root, file));
  if (real === null || !within(root, real) || real === root || statSync(real, { throwIfNoEntry: false })?.isFile() !== true) refuse();
  return resolve(checkout, relative(root, real as string));
}

/**
 * A build context resolved inside `checkout` (`'.'`, the default, is the checkout itself): refused when it is absolute,
 * climbs out, or (symlinks followed) is not a folder inside the checkout's real path. Answers the symlink-free path under `checkout`.
 */
export function contextInsideCheckout(checkout: string, context: string = '.'): string {
  const refuse = (): never => {
    throw new Refusal(400, `${context} must be a folder inside the project`);
  };
  const rel = relative(checkout, resolve(checkout, context));
  if (context === '' || isAbsolute(context) || climbs(rel)) refuse();
  const root = realCheckout(checkout);
  const real = realOf(resolve(root, context));
  if (real === null || !within(root, real) || statSync(real, { throwIfNoEntry: false })?.isDirectory() !== true) refuse();
  return resolve(checkout, relative(root, real as string));
}

const WORKTREE_LIST_MS = 10_000;

/** The folder Relay creates a project's git worktrees in. */
export type WorktreesRoot = (projectId: string) => string;

/**
 * `folder` as one of the project's vetted worktrees: its own checkout, or a folder `git worktree list` of that checkout
 * registers that also lies strictly inside the project's managed worktrees root. Git's list alone is not trusted, as a
 * project's own `.git/worktrees/*` entries can register any folder (`/` included). The registered checkout comes from
 * `global.db`, never the caller, and every side is compared as a real path, so a sibling folder, a climb or a symlink to
 * somewhere else is refused with 403. Answers the symlink-free path.
 */
export async function worktreeOf(projectPath: ProjectPath, worktreesRoot: WorktreesRoot, projectId: string, folder: string, run: RunCommand): Promise<string> {
  const checkout = checkoutOf(projectPath, projectId);
  if (!isAbsolute(folder)) throw new Refusal(400, 'A worktree folder must be an absolute path');
  const refuse = (): never => {
    throw new Refusal(403, `${folder} is not a worktree of this project`);
  };
  const real = realOf(folder);
  if (real === null || statSync(real, { throwIfNoEntry: false })?.isDirectory() !== true) return refuse();
  if (real === realCheckout(checkout)) return real;
  const managed = realOf(worktreesRoot(projectId));
  if (managed === null || real === managed || !within(managed, real)) return refuse();
  const listed = await run('git', ['-C', checkout, 'worktree', 'list', '--porcelain'], WORKTREE_LIST_MS);
  if (listed.code !== 0) return refuse();
  const registered = listed.output.split('\n').flatMap((line) => (line.startsWith('worktree ') ? [realOf(line.slice('worktree '.length))] : []));
  return registered.includes(real) ? real : refuse();
}
