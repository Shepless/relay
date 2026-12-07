import { File, FileCode, FileText, Film, Globe, Image, Loader2, Music } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { fileKindOf, FileViewerModal, type FileKind, type FileMeta } from './FileViewerModal';
import { InlineCard } from './InlineCard';

const KIND_LABEL: Readonly<Record<FileKind, string>> = {
  markdown: 'Markdown',
  code: 'Text',
  image: 'Image',
  pdf: 'PDF',
  html: 'Web page',
  audio: 'Audio',
  video: 'Video',
  binary: 'File',
};

const KIND_ICON: Readonly<Record<FileKind, ReactNode>> = {
  markdown: <FileText />,
  code: <FileCode />,
  image: <Image />,
  pdf: <FileText />,
  html: <Globe />,
  audio: <Music />,
  video: <Film />,
  binary: <File />,
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** A shown path may name a line to open at, as `src/app.ts:42`. */
function splitTarget(shown: string): { readonly path: string; readonly line: number | null } {
  const match = /^(.*):(\d+)$/.exec(shown);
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

/** A file Lead showed, inline in the chat: its name, type and size, and Open for the full-screen viewer. */
export function FileCard({ shown, fileUrl }: { readonly shown: string; readonly fileUrl: (path: string) => string }) {
  const { path, line } = splitTarget(shown);
  const url = fileUrl(path);
  const state = useFileMeta(url);
  const [open, setOpen] = useState(false);
  const name = path.split('/').at(-1) ?? path;
  const kind = state.status === 'ready' ? state.meta.kind : null;
  return (
    <InlineCard icon={kind === null ? <File /> : KIND_ICON[kind]} badge={<Badge variant="secondary">{kind === null ? 'File' : KIND_LABEL[kind]}</Badge>}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium" title={path}>
            {name}
          </span>
          <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{path}</span>
            {state.status === 'ready' && <span className="shrink-0">· {formatSize(state.meta.size)}</span>}
          </span>
        </div>
        {state.status === 'loading' && <Loader2 aria-label="Reading the file" className="size-4 animate-spin text-muted-foreground" />}
        {state.status === 'ready' && (
          <Button size="sm" onClick={() => setOpen(true)}>
            Open
          </Button>
        )}
      </div>
      {state.status === 'failed' && (
        <p role="alert" className="text-xs text-destructive">
          {state.error}
        </p>
      )}
      {state.status === 'ready' && <FileViewerModal open={open} onOpenChange={setOpen} path={path} url={url} meta={state.meta} line={line} />}
    </InlineCard>
  );
}
