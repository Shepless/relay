import { useEffect, useState, type ReactNode } from 'react';
import { formatBytes } from './files-grouping';
import { fileKindOf, FileViewerModal, type FileKind, type FileMeta } from './FileViewerModal';
import { chatSurface } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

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

const KIND_ICON: Readonly<Record<FileKind, ReactNode>> = {
  markdown: <Icon name="FileText" />,
  code: <Icon name="FileCode" />,
  image: <Icon name="Image" />,
  pdf: <Icon name="FileText" />,
  html: <Icon name="AppWindow" />,
  audio: <Icon name="MusicNote" />,
  video: <Icon name="FilmStrip" />,
  binary: <Icon name="File" />,
};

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

/** A shown file's name (at its line), then its folder path and size; a file at the project's top is named once, with no path repeating it. */
function FileName({ path, name, line, size }: { readonly path: string; readonly name: string; readonly line: number | null; readonly size: string | null }) {
  const nested = path !== name;
  return (
    <>
      <span className="truncate text-[13px] font-medium" title={path}>
        {line === null ? name : `${name}:${line}`}
      </span>
      {(nested || size !== null) && (
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {nested && <span className="min-w-0 truncate">{path}</span>}
          {size !== null && <span className="shrink-0">{nested ? `· ${size}` : size}</span>}
        </span>
      )}
    </>
  );
}

/** A file Lead showed, inline in the chat: its name, type and size, and Open for the full-screen viewer. */
export function FileCard({ shown, fileUrl }: { readonly shown: string; readonly fileUrl: (path: string) => string }) {
  const { path, line } = splitTarget(shown);
  const url = fileUrl(path);
  const state = useFileMeta(url);
  const [open, setOpen] = useState(false);
  const name = path.split('/').at(-1) ?? path;
  const size = state.status === 'ready' ? formatBytes(state.meta.size) : null;
  const kind = state.status === 'ready' ? state.meta.kind : null;
  return (
    <div data-slot="card" className={chatSurface}>
      <Button variant="ghost" disabled={state.status !== 'ready'} onClick={() => setOpen(true)}
        className="h-auto min-h-11 w-full min-w-0 cursor-pointer gap-2 rounded-xl px-3 py-1.5 text-left font-normal md:min-h-8">
        <span className="text-muted-foreground">{kind === null ? <Icon name="File" /> : KIND_ICON[kind]}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <FileName path={path} name={name} line={line} size={size} />
        </span>
        <span className="caption shrink-0 text-muted-foreground">{kind === null ? 'File' : KIND_LABEL[kind]}</span>
        {state.status === 'loading' && <span role="img" aria-label="Reading the file" className="text-muted-foreground"><Icon name="loader-circle" className="motion-safe:animate-spin" /></span>}
        {state.status === 'ready' && <Icon name="chevron-right" className="text-muted-foreground" />}
      </Button>
      {state.status === 'failed' && (
        <p role="alert" className="px-3 pb-2 text-xs text-destructive [overflow-wrap:anywhere]">
          {state.error}
        </p>
      )}
      {state.status === 'ready' && <FileViewerModal open={open} onOpenChange={setOpen} path={path} url={url} meta={state.meta} line={line} />}
    </div>
  );
}
