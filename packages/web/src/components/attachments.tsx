import { File as FileIcon, FileText, Film, Image as ImageIcon, Loader2, Music, X } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { cn } from '../ui/cn';
import { fileKindOf, type FileKind } from './FileViewerModal';

/** Uploads one file and answers the path it was stored under. */
export type Upload = (file: File) => Promise<string>;

interface Attachment {
  readonly key: number;
  readonly name: string;
  readonly kind: FileKind;
  /** A local object URL showing an image at once, before it is uploaded; null for any other file. */
  readonly preview: string | null;
  /** Its uploaded path once stored; null while it uploads. */
  readonly path: string | null;
  readonly error: string | null;
}

const revoke = (files: readonly Attachment[]): void => {
  for (const file of files) if (file.preview !== null) URL.revokeObjectURL(file.preview);
};

/**
 * Files the owner attaches: each uploads as soon as it is picked, and only uploaded ones are sent. An image shows from
 * a local object URL at once; the URL is let go when the file is removed, the files are sent, or the composer goes.
 */
export function useAttachments(upload: Upload) {
  const [files, setFiles] = useState<readonly Attachment[]>([]);
  const current = useRef(files);
  current.current = files;
  useEffect(() => () => revoke(current.current), []);
  const nextKey = useRef(1);
  const change = (key: number, update: Partial<Attachment>) => setFiles((all) => all.map((file) => (file.key === key ? { ...file, ...update } : file)));
  const add = (picked: Iterable<File>) => {
    for (const file of picked) {
      const key = nextKey.current++;
      const typed = fileKindOf(file.type);
      const kind = typed === 'binary' ? kindOfName(file.name) : typed;
      const preview = kind === 'image' ? URL.createObjectURL(file) : null;
      setFiles((all) => [...all, { key, name: file.name, kind, preview, path: null, error: null }]);
      upload(file).then(
        (path) => change(key, { path }),
        (error: unknown) => change(key, { error: error instanceof Error ? error.message : String(error) }),
      );
    }
  };
  const paths = files.flatMap((file) => (file.path === null ? [] : [file.path]));
  return {
    files,
    paths,
    uploading: files.some((file) => file.path === null && file.error === null),
    add,
    remove: (key: number) => {
      revoke(current.current.filter((file) => file.key === key));
      setFiles((all) => all.filter((file) => file.key !== key));
    },
    clear: () => {
      revoke(current.current);
      setFiles([]);
    },
  };
}

export type Attachments = ReturnType<typeof useAttachments>;

export function AttachmentChips({ attachments, className }: { readonly attachments: Attachments; readonly className?: string }) {
  if (attachments.files.length === 0) return null;
  return (
    <div className={cn('flex flex-wrap gap-1.5', className)}>
      {attachments.files.map((file) => (
        <Badge key={file.key} variant={file.error === null ? 'secondary' : 'destructive'} title={file.error ?? undefined} className="max-w-full gap-1.5 p-1 font-normal">
          <ChipPreview file={file} uploading={file.path === null && file.error === null} />
          <span className="truncate">{file.name}</span>
          <button type="button" aria-label={`Remove ${file.name}`} onClick={() => attachments.remove(file.key)} className="rounded-sm p-0.5 hover:bg-accent">
            <X className="size-3" />
          </button>
        </Badge>
      ))}
    </div>
  );
}

/** A picked file's ~40 px thumbnail (its type's icon when it is not an image), under a spinner while it uploads. */
function ChipPreview({ file, uploading }: { readonly file: Attachment; readonly uploading: boolean }) {
  return (
    <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground [&_svg]:size-4">
      {file.preview === null ? KIND_ICON[file.kind] : <img src={file.preview} alt="" className="size-full object-cover" />}
      {uploading && (
        <span className="absolute inset-0 flex items-center justify-center bg-background/60 text-foreground">
          <Loader2 aria-label="Uploading" className="animate-spin" />
        </span>
      )}
    </span>
  );
}

const KIND_ICON: Readonly<Record<FileKind, ReactNode>> = {
  markdown: <FileText />, code: <FileText />, html: <FileText />, pdf: <FileText />, image: <ImageIcon />, audio: <Music />, video: <Film />, binary: <FileIcon />,
};

/** A sent file's kind by its name, enough to draw it before it is opened (the viewer reads its real type). */
function kindOfName(name: string): FileKind {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico'].includes(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'audio';
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'video';
  return 'binary';
}

/**
 * The file route's URL for a sent attachment: one the server stored in the project's uploads
 * (`…/projects/<id>/uploads/<name>`) by `/api/file/<id>@uploads/<name>`, any other by the project file route.
 */
export function attachmentUrl(path: string, fileUrl: (path: string) => string): string {
  const match = /\/projects\/([^/]+)\/uploads\/([^/]+)$/.exec(path);
  return match === null ? fileUrl(path) : `/api/file/${encodeURIComponent(match[1] ?? '')}@uploads/${encodeURIComponent(match[2] ?? '')}`;
}

interface SentAttachmentsProps {
  readonly paths: readonly string[];
  /** The project file route's URL, for an attachment not in the uploads. */
  readonly fileUrl: (path: string) => string;
  readonly onOpen: (path: string) => void;
  readonly className?: string;
}

/**
 * The files a sent message carried, each opening the viewer: images as ~64 px tiles (one alone as a larger preview),
 * loaded only as they scroll into view, and anything else as a chip with its type's icon. They wrap, never widening the message.
 */
export function SentAttachments({ paths, fileUrl, onOpen, className }: SentAttachmentsProps) {
  const sent = paths.map((path) => ({ path, name: path.split('/').at(-1) ?? path, kind: kindOfName(path) }));
  const alone = sent.length === 1;
  return (
    <div className={cn('flex min-w-0 flex-wrap items-center gap-1.5', className)}>
      {sent.map(({ path, name, kind }) => (
        <button key={path} type="button" aria-label={`Open ${name}`} title={name} onClick={() => onOpen(path)}
          className={cn('max-w-full min-w-0 overflow-hidden rounded-md border hover:border-primary focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:outline-none',
            kind !== 'image' && 'inline-flex items-center gap-1 px-2 py-0.5 text-xs text-muted-foreground [&_svg]:size-3 [&_svg]:shrink-0')}>
          {kind === 'image' ? (
            <img src={attachmentUrl(path, fileUrl)} alt={name} loading="lazy" className={alone ? 'max-h-60 max-w-full object-contain' : 'size-16 object-cover'} />
          ) : (
            <>
              {KIND_ICON[kind]} <span className="truncate">{name}</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * Files dragged onto an area: spread `handlers` on it, and add `highlight` to whatever should light up while files
 * hover. Moving between the area's own children does not end the highlight. Anything but files (text dragged within
 * a box) is left to the browser.
 */
export function useFileDrop(onDrop: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  const over = (event: DragEvent) => {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault();
    setDragging(true);
  };
  const handlers = {
    onDragEnter: over,
    onDragOver: over,
    onDragLeave: (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
    },
    onDrop: (event: DragEvent) => {
      setDragging(false);
      if (event.dataTransfer.files.length === 0) return;
      event.preventDefault();
      onDrop(Array.from(event.dataTransfer.files));
    },
  };
  return { handlers, highlight: dragging ? 'border-primary bg-primary/5' : undefined };
}

/** A hidden file input and the function that opens it. */
export function useFilePicker(onPick: (files: File[]) => void) {
  const input = useRef<HTMLInputElement>(null);
  const element = (
    <input
      ref={input}
      type="file"
      multiple
      hidden
      onChange={(event) => {
        onPick(Array.from(event.target.files ?? []));
        event.target.value = '';
      }}
    />
  );
  return { element, open: () => input.current?.click() };
}
