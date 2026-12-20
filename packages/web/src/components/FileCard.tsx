import { useEffect, useId, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { formatBytes } from './files-grouping';
import { fileKindOf, FileViewerModal, type FileKind, type FileMeta } from './FileViewerModal';
import { chatSurface } from './InlineCard';
import { Icon, Spinner, type IconName } from './relay/Icon';
import { IconTile } from './relay/Panel';

const KIND_LABEL: Readonly<Record<FileKind, string>> = {
  markdown: 'Markdown',
  code: 'File',
  image: 'Image',
  pdf: 'PDF',
  html: 'Web page',
  audio: 'Audio',
  video: 'Video',
  binary: 'File',
};

const KIND_ICON: Readonly<Record<FileKind, IconName>> = {
  markdown: 'file-text',
  code: 'file-code',
  image: 'image',
  pdf: 'file-text',
  html: 'app-window',
  audio: 'music',
  video: 'film',
  binary: 'file',
};

const ARTIFACT_ROW = 'flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left';
const ARTIFACT_ROW_BUTTON = `${ARTIFACT_ROW} cursor-pointer touch-row hover:bg-secondary active:bg-foreground/12 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent disabled:active:bg-transparent`;

/** Leading 32px icon tile, or a live lazy thumbnail for image records with fallback to the icon tile on error. */
function ArtifactTile({ icon, thumbUrl }: { readonly icon: IconName; readonly thumbUrl?: string | undefined }) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  if (thumbUrl !== undefined && brokenUrl !== thumbUrl) {
    return (
      <img
        src={thumbUrl}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setBrokenUrl(thumbUrl)}
        className="size-8 shrink-0 rounded-md border border-hairline bg-secondary object-cover"
      />
    );
  }
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-md border border-hairline bg-secondary">
      <IconTile icon={icon} />
    </span>
  );
}

interface ArtifactRowProps {
  readonly icon: IconName;
  readonly thumbUrl?: string | undefined;
  readonly title: string;
  readonly detail: string;
  readonly hint?: string | undefined;
  readonly detailHint?: string | undefined;
  readonly actionLabel?: 'Open' | 'Preview' | undefined;
  readonly trailing?: ReactNode;
  readonly disabled?: boolean | undefined;
  readonly describedBy?: string | undefined;
  readonly onOpen: (() => void) | null;
}

/** Shared full-width 2-line Raycast Native row for files, designs, reports, screenshots, docs and proposals. */
export function ArtifactRow({ icon, thumbUrl, title, detail, hint, detailHint, actionLabel = 'Open', trailing, disabled, describedBy, onOpen }: ArtifactRowProps) {
  const body = (
    <>
      <ArtifactTile icon={icon} thumbUrl={thumbUrl} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[13px] leading-snug font-medium text-foreground" title={hint ?? title}>
          {title}
        </span>
        <span className="caption truncate text-muted-foreground" title={detailHint ?? detail}>
          {detail}
        </span>
      </span>
      {trailing !== undefined ? trailing : onOpen !== null ? (
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
          <span className="caption hidden sm:inline">{actionLabel}</span>
          <Icon name="chevron-right" size={16} />
        </span>
      ) : null}
    </>
  );
  if (onOpen === null) return <div className={ARTIFACT_ROW}>{body}</div>;
  return (
    <button type="button" disabled={disabled} aria-describedby={describedBy} onClick={onOpen} className={ARTIFACT_ROW_BUTTON}>
      {body}
    </button>
  );
}

/** A shown path may name a line to open at, as `src/app.ts:42`. */
function splitTarget(shown: string): { readonly path: string; readonly line: number | null } {
  const match = /^(.+):(\d+)$/.exec(shown);
  return match === null ? { path: shown, line: null } : { path: match[1] ?? shown, line: Number(match[2]) };
}

type MetaState = { readonly status: 'loading' } | { readonly status: 'ready'; readonly meta: FileMeta } | { readonly status: 'failed'; readonly error: string };

/** The file's type and size, by one `HEAD` (no bytes read), asked again only when the file changes. */
export function useFileMeta(url: string): MetaState {
  const [state, setState] = useState<MetaState>({ status: 'loading' });
  useEffect(() => {
    const abort = new AbortController();
    setState({ status: 'loading' });
    fetch(url, { method: 'HEAD', signal: abort.signal }).then(
      (response) => {
        if (!response.ok) return setState({ status: 'failed', error: response.status === 404 ? 'This file is no longer there.' : `The file could not be read (${response.status}).` });
        const size = Number(response.headers.get('content-length') ?? 0);
        setState({ status: 'ready', meta: { kind: fileKindOf(response.headers.get('content-type') ?? ''), size } });
      },
      (failure: unknown) => {
        if (!abort.signal.aborted) setState({ status: 'failed', error: failure instanceof Error ? failure.message : String(failure) });
      },
    );
    return () => abort.abort();
  }, [url]);
  return state;
}

function fileDetail(state: MetaState, dir: string, kind: FileKind): string {
  if (state.status === 'ready') return [KIND_LABEL[kind], dir, formatBytes(state.meta.size)].filter(Boolean).join(' · ');
  if (state.status === 'loading') return [dir, 'Reading…'].filter(Boolean).join(' · ');
  return [dir, 'Unavailable'].filter(Boolean).join(' · ');
}

function fileParts(path: string, line: number | null) {
  const slash = path.lastIndexOf('/');
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  return { name, dir: slash > 0 ? path.slice(0, slash) : '', nested: path !== name, title: line === null ? name : `${name}:${line}` };
}

function fileTrailing(status: MetaState['status']): ReactNode {
  if (status === 'loading') return <span role="img" aria-label="Reading the file" className="shrink-0 text-muted-foreground"><Spinner /></span>;
  return status === 'failed' ? null : undefined;
}

/** A file Lead showed, inline in the chat: its name, type and size, and Open/Preview for the full-screen viewer. */
export function FileCard({ shown, fileUrl }: { readonly shown: string; readonly fileUrl: (path: string) => string }) {
  const { path, line } = splitTarget(shown);
  const url = fileUrl(path);
  const state = useFileMeta(url);
  const [open, setOpen] = useState(false);
  const pathId = useId();
  const { dir, nested, title } = fileParts(path, line);
  const kind = state.status === 'ready' ? state.meta.kind : 'binary';
  return (
    <div data-slot="card" className={cn(chatSurface, 'overflow-hidden')}>
      <ArtifactRow
        icon={KIND_ICON[kind]}
        thumbUrl={state.status === 'ready' && kind === 'image' ? url : undefined}
        title={title}
        detail={fileDetail(state, dir, kind)}
        hint={path}
        detailHint={path}
        actionLabel={kind === 'image' || kind === 'html' ? 'Preview' : 'Open'}
        trailing={fileTrailing(state.status)}
        disabled={state.status !== 'ready'}
        describedBy={nested ? pathId : undefined}
        onOpen={() => setOpen(true)}
      />
      {nested && <span id={pathId} hidden>{path}</span>}
      {state.status === 'failed' && (
        <p role="alert" className="border-t border-hairline px-3 py-2 text-xs text-destructive [overflow-wrap:anywhere]">
          {state.error}
        </p>
      )}
      {state.status === 'ready' && <FileViewerModal open={open} onOpenChange={setOpen} path={path} url={url} meta={state.meta} line={line} />}
    </div>
  );
}
