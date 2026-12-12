// The project's kept files: reports (Markdown) and designs (HTML) kept from a title, and where each of the 5 kinds lives on disk.
import { recordKindOf } from '@relay-v3/contract';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

/** A file name for `title`: lowercase words joined by dashes. */
const fileName = (title: string, extension: string): string =>
  `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'untitled'}.${extension}`;

/** Keeps a report or design titled `title` in `recordsDir`; answers its path there ("reports/x.md", "designs/x.html"). */
export async function keepRecord(recordsDir: string, type: 'report' | 'design', title: string, content: string): Promise<string> {
  const [folder, extension] = type === 'report' ? ['reports', 'md'] : ['designs', 'html'];
  const name = fileName(title, extension);
  await mkdir(join(recordsDir, folder), { recursive: true });
  await writeFile(join(recordsDir, folder, name), content);
  return `${folder}/${name}`;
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
