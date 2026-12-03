import { useRef, useState } from 'react';
import type { QuestionUpload } from '../../../src/shared/contracts/items';
import { Bar, Button } from '../kit';
import { extractDroppedFiles, formatBytes, safeAcceptAttr, type UploadEntry } from '../uploads';

export interface UploadTrayProps {
  entries: UploadEntry[];
  notice?: string | null;
  upload?: QuestionUpload;
  mode: 'dropzone' | 'compact';
  disabled?: boolean;
  onAddFiles(files: File[], skippedDirs: number): void;
  onRetry(localId: string): void;
  onRemove(localId: string): void;
}

/**
 * Shared file-upload trigger, drag-and-drop zone, and live progress queue using Relay kit primitives.
 * Used by explicit `ask_user` upload cards, universal question replies, Decks, and Chat Composer.
 */
export function UploadTray({ entries, notice, upload, mode, disabled, onAddFiles, onRetry, onRemove }: UploadTrayProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const accept = safeAcceptAttr(upload?.accept);
  const multiple = upload?.multiple !== false;

  const pick = () => {
    if (!disabled) {
      inputRef.current?.click();
    }
  };

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (disabled) {
      return;
    }
    const { files, skippedDirs } = extractDroppedFiles(event.dataTransfer);
    onAddFiles(multiple ? files : files.slice(0, 1), skippedDirs);
  };

  const onDragOver = (event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes('Files')) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!disabled) {
      setDragging(true);
    }
  };

  const onDragLeave = (event: React.DragEvent) => {
    event.stopPropagation();
    if (event.currentTarget === event.target) {
      setDragging(false);
    }
  };

  const label = upload?.label?.trim() || 'Upload files…';

  return (
    <div className="rl-up-wrap" onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      <input
        ref={inputRef}
        type="file"
        className="rl-up-input"
        multiple={multiple}
        accept={accept}
        disabled={disabled}
        onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (picked.length) {
            onAddFiles(multiple ? picked : picked.slice(0, 1), 0);
          }
        }}
      />

      {mode === 'dropzone' ? (
        <div className={`rl-up-zone${dragging ? ' rl-up-drop' : ''}`}>
          <div className="k-line">
            <Button size="sm" disabled={disabled} onClick={pick}>
              <span className="codicon codicon-cloud-upload" aria-hidden="true" />
              {label}
            </Button>
            <span className="rl-muted">{dragging ? 'Drop files to upload' : 'or drag and drop files here'}</span>
          </div>
          {upload?.hint ? <p className="rl-muted rl-up-hint">{upload.hint}</p> : null}
          <p className="rl-muted rl-up-tip">Tip: press ⌘⇧. in macOS Finder to pick dotfiles like .env, or drag them here.</p>
        </div>
      ) : (
        <div className={`rl-up-compact${dragging ? ' rl-up-drop' : ''}`}>
          <Button variant="quiet" size="sm" disabled={disabled} title="Upload one or more files" onClick={pick}>
            <span className="codicon codicon-paperclip" aria-hidden="true" />
            Attach files
          </Button>
          {dragging ? <span className="rl-muted">Drop to upload</span> : null}
        </div>
      )}

      {notice ? <p className="rl-muted rl-up-notice">{notice}</p> : null}

      {entries.length > 0 ? (
        <ul className="rl-up-list" aria-label="Uploaded files">
          {entries.map((entry) => {
            const pct = entry.size > 0 ? Math.min(100, Math.round((entry.loaded / entry.size) * 100)) : entry.status === 'ready' ? 100 : 0;
            return (
              <li key={entry.localId} className="rl-up-row">
                <div className="rl-up-head">
                  <span
                    className={`codicon ${entry.status === 'ready' ? 'codicon-check' : entry.status === 'error' ? 'codicon-warning' : 'codicon-cloud-upload'}`}
                    aria-hidden="true"
                  />
                  <span className="rl-up-name" title={entry.name}>
                    {entry.name}
                  </span>
                  <span className="rl-muted rl-up-size">{formatBytes(entry.size)}</span>
                  <span className="k-grow" />
                  {entry.status === 'uploading' || entry.status === 'queued' ? (
                    <span className="rl-muted rl-up-pct">{entry.status === 'queued' ? 'Queued' : `${pct}%`}</span>
                  ) : null}
                  {entry.status === 'error' ? (
                    <Button variant="quiet" size="sm" onClick={() => onRetry(entry.localId)}>
                      Retry
                    </Button>
                  ) : null}
                  <Button
                    variant="quiet"
                    size="sm"
                    title={entry.status === 'uploading' ? 'Cancel upload' : 'Remove file'}
                    aria-label={entry.status === 'uploading' ? `Cancel ${entry.name}` : `Remove ${entry.name}`}
                    onClick={() => onRemove(entry.localId)}
                  >
                    <span className="codicon codicon-close" aria-hidden="true" />
                  </Button>
                </div>
                {entry.status === 'uploading' || entry.status === 'queued' ? (
                  <Bar value={entry.loaded} of={Math.max(1, entry.size)} says={`Uploading ${entry.name}: ${pct}%`} />
                ) : null}
                {entry.status === 'error' && entry.error ? <span className="rl-up-err">{entry.error}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
