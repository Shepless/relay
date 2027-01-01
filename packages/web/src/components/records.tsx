import type { RecordKind, RenderedSurface } from '@relay-v3/contract';
import { useEffect, type ReactNode } from 'react';
import { useFileMeta } from './FileCard';
import { FileViewerModal } from './FileViewerModal';
import type { IconName } from './relay/Icon';

const RECORD_KIND_STYLE: Readonly<Record<RecordKind, IconName>> = {
  report: 'file-text',
  design: 'palette',
  screenshot: 'image',
  doc: 'book-open',
  upload: 'paperclip',
};

export function recordIcon(kind: RecordKind, path: string): IconName {
  return kind === 'upload' && /\.(?:zip|tgz|tar|gz|7z|rar|bz2|xz)$/i.test(path) ? 'file-archive' : RECORD_KIND_STYLE[kind];
}

/**
 * The viewer for an opened record: its type read by one `HEAD`, so a report renders as Markdown and a design in the
 * sandboxed frame. A failed read is handed to `onFail` (shown above the list) and closes the viewer.
 */
export function OpenedRecord({ record, onClose, onFail, actions, note }: { readonly actions?: ReactNode; readonly note?: string; readonly record: { readonly path: string; readonly url: string }; readonly onClose: () => void; readonly onFail: (error: RenderedSurface) => void }) {
  const state = useFileMeta(record.url);
  const failure = state.status === 'failed' ? state.error : null;
  useEffect(() => {
    if (failure === null) return;
    onFail({ ...failure, details: [record.path, failure.details].filter(Boolean).join('\n') });
    onClose();
  }, [failure, record.path, onFail, onClose]);
  if (state.status !== 'ready') return null;
  return <FileViewerModal open onOpenChange={(open) => !open && onClose()} path={record.path} url={record.url} meta={state.meta} line={null} actions={actions} note={note} />;
}
