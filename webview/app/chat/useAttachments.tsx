import { Button, IconButton } from '../Button';
import { Bar } from '../kit';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type Dispatch, type DragEvent, type SetStateAction } from 'react';
import type { UploadedFileRef } from '../../../src/shared/contracts/items';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';
import { droppedPaths } from '../links';
import { hostCapabilities } from '../hostCapabilities';
import { extractDroppedFiles, formatBytes, useFileUploads } from '../uploads';

/** A file attached to a message: where it is, its name, and optional staged upload metadata. */
export type Attachment = UploadedFileRef;

/** Browser images at or under 2 MiB go inline as base64; larger images and all other files stream via chunked upload. */
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;


/** A file's contents, as base64. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

export const attachHint = () =>
  typeof window !== 'undefined' && 'relayApp' in window
    ? 'Attach files or pictures (or drag them onto the message box)'
    : 'Attach files or pictures (or drag them onto the message box; from Finder, hold Shift while dropping)';

/** Huge pastes (>400 lines or >40 KB) fold into an attached text file so long logs never freeze the composer. */
export const PASTE_FOLD_LINES = 400;
export const PASTE_FOLD_CHARS = 40_000;

export function shouldFoldPaste(text: string): { fold: boolean; lines: number } {
  if (!text) {
    return { fold: false, lines: 0 };
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      lines++;
    } else if (c === 13) {
      lines++;
      if (text.charCodeAt(i + 1) === 10) {
        i++;
      }
    }
  }
  return { fold: text.length > PASTE_FOLD_CHARS || lines > PASTE_FOLD_LINES, lines };
}

function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Attaching files to a message, shared by the message box and the new-chat screen: the button's
 * dialog, files dragged in from VS Code's file list or from elsewhere, and the list of what is attached.
 * Pictures go to `addImages`, to be shown to the agent; everything else is a file it is given to read.
 */
export function useAttachments(
  bridge: Bridge,
  addImages: (update: (current: { mimeType: string; data: string }[]) => { mimeType: string; data: string }[]) => void,
  pictures = 0,
  projectId?: string,
) {
  const canStream = hostCapabilities().usesBrowserFileUpload && Boolean(projectId);
  const chunked = useFileUploads(canStream ? projectId : undefined);
  const [localFiles, setLocalFiles] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [note, setNote] = useState<string | undefined>();
  // (attachments being read: sending waits for them, so none arrives after its message has gone)
  const [reading, setReading] = useState(0);
  const files = useMemo(() => [...localFiles, ...chunked.readyFiles], [localFiles, chunked.readyFiles]);
  const filesNow = useRef<Attachment[]>([]);
  filesNow.current = files;
  const localFilesNow = useRef<Attachment[]>([]);
  localFilesNow.current = localFiles;
  const chunkedCountNow = useRef(0);
  chunkedCountNow.current = chunked.entries.length;
  // (the pictures on the message now, counted between renders as more are added)
  const imagesNow = useRef(pictures);
  imagesNow.current = pictures;
  const pasteSeq = useRef(0);
  const filePicker = useRef<HTMLInputElement | null>(null);
  useEffect(
    () => () => {
      filePicker.current?.remove();
      filePicker.current = null;
    },
    [],
  );
  const setFiles: Dispatch<SetStateAction<Attachment[]>> = (update) => {
    const next = typeof update === 'function' ? update(filesNow.current) : update;
    const nextLocal = next.filter((file) => !file.uploadId);
    const nextStaged = next.filter((file) => Boolean(file.uploadId));
    setLocalFiles(nextLocal);
    if (canStream) {
      chunked.syncReady(nextStaged);
    }
  };
  const count = () => localFilesNow.current.length + chunkedCountNow.current + imagesNow.current;
  const take = (answer: { ok: true; value: { images: { mimeType: string; data: string }[]; files: Attachment[]; skipped: string[] } } | { ok: false }, successNote?: string) => {
    setReading((busy) => Math.max(0, busy - 1));
    if (!answer.ok) {
      setNote('Those files could not be attached.');
      return;
    }
    // (a message carries at most 20 attachments)
    const room = Math.max(0, MAX_ATTACHED - count());
    const newFiles = answer.value.files.filter((file) => !localFilesNow.current.some((other) => other.path === file.path));
    const images = answer.value.images.slice(0, room);
    const fileRoom = Math.max(0, room - images.length);
    const over = [...answer.value.images.slice(room).map(() => 'a picture'), ...newFiles.slice(fileRoom).map((file) => file.name)];
    imagesNow.current += images.length;
    addImages((current) => [...current, ...images.map(({ mimeType, data }) => ({ mimeType, data }))]);
    setLocalFiles((current) => [...current, ...newFiles.slice(0, fileRoom)]);
    const skipped = [...answer.value.skipped, ...(over.length ? [`${over.join(', ')} (a message can carry ${MAX_ATTACHED} at most)`] : [])];
    setNote(skipped.length ? `Not attached: ${skipped.join(', ')}.` : successNote);
  };
  const ask = (params: { pick?: boolean; paths?: string[]; data?: { name: string; data: string }[] }, successNote?: string) => {
    setReading((busy) => busy + 1);
    void bridge.host('host.attach', params).then((answer) => take(answer, successNote), () => take({ ok: false }));
  };
  const handleBrowserFiles = (incoming: File[], skippedDirs = 0) => {
    if (!canStream) {
      const chosen = incoming.slice(0, MAX_ATTACHED);
      if (!chosen.length) {
        return;
      }
      setReading((busy) => busy + 1);
      void Promise.all(chosen.map((file) => readBase64(file).then((data) => ({ name: file.name || 'attachment', data })))).then((data) => {
        setReading((busy) => Math.max(0, busy - 1));
        ask({ data });
      });
      return;
    }
    const room = Math.max(0, MAX_ATTACHED - count());
    if (room === 0 && incoming.length > 0) {
      setNote(`Not attached: a message can carry ${MAX_ATTACHED} at most.`);
      return;
    }
    const accepted = incoming.slice(0, room);
    const smallImages = accepted.filter((file) => file.type.startsWith('image/') && file.size > 0 && file.size <= MAX_INLINE_IMAGE_BYTES);
    const streamFiles = accepted.filter((file) => !(file.type.startsWith('image/') && file.size > 0 && file.size <= MAX_INLINE_IMAGE_BYTES));
    if (smallImages.length) {
      setReading((busy) => busy + 1);
      void Promise.all(smallImages.map((file) => readBase64(file).then((data) => ({ name: file.name || 'image', data })))).then((data) => {
        setReading((busy) => Math.max(0, busy - 1));
        ask({ data });
      });
    }
    if (streamFiles.length || skippedDirs > 0) {
      chunked.addFiles(streamFiles, skippedDirs);
    }
    if (incoming.length > room) {
      setNote(`Only the first ${room} file${room === 1 ? '' : 's'} were attached (a message can carry ${MAX_ATTACHED} at most).`);
    }
  };
  const pick = () => {
    if (hostCapabilities().usesBrowserFileUpload) {
      filePicker.current?.remove();
      const el = document.createElement('input');
      el.type = 'file';
      el.multiple = true;
      el.style.display = 'none';
      const cleanup = () => {
        el.remove();
        if (filePicker.current === el) {
          filePicker.current = null;
        }
      };
      el.onchange = () => {
        const chosen = Array.from(el.files ?? []);
        cleanup();
        if (!chosen.length) {
          return;
        }
        handleBrowserFiles(chosen, 0);
      };
      el.addEventListener('cancel', cleanup);
      document.body.appendChild(el);
      filePicker.current = el;
      el.click();
      return;
    }
    ask({ pick: true });
  };
  /** Files in a drag: from VS Code's file list (where they are) or from elsewhere (their contents). Plain text is not ours to take. */
  const hasFiles = (types: readonly string[]) => types.includes('Files') || types.includes('application/vnd.code.uri-list');
  const onDrop = (event: DragEvent<HTMLElement>) => {
    setDragging(false);
    const paths = droppedPaths(event.dataTransfer.getData('application/vnd.code.uri-list') || event.dataTransfer.getData('text/uri-list'));
    if (paths.length) {
      event.preventDefault();
      ask({ paths: paths.slice(0, MAX_ATTACHED) });
      return;
    }
    if (canStream) {
      const { files: droppedFiles, skippedDirs } = extractDroppedFiles(event.dataTransfer);
      if (!droppedFiles.length && skippedDirs === 0) {
        return; // (text dropped into the box is typed there as usual)
      }
      event.preventDefault();
      handleBrowserFiles(droppedFiles, skippedDirs);
      return;
    }
    const dropped = Array.from(event.dataTransfer.files).slice(0, MAX_ATTACHED);
    if (!dropped.length) {
      return; // (text dropped into the box is typed there as usual)
    }
    event.preventDefault();
    setReading((busy) => busy + 1);
    void Promise.all(dropped.map((file) => readBase64(file).then((data) => ({ name: file.name, data })))).then((data) => {
      setReading((busy) => busy - 1);
      ask({ data });
    });
  };
  const dragHandlers = {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (hasFiles(Array.from(event.dataTransfer.types))) {
        event.preventDefault();
        setDragging(true);
      }
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDragging(false);
      }
    },
    onDrop,
  };
  /** A picture pasted into the box is attached; a huge text paste folds into a `.txt` attachment unless `raw` (⌘⇧V). */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>, raw = false) => {
    const pictures = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'));
    if (pictures.length) {
      event.preventDefault();
      for (const file of pictures) {
        if (count() >= MAX_ATTACHED) {
          setNote(`Not attached: a picture (a message can carry ${MAX_ATTACHED} at most).`);
          break;
        }
        imagesNow.current += 1;
        setReading((busy) => busy + 1);
        void readBase64(file).then((data) => {
          setReading((busy) => busy - 1);
          addImages((current) => [...current, { mimeType: file.type, data }]);
        });
      }
      return;
    }
    if (raw) {
      return;
    }
    const text = event.clipboardData.getData('text/plain');
    const check = shouldFoldPaste(text);
    if (!check.fold) {
      return;
    }
    event.preventDefault();
    if (count() >= MAX_ATTACHED) {
      setNote(`Not attached: pasted text (a message can carry ${MAX_ATTACHED} at most).`);
      return;
    }
    let n = pasteSeq.current + 1;
    while (filesNow.current.some((other) => other.name === `pasted-${n}.txt`)) {
      n++;
    }
    pasteSeq.current = n;
    const name = `pasted-${n}.txt`;
    const foldedMsg = `Folded ${check.lines} pasted lines into ${name} (⌘⇧V pastes inline).`;
    setNote(foldedMsg);
    ask({ data: [{ name, data: utf8Base64(text) }] }, foldedMsg);
  };
  return {
    localFiles,
    files,
    setFiles,
    dragging,
    dragHandlers,
    note: note ?? chunked.notice ?? undefined,
    pick,
    onPaste,
    busy: reading > 0 || chunked.uploading,
    uploadEntries: chunked.entries,
    retryUpload: chunked.retry,
    removeUpload: chunked.remove,
    /** After a message is sent: nothing attached, nothing to say (staged files stay on server for the agent). */
    clear: () => {
      pasteSeq.current = 0;
      setLocalFiles([]);
      chunked.clearAfterSend();
      setNote(undefined);
    },
  };
}

/** The most a message carries: what the runtime takes. */
const MAX_ATTACHED = 20;

/** The files attached so far, each with a way to take it off; plus live chunked upload progress and notices. */
export function AttachedFiles({
  attached,
}: {
  attached: Pick<ReturnType<typeof useAttachments>, 'files' | 'setFiles' | 'note'> &
    Partial<Pick<ReturnType<typeof useAttachments>, 'localFiles' | 'uploadEntries' | 'retryUpload' | 'removeUpload'>>;
}) {
  const entries = attached.uploadEntries ?? [];
  const local = attached.uploadEntries ? (attached.localFiles ?? attached.files.filter((file) => !file.uploadId)) : attached.files;
  return (
    <>
      {local.length ? (
        <div className="composer-files">
          {local.map((file) => (
            <span key={file.path} className="composer-file" title={file.path}>
              <Icon name="file" />
              <span className="name">{file.name}</span>
              <IconButton icon="close" label={`Remove ${file.name}`} onClick={() => attached.setFiles(attached.files.filter((other) => other.path !== file.path))} />
            </span>
          ))}
        </div>
      ) : null}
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
                  {entry.status === 'error' && attached.retryUpload ? (
                    <Button variant="quiet" size="sm" onClick={() => attached.retryUpload?.(entry.localId)}>
                      Retry
                    </Button>
                  ) : null}
                  {attached.removeUpload ? (
                    <Button
                      variant="quiet"
                      size="sm"
                      title={entry.status === 'uploading' ? 'Cancel upload' : 'Remove file'}
                      aria-label={entry.status === 'uploading' ? `Cancel ${entry.name}` : `Remove ${entry.name}`}
                      onClick={() => attached.removeUpload?.(entry.localId)}
                    >
                      <span className="codicon codicon-close" aria-hidden="true" />
                    </Button>
                  ) : null}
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
      {attached.note ? <div className="composer-note">{attached.note}</div> : null}
    </>
  );
}

/** The button that attaches files. */
export function AttachButton({ onPick }: { onPick(): void }) {
  return (
    <IconButton icon="attach" label="Attach files" className="composer-attach" title={attachHint()} onClick={onPick} />
  );
}
