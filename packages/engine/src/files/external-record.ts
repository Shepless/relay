// Offline snapshots of external items (an issue, a ticket, a page): a sanitized Markdown file the owner and agents can read
// when the remote is unreachable. The file is written first and linked second, so a crash leaves at worst an unlinked
// file, never a link to nothing; the link then protects the file from clean-up (see `cleanup.ts`).
import { ExternalLinksStore, type NewExternalLink, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { changingRecords, indexRecord, unindexRecord } from './record-index';

/** A snapshot is a reference copy, not an archive: longer bodies are cut. */
const SNAPSHOT_MAX_CHARS = 200_000;
/** `wx` fails if the name exists, and `O_NOFOLLOW` refuses a planted link. */
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** Drops control characters (keeping tab and newlines) that could corrupt the file or a terminal, and bounds the length. */
const sanitizeSnapshot = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, SNAPSHOT_MAX_CHARS);

/**
 * Saves `content` as `reports/external_<uuid>.md` (a name no title-slugged report can take), then inserts `link` naming it.
 * If the insert fails the file is removed again. Answers the stored path.
 */
export function saveExternalSnapshot(conn: SqlConnection, recordsDir: string, links: ExternalLinksStore, link: Omit<NewExternalLink, 'id' | 'recordPath'>, content: string): Promise<string> {
  const id = randomUUID();
  const path = `reports/external_${id}.md`;
  return changingRecords(conn, async () => {
    await mkdir(join(recordsDir, 'reports'), { recursive: true });
    if (!(await lstat(join(recordsDir, 'reports'))).isDirectory()) throw new Error('reports is not a folder');
    const handle = await open(join(recordsDir, path), CREATE_NEW);
    try {
      await handle.writeFile(sanitizeSnapshot(content));
    } finally {
      await handle.close();
    }
    try {
      links.insert({ ...link, id, recordPath: path });
      await indexRecord(conn, recordsDir, path);
    } catch (error) {
      await unlink(join(recordsDir, path)).catch(() => undefined);
      unindexRecord(conn, path);
      throw error;
    }
    return path;
  });
}
