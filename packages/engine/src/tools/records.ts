// The project's kept files: reports (Markdown) and designs (HTML) kept from a title, and where each of the 5 kinds lives on disk.
import { recordKindOf } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { changingRecords, indexRecord } from '../files/record-index';

/** A file name for `title`: lowercase words joined by dashes. */
const fileName = (title: string, extension: string, lane?: number): string =>
  `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'untitled'}${lane === undefined ? '' : `-lane-${lane + 1}`}.${extension}`;

/** Creates or overwrites `file`, refusing to write through a link. */
const WRITE_NO_LINK = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;

/** Keeps and indexes a report or design titled `title` in `recordsDir`; answers its path there ("reports/x.md", "designs/x.html").
 * A parallel lane passes its 0-based `lane` so same-titled saves from sibling lanes stay in separate files ("x-lane-2.md"); a single-model save omits it. */
export function keepRecord(conn: SqlConnection, recordsDir: string, type: 'report' | 'design', title: string, content: string, lane?: number): Promise<string> {
  const [folder, extension] = type === 'report' ? ['reports', 'md'] : ['designs', 'html'];
  return writeRecord(conn, recordsDir, `${folder}/${fileName(title, extension, lane)}`, content);
}

/** Creates or overwrites the report or design at exactly `path` ("reports/x.md") and indexes it; answers `path`. */
export function writeRecord(conn: SqlConnection, recordsDir: string, path: string, content: string): Promise<string> {
  const folder = dirname(path);
  return changingRecords(conn, async () => {
    await mkdir(join(recordsDir, folder), { recursive: true });
    if (!(await lstat(join(recordsDir, folder))).isDirectory()) throw new Error(`${folder} is not a folder`);
    const handle = await open(join(recordsDir, path), WRITE_NO_LINK);
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    await indexRecord(conn, recordsDir, path);
    return path;
  });
}

/** The owner's uploads folder: `uploads/` beside `records/` in the project's data folder, where uploads stayed when records were unified. */
export const projectUploadsDir = (recordsDir: string): string => join(dirname(recordsDir), 'uploads');

/**
 * Where project file `path` is on disk: under `uploads/` for an upload, else under `records/`. The root is the folder
 * a file of that kind must stay inside. Undefined when `path` names no project file.
 */
export function projectFileLocation(recordsDir: string, path: string): { readonly root: string; readonly file: string } | undefined {
  const kind = recordKindOf(path);
  if (kind === undefined) return undefined;
  const root = kind === 'upload' ? projectUploadsDir(recordsDir) : recordsDir;
  return { root, file: join(kind === 'upload' ? root : recordsDir, kind === 'upload' ? path.slice('uploads/'.length) : path) };
}

/**
 * Refuses `path` unless it names a project file (`recordKindOf`) that is a file on disk now, its real path (symlinks
 * followed) still inside its folder: a link out of it never passes for a record.
 */
export async function assertSavedRecord(recordsDir: string, path: string): Promise<void> {
  const location = projectFileLocation(recordsDir, path);
  const inside = location !== undefined && await Promise.all([realpath(location.root), realpath(location.file)])
    .then(async ([root, file]) => file.startsWith(root + sep) && (await stat(file)).isFile(), () => false);
  if (!inside) throw new Error(`no saved record at ${path}`);
}
