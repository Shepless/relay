import { isRecordPath, RECORD_FOLDER_KIND, RECORD_FOLDERS, recordUrlOf, type RecordKind } from '@relay-v3/contract';
import { useEffect, type ReactNode } from 'react';
import { useFileMeta } from './FileCard';
import { FileViewerModal } from './FileViewerModal';
import { Icon, type IconName } from './relay/Icon';

/** A project file: `docs/`, `reports/`, `designs/`, `qa/` (a Visual QA screenshot) or `uploads/<name>`. */
export interface RecordFile {
  readonly path: string;
  readonly url: string;
  readonly kind: RecordKind;
  readonly mtimeMs: number;
}

/** A kind's label and glyph: `icon` is the drawn glyph, `iconName` for a row (StatusRow) that draws its own. */
export const RECORD_KIND_STYLE: Readonly<Record<RecordKind, { readonly icon: ReactNode; readonly iconName: IconName; readonly label: string }>> = {
  report: { icon: <Icon name="file-text" />, iconName: 'file-text', label: 'Report' },
  design: { icon: <Icon name="globe" />, iconName: 'globe', label: 'Design' },
  screenshot: { icon: <Icon name="image" />, iconName: 'image', label: 'Screenshot' },
  doc: { icon: <Icon name="book-open" />, iconName: 'book-open', label: 'Doc' },
  upload: { icon: <Icon name="paperclip" />, iconName: 'paperclip', label: 'Upload' },
};

type Listed = { readonly entries: readonly { readonly name: string; readonly isDir: boolean; readonly mtimeMs: number }[] };

/** One records folder's files; a folder nothing was kept in yet does not exist, and reads as empty. */
async function listFolder(projectId: string, folder: (typeof RECORD_FOLDERS)[number]): Promise<RecordFile[]> {
  const response = await fetch(`${recordUrlOf(projectId, folder)}/`);
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`The ${folder} could not be listed (${response.status}).`);
  const { entries } = (await response.json()) as Listed;
  return entries.filter((entry) => !entry.isDir && isRecordPath(`${folder}/${entry.name}`)).map((entry) => {
    const path = `${folder}/${entry.name}`;
    return { path, url: recordUrlOf(projectId, path), kind: RECORD_FOLDER_KIND[folder], mtimeMs: entry.mtimeMs };
  });
}

/** Every kind of project file together, newest first (by name between equals, so the order is the same on every read). */
export async function listRecords(projectId: string): Promise<RecordFile[]> {
  const folders = await Promise.all(RECORD_FOLDERS.map((folder) => listFolder(projectId, folder)));
  return folders.flat().sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

/**
 * The viewer for an opened record: its type read by one `HEAD`, so a report renders as Markdown and a design in the
 * sandboxed frame. A failed read is handed to `onFail` (shown above the list) and closes the viewer.
 */
export function OpenedRecord({ record, onClose, onFail }: { readonly record: Pick<RecordFile, 'path' | 'url'>; readonly onClose: () => void; readonly onFail: (error: string) => void }) {
  const state = useFileMeta(record.url);
  const failure = state.status === 'failed' ? `${record.path}: ${state.error}` : null;
  useEffect(() => {
    if (failure === null) return;
    onFail(failure);
    onClose();
  }, [failure, onFail, onClose]);
  if (state.status !== 'ready') return null;
  return <FileViewerModal open onOpenChange={(open) => !open && onClose()} path={record.path} url={record.url} meta={state.meta} line={null} />;
}
