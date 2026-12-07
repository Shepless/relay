// Where a project's checkout is, and the checks every project-scoped request passes: a well-formed project id and a
// file path that stays inside the checkout. Only `node:*` modules may be imported here.
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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

/** `file` resolved inside `checkout`, refused when it is absolute or climbs out of it. */
export function insideCheckout(checkout: string, file: string): string {
  const full = resolve(checkout, file);
  const rel = relative(checkout, full);
  if (file === '' || isAbsolute(file) || rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Refusal(400, `${file} must be a file inside the project`);
  }
  return full;
}
