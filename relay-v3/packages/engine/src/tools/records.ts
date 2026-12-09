// The project's kept records beside the roadmap's: reports (Markdown) and designs (HTML), one file each, named from their title.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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
