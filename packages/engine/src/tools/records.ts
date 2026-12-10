// The project's kept records beside the roadmap's: reports (Markdown) and designs (HTML), one file each, named from their title.
import { isRecordPath } from '@relay-v3/contract';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';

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

/**
 * Refuses `path` unless it names a record (`isRecordPath`) that is a file in `recordsDir` now, its real path (symlinks
 * followed) still inside the records folder: a link out of it never passes for a record.
 */
export async function assertSavedRecord(recordsDir: string, path: string): Promise<void> {
  const inside = isRecordPath(path) && await Promise.all([realpath(recordsDir), realpath(join(recordsDir, path))])
    .then(async ([root, file]) => file.startsWith(root + sep) && (await stat(file)).isFile(), () => false);
  if (!inside) throw new Error(`no saved record at ${path}`);
}
