import { useVirtualizer } from '@tanstack/react-virtual';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { ChatMarkdown } from './ChatMarkdown';
import { HtmlFrame, openPreview, PreviewToolbar } from './InlineHtmlPreview';
import { Icon, Spinner } from './relay/Icon';
import { messageOf } from '../transport/error';

/** How a file is shown: decided by the type the file route sends it as, so the server's one MIME table is the only rule. */
export type FileKind = 'markdown' | 'code' | 'image' | 'pdf' | 'html' | 'audio' | 'video' | 'binary';

/** What the file route's `HEAD` says of a file. */
export interface FileMeta {
  readonly kind: FileKind;
  readonly size: number;
}

const TEXT_TYPES = new Set(['application/json']);

export function fileKindOf(contentType: string): FileKind {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'text/markdown') return 'markdown';
  if (type === 'text/html') return 'html';
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  return type.startsWith('text/') || TEXT_TYPES.has(type) ? 'code' : 'binary';
}

/** At most this much of a text file is read into the viewer; past it, Open raw or Download has the rest. */
const TEXT_CAP = 2 * 1024 * 1024;

interface FileViewerProps {
  readonly actions?: ReactNode;
  readonly note?: string | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The file's path from the project's root. */
  readonly path: string;
  /** The file route's URL for it (`/api/file/<projectId>/<path>`): every view streams from it, by range where it can. */
  readonly url: string;
  readonly meta: FileMeta;
  /** A line to open a text file at, centred and marked. */
  readonly line: number | null;
}

/** A project file, full screen: shown as what it is, with Copy path, Download and Open raw in the header. */
export function FileViewerModal({ open, onOpenChange, path, url, meta, line, actions, note }: FileViewerProps) {
  const name = path.split('/').at(-1) ?? path;
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={name} description={path} actions={<><FileActions path={path} note={note} url={url} raw={meta.kind !== 'html'} />{actions}</>}>
      <FileView url={url} name={name} meta={meta} line={line} />
    </Modal>
  );
}

const downloadUrl = (url: string): string => `${url}?download=1`;

/** `raw` offers Open raw; a web page has none, so it only ever runs inside the viewer's sandboxed frame. */
function FileActions({ path, url, raw, note }: { readonly note: string | undefined; readonly path: string; readonly url: string; readonly raw: boolean }) {
  // The clipboard is missing outside a secure context (plain http on a host other than localhost): Copy then says it failed.
  const [copied, setCopied] = useState<boolean | 'failed'>(false);
  const copy = () => {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (clipboard === undefined) {
      setCopied('failed');
      return;
    }
    clipboard.writeText(path).then(
      () => setCopied(true),
      () => setCopied('failed'),
    );
  };
  const said = copied === 'failed' ? 'Copy failed' : copied ? 'Copied' : 'Copy path';
  return (
    <>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={path}>
        {note && <span className="block truncate text-foreground">{note}</span>}{path}
      </span>
      <Button variant="ghost" size="sm" aria-label={said} onClick={copy} onBlur={() => setCopied(false)}>
        <Icon name={copied === true ? 'check' : 'copy'} size={14} /> <span className="hidden sm:inline">{said}</span>
      </Button>
      <Button asChild variant="ghost" size="sm">
        <a href={downloadUrl(url)} download aria-label="Download">
          <Icon name="download" size={14} /> <span className="hidden sm:inline">Download</span>
        </a>
      </Button>
      {raw && (
        <Button asChild variant="ghost" size="sm">
          <a href={url} target="_blank" rel="noreferrer" aria-label="Open raw">
            <Icon name="external-link" size={14} /> <span className="hidden sm:inline">Open raw</span>
          </a>
        </Button>
      )}
    </>
  );
}

function FileView({ url, name, meta, line }: { readonly url: string; readonly name: string; readonly meta: FileMeta; readonly line: number | null }) {
  switch (meta.kind) {
    case 'markdown':
      return <TextView url={url} size={meta.size}>{(text) => <MarkdownView text={text} />}</TextView>;
    case 'code':
      return <TextView url={url} size={meta.size}>{(text) => <CodeLines text={text} line={line} />}</TextView>;
    case 'image':
      return <ImageView url={url} name={name} />;
    case 'pdf':
      return <PdfView url={url} />;
    case 'html':
      return <TextView url={url} size={meta.size}>{(text) => <HtmlView html={text} name={name} />}</TextView>;
    case 'audio':
      return (
        <Centred>
          <audio controls preload="metadata" src={url} className="w-full max-w-xl" />
        </Centred>
      );
    case 'video':
      return (
        <Centred>
          <video controls preload="metadata" src={url} className="max-h-full max-w-full" />
        </Centred>
      );
    case 'binary':
      return (
        <Centred>
          <p className="text-sm text-muted-foreground">This file cannot be shown here.</p>
          <Button asChild variant="primary" size="sm">
            <a href={downloadUrl(url)} download>
              <Icon name="download" size={14} /> Download {name}
            </a>
          </Button>
        </Centred>
      );
  }
}

/**
 * A web page (a saved `designs/*.html` mock-up among them) under Relay's responsive preview toolbar: the sandboxed frame
 * itself is resized, and Code shows its source as numbered lines.
 */
function HtmlView({ html, name }: { readonly html: string; readonly name: string }) {
  const [options, setOptions] = useState(openPreview);
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b bg-muted/40 px-2 py-1.5">
        <PreviewToolbar value={options} onChange={setOptions} />
      </div>
      {options.view === 'preview' ? (
        <HtmlFrame html={html} device={options.device} title={name} className="min-h-0 flex-1" />
      ) : (
        <CodeLines text={html} line={null} />
      )}
    </>
  );
}

function Centred({ children }: { readonly children: ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4">{children}</div>;
}

function Failed({ error }: { readonly error: string }) {
  return (
    <Centred>
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    </Centred>
  );
}

function Loading({ label }: { readonly label: string }) {
  return (
    <Centred>
      <span role="img" aria-label={label} className="text-muted-foreground">
        <Spinner size={20} />
      </span>
    </Centred>
  );
}

type Loaded<T> = { readonly status: 'loading' } | { readonly status: 'ready'; readonly value: T } | { readonly status: 'failed'; readonly error: string };


/** A text file's first `TEXT_CAP` bytes (one ranged read), and whether that is all of it. */
function TextView({ url, size, children }: { readonly url: string; readonly size: number; readonly children: (text: string) => ReactNode }) {
  const [state, setState] = useState<Loaded<string>>({ status: 'loading' });
  const truncated = size > TEXT_CAP;
  useEffect(() => {
    const abort = new AbortController();
    setState({ status: 'loading' });
    fetch(url, { signal: abort.signal, headers: truncated ? { range: `bytes=0-${TEXT_CAP - 1}` } : {} })
      .then(async (response) => {
        if (!response.ok) throw new Error(`The file could not be read (${response.status}).`);
        setState({ status: 'ready', value: await response.text() });
      })
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) setState({ status: 'failed', error: messageOf(failure) });
      });
    return () => abort.abort();
  }, [url, truncated]);
  if (state.status === 'loading') return <Loading label="Reading the file" />;
  if (state.status === 'failed') return <Failed error={state.error} />;
  return (
    <>
      {truncated && <p className="shrink-0 border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">Showing the first 2 MB. Open raw or Download for the whole file.</p>}
      {children(state.value)}
    </>
  );
}

function MarkdownView({ text }: { readonly text: string }) {
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 md:px-6">
        <ChatMarkdown text={text} streaming={false} renderCard={() => null} />
      </div>
    </div>
  );
}

const LINE_PX = 20;

/** Numbered lines, only those in view drawn, opened centred on `line` (marked) when one is asked for. */
function CodeLines({ text, line }: { readonly text: string; readonly line: number | null }) {
  const lines = useMemo(() => text.split('\n'), [text]);
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: lines.length, getScrollElement: () => scroller.current, estimateSize: () => LINE_PX, overscan: 20 });
  const target = line === null ? null : Math.min(Math.max(line, 1), lines.length) - 1;
  useLayoutEffect(() => {
    if (target !== null) virtualizer.scrollToIndex(target, { align: 'center' });
  }, [target, virtualizer]);
  const rows = virtualizer.getVirtualItems();
  const gutter = `calc(${String(lines.length).length}ch + 1.5rem)`; // the digits, plus px-3 on both sides
  return (
    <div ref={scroller} role="list" aria-label="Lines" className="min-h-0 flex-1 overflow-auto bg-muted/20 font-mono text-xs">
      <div className="w-max min-w-full" style={{ height: virtualizer.getTotalSize(), paddingTop: rows[0]?.start ?? 0 }}>
        {rows.map((row) => (
          <div
            key={row.key}
            role="listitem"
            aria-current={row.index === target ? 'true' : undefined}
            className={cn('flex whitespace-pre', row.index === target && 'bg-primary/15')}
            style={{ height: LINE_PX, lineHeight: `${LINE_PX}px` }}
          >
            <span className="sticky left-0 shrink-0 border-r bg-muted px-3 text-right text-muted-foreground select-none" style={{ width: gutter }}>
              {row.index + 1}
            </span>
            <span className="pr-4 pl-3">{lines[row.index]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Fitted to the screen; a click shows it at its own size (scrolling), and another fits it again. */
function ImageView({ url, name }: { readonly url: string; readonly name: string }) {
  const [fit, setFit] = useState(true);
  return (
    <div className="flex min-h-0 flex-1 overflow-auto bg-muted/20 p-2">
      <button type="button" aria-label={fit ? 'Show at full size' : 'Fit to screen'} onClick={() => setFit(!fit)} className={cn('m-auto shrink-0', fit ? 'flex h-full w-full cursor-zoom-in items-center justify-center' : 'cursor-zoom-out')}>
        <img src={url} alt={name} className={fit ? 'max-h-full max-w-full object-contain' : 'max-w-none'} />
      </button>
    </div>
  );
}

/**
 * A PDF, drawn by `pdfjs-dist`, which is imported only when a PDF opens (its own chunk and worker); pages are fetched
 * by range as they are needed and only those in view are drawn.
 */
function PdfView({ url }: { readonly url: string }) {
  const [state, setState] = useState<Loaded<PDFDocumentProxy>>({ status: 'loading' });
  useEffect(() => {
    let closed = false;
    let destroy: (() => Promise<void>) | null = null;
    setState({ status: 'loading' });
    import('pdfjs-dist')
      .then((pdfjs) => {
        if (closed) return undefined; // closed before the renderer loaded: open nothing
        // pdfjs-dist starts (and on destroy ends) a worker of its own for each document, so no worker outlives its PDF.
        pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
        // Pages are read by range as they are drawn; the whole file is never streamed or pre-fetched.
        const task = pdfjs.getDocument({ url, disableAutoFetch: true, disableStream: true });
        destroy = () => task.destroy();
        return task.promise;
      })
      .then(
        (doc) => doc !== undefined && !closed && setState({ status: 'ready', value: doc }),
        (failure: unknown) => !closed && setState({ status: 'failed', error: messageOf(failure) }),
      );
    return () => {
      closed = true;
      void destroy?.();
    };
  }, [url]);
  if (state.status === 'loading') return <Loading label="Opening the PDF" />;
  if (state.status === 'failed') return <Failed error={state.error} />;
  return <PdfPages doc={state.value} />;
}

const PAGE_PX = 1100;

function PdfPages({ doc }: { readonly doc: PDFDocumentProxy }) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: doc.numPages, getScrollElement: () => scroller.current, estimateSize: () => PAGE_PX, overscan: 1 });
  const rows = virtualizer.getVirtualItems();
  return (
    <div ref={scroller} role="list" aria-label="Pages" className="min-h-0 flex-1 overflow-auto bg-muted/20">
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {rows.map((row) => (
          <div key={row.key} role="listitem" data-index={row.index} ref={virtualizer.measureElement} className="absolute left-0 w-full px-2 py-2" style={{ transform: `translateY(${row.start}px)` }}>
            <PdfPage doc={doc} number={row.index + 1} />
          </div>
        ))}
      </div>
    </div>
  );
}

function PdfPage({ doc, number }: { readonly doc: PDFDocumentProxy; readonly number: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let cancel: (() => void) | null = null;
    doc
      .getPage(number)
      .then((page) => {
        const element = canvas.current;
        if (cancelled || element === null) return;
        const viewport = page.getViewport({ scale: 1.5 });
        element.width = viewport.width;
        element.height = viewport.height;
        const task = page.render({ canvas: element, viewport });
        cancel = () => task.cancel();
        return task.promise;
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(messageOf(failure));
      });
    return () => {
      cancelled = true;
      cancel?.();
    };
  }, [doc, number]);
  return error === null ? (
    <canvas ref={canvas} aria-label={`Page ${number}`} className="mx-auto block h-auto max-w-full bg-white shadow-sm" />
  ) : (
    <p role="alert" className="text-center text-sm text-destructive">
      Page {number} could not be drawn: {error}
    </p>
  );
}
