import type { RecordKind } from '@relay-v3/contract';
import { useEffect, type ReactNode } from 'react';
import { useFileMeta } from './FileCard';
import { FileViewerModal } from './FileViewerModal';
import { Icon, type IconName } from './relay/Icon';

/** A kind's label and glyph: `icon` is the drawn glyph, `iconName` for a row (StatusRow) that draws its own. */
export const RECORD_KIND_STYLE: Readonly<Record<RecordKind, { readonly icon: ReactNode; readonly iconName: IconName; readonly label: string }>> = {
  report: { icon: <Icon name="file-text" />, iconName: 'file-text', label: 'Report' },
  design: { icon: <Icon name="globe" />, iconName: 'globe', label: 'Design' },
  screenshot: { icon: <Icon name="image" />, iconName: 'image', label: 'Screenshot' },
  doc: { icon: <Icon name="book-open" />, iconName: 'book-open', label: 'Doc' },
  upload: { icon: <Icon name="paperclip" />, iconName: 'paperclip', label: 'Upload' },
};

/**
 * The viewer for an opened record: its type read by one `HEAD`, so a report renders as Markdown and a design in the
 * sandboxed frame. A failed read is handed to `onFail` (shown above the list) and closes the viewer.
 */
export function OpenedRecord({ record, onClose, onFail }: { readonly record: { readonly path: string; readonly url: string }; readonly onClose: () => void; readonly onFail: (error: string) => void }) {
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
