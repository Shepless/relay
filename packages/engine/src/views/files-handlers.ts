// The `files.*` procedures: the project's files listed, Living Docs read and written, files deleted or cleaned up. Each goes through
// the engine's one file store; this file only shapes its answers to the contract and tells the caller what was deleted.
import type { RpcHandlerMap } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { previewCleanup, runCleanup } from '../files/cleanup';
import { readLivingDoc, saveLivingDoc } from '../files/docs';
import { deleteProjectFiles, listProjectFiles } from '../files/store';

type FilesHandlers = Pick<RpcHandlerMap, 'files.list' | 'files.readDoc' | 'files.saveDoc' | 'files.delete' | 'files.cleanup'>;

interface FilesPlaces {
  readonly conn: SqlConnection;
  /** The project's `records/`: its docs, reports, designs and screenshots (uploads are beside it). */
  readonly recordsDir: string;
  readonly now: () => number;
  /** Told which files a deletion removed, once it has: the chat cards that asked for them settle. */
  readonly onDeleted: (paths: readonly string[]) => void;
}

export function filesHandlers({ conn, recordsDir, now, onDeleted }: FilesPlaces): FilesHandlers {
  return {
    'files.list': ({ kind }) => listProjectFiles(conn, recordsDir, kind),
    'files.readDoc': async ({ path }) => {
      const { title, summary, alwaysInclude, body, bytes, mtimeMs } = await readLivingDoc(recordsDir, path);
      return { path, title, summary, alwaysInclude, body, bytes, mtimeMs };
    },
    'files.saveDoc': async (input) => {
      const { path, title, summary, alwaysInclude, bytes, mtimeMs } = await saveLivingDoc(recordsDir, input);
      return { path, title, summary, alwaysInclude, bytes, mtimeMs };
    },
    'files.delete': async ({ paths }) => {
      const deleted = await deleteProjectFiles(conn, recordsDir, paths, now);
      onDeleted(paths);
      return deleted;
    },
    'files.cleanup': async (input) => {
      if (input.op === 'preview') return previewCleanup(conn, recordsDir, now);
      const { deleted, freedBytes, buckets, retentionDays } = await runCleanup(conn, recordsDir, input.buckets, now);
      onDeleted(deleted);
      return { buckets, retentionDays, deleted: deleted.length, freedBytes };
    },
  };
}
