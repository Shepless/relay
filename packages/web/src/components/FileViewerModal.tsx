import type { RenderedSurface } from '@relay-v3/contract';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button as UiButton } from '../ui/button';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ChatMarkdown } from './ChatMarkdown';
import { HtmlFrame, openPreview, PreviewToolbar } from './InlineHtmlPreview';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button, IconButton } from './relay/Button';
import { Icon, Spinner, type IconName } from './relay/Icon';
import { clampZoom, pinchStep, useZoomPan, wheelZoomFactor, ZoomPanSurface } from './relay/ZoomPanSurface';
import { describeSurface } from '../transport/error';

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

export const KIND_ICON: Readonly<Record<FileKind, IconName>> = {
  markdown: 'file-text',
  code: 'file-code',
  image: 'image',
  pdf: 'file-text',
  html: 'app-window',
  audio: 'music',
  video: 'film',
  binary: 'file',
};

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
  const phone = useMediaQuery(BELOW_MD);
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={name}
      description={path}
      icon={<Icon name={KIND_ICON[meta.kind]} className="text-muted-foreground" />}
      // A phone has no room for the path beside the actions: it is in the ⋯ menu there.
      subtitle={phone ? undefined : <span title={note ? `${note} · ${path}` : path}>{note && <span className="text-foreground">{note} · </span>}{path}</span>}
      actions={<><FileToolbar path={path} note={note} url={url} kind={meta.kind} />{actions}</>}
    >
      <FileView url={url} name={name} meta={meta} line={line} />
    </Modal>
  );
}

const downloadUrl = (url: string): string => `${url}?download=1`;

interface FileActionsProps {
  readonly path: string;
  readonly url: string;
  /** Offers Open raw. */
  readonly raw: boolean;
  readonly note?: string | undefined;
}

/** What can be done with a shown file, sized to the screen. */
export function FileToolbar({ kind, ...file }: Omit<FileActionsProps, 'raw'> & { readonly kind: FileKind }) {
  const Actions = useMediaQuery(BELOW_MD) ? PhoneActions : DesktopActions;
  // A web page has no Open raw, so it only ever runs inside the viewer's sandboxed frame.
  return <Actions {...file} raw={kind !== 'html'} />;
}

/** Copy path and what it last said. The clipboard is missing outside a secure context (plain http off localhost): it then says it failed. */
export function useCopyPath(path: string) {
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
  const icon: IconName = copied === true ? 'check' : 'copy';
  return { said, icon, copy, reset: () => setCopied(false) };
}

function DesktopActions({ path, url, raw }: FileActionsProps) {
  const { said, icon, copy, reset } = useCopyPath(path);
  return (
    <>
      <Button variant="ghost" size="sm" icon={icon} onClick={copy} onBlur={reset}>
        {said}
      </Button>
      <UiButton asChild variant="ghost" size="sm">
        <a href={downloadUrl(url)} download>
          <Icon name="download" size={14} /> Download
        </a>
      </UiButton>
      {raw && (
        <UiButton asChild variant="ghost" size="sm">
          <a href={url} target="_blank" rel="noreferrer">
            <Icon name="external-link" size={14} /> Open raw
          </a>
        </UiButton>
      )}
    </>
  );
}

const MENU_ROW = 'w-full justify-start touch-row';

/** Download stays in the header; the rest, with the full path, is behind ⋯. */
function PhoneActions({ path, url, raw, note }: FileActionsProps) {
  const { said, icon, copy, reset } = useCopyPath(path);
  return (
    <>
      <UiButton asChild variant="ghost" size="icon-sm">
        <a href={downloadUrl(url)} download aria-label="Download">
          <Icon name="download" />
        </a>
      </UiButton>
      <Popover onOpenChange={reset}>
        <PopoverTrigger asChild>
          <IconButton icon="ellipsis" label="More file actions" size="sm" />
        </PopoverTrigger>
        <PopoverContent variant="menu" align="end" aria-label="File actions" collisionPadding={10}>
          <Button variant="ghost" icon={icon} onClick={copy} className={MENU_ROW}>
            {said}
          </Button>
          {raw && (
            <UiButton asChild variant="ghost" className={MENU_ROW}>
              <a href={url} target="_blank" rel="noreferrer">
                <Icon name="external-link" size={14} /> Open raw
              </a>
            </UiButton>
          )}
          <div className="mt-1 border-t border-edge px-2 pt-2 pb-1 text-xs break-all text-muted-foreground">
            {note && <p className="text-foreground">{note}</p>}
            <p className="font-mono">{path}</p>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}

/** The file shown as what it is, filling the flex column it is placed in. */
export function FileView({ url, name, meta, line }: { readonly url: string; readonly name: string; readonly meta: FileMeta; readonly line: number | null }) {
  switch (meta.kind) {
    case 'markdown':
      return <TextView url={url} size={meta.size}>{(text) => <MarkdownView text={text} />}</TextView>;
    case 'code':
      return <TextView url={url} size={meta.size}>{(text) => <CodeLines text={text} line={line} />}</TextView>;
    case 'image':
      return <ImageView key={url} url={url} name={name} />;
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
          <UiButton asChild variant="primary" size="sm">
            <a href={downloadUrl(url)} download>
              <Icon name="download" size={14} /> Download {name}
            </a>
          </UiButton>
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
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-hairline bg-sidebar px-2 py-1.5">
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

function Failed({ surface }: { readonly surface: RenderedSurface }) {
  return <Centred><OwnerSurface variant="inline" prefix="Couldn’t read this file" surface={surface} /></Centred>;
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

type Loaded<T> = { readonly status: 'loading' } | { readonly status: 'ready'; readonly value: T } | { readonly status: 'failed'; readonly error: RenderedSurface };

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
        if (!abort.signal.aborted) setState({ status: 'failed', error: describeSurface(failure) });
      });
    return () => abort.abort();
  }, [url, truncated]);
  if (state.status === 'loading') return <Loading label="Reading the file" />;
  if (state.status === 'failed') return <Failed surface={state.error} />;
  return (
    <>
      {truncated && <p className="shrink-0 border-b border-hairline bg-sidebar px-4 py-1.5 text-xs text-muted-foreground">Showing the first 2 MB. Open raw or Download for the whole file.</p>}
      {children(state.value)}
    </>
  );
}

function MarkdownView({ text }: { readonly text: string }) {
  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background">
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
    <div ref={scroller} role="list" aria-label="Lines" className="min-h-0 flex-1 overflow-auto bg-background font-mono text-xs tabular-nums">
      <div className="w-max min-w-full" style={{ height: virtualizer.getTotalSize(), paddingTop: rows[0]?.start ?? 0 }}>
        {rows.map((row) => (
          <div
            key={row.key}
            role="listitem"
            aria-current={row.index === target ? 'true' : undefined}
            className={cn('flex whitespace-pre', row.index === target && 'bg-primary/15')}
            style={{ height: LINE_PX, lineHeight: `${LINE_PX}px` }}
          >
            <span className="sticky left-0 shrink-0 border-r border-edge bg-sidebar px-3 text-right text-muted-foreground select-none" style={{ width: gutter }}>
              {row.index + 1}
            </span>
            <span className="pr-4 pl-3">{lines[row.index]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ImageView({ url, name }: { readonly url: string; readonly name: string }) {
  const controller = useZoomPan();
  return (
    <div className="min-h-0 flex-1 bg-sidebar" onDoubleClick={event => {
      if (!(event.target instanceof Element && event.target.closest('button'))) controller.reset();
    }}>
      <ZoomPanSurface controller={controller} floatingControls>
        <div className="flex size-full items-center justify-center p-2">
          <img src={url} alt={name} draggable={false} className="max-h-full max-w-full object-contain" />
        </div>
      </ZoomPanSurface>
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
        (failure: unknown) => !closed && setState({ status: 'failed', error: describeSurface(failure) }),
      );
    return () => {
      closed = true;
      void destroy?.();
    };
  }, [url]);
  if (state.status === 'loading') return <Loading label="Opening the PDF" />;
  if (state.status === 'failed') return <Failed surface={state.error} />;
  return <PdfPages doc={state.value} />;
}

const PAGE_PX = 1100;
const PAGE_INSET = 8;

const PDF_MIN = 0.5;
const PDF_MAX = 4;

function pdfZoom(value: number) {
  return Math.min(PDF_MAX, Math.max(PDF_MIN, clampZoom(value)));
}

function touchPair({ touches }: TouchEvent) {
  const [a, b] = touches;
  if (touches.length !== 2 || !a || !b) return null;
  return { a: { x: a.clientX, y: a.clientY }, b: { x: b.clientX, y: b.clientY } };
}

function PdfPages({ doc }: { readonly doc: PDFDocumentProxy }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const currentZoom = useEffectEvent(() => zoom);
  // Keep unscaled content heights so even pages outside the mounted range resize with the document.
  const heights = useMemo(() => new Map<number, number>(), [doc]);
  const anchor = useRef<{ index: number; offset: number } | null>(null);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: doc.numPages,
    getScrollElement: () => scroller.current,
    estimateSize: index => (heights.get(index) ?? PAGE_PX) * zoom + 2 * PAGE_INSET,
    measureElement: (element, entry) => {
      const size = entry?.borderBoxSize[0]?.blockSize ?? element.offsetHeight;
      const index = Number(element.dataset.index);
      heights.set(index, (size - 2 * PAGE_INSET) / zoom);
      return size;
    },
    overscan: 1,
  });
  const rows = virtualizer.getVirtualItems();

  function changeZoom(next: number | ((current: number) => number)) {
    if (typeof next === 'number' && pdfZoom(next) === zoom && !anchor.current) return;
    const top = scroller.current!.scrollTop;
    const row = virtualizer.getVirtualItemForOffset(top);
    if (row && top > 0 && !anchor.current) {
      anchor.current = { index: row.index, offset: (top - row.start - PAGE_INSET) / zoom };
    }
    virtualizer.measure();
    setZoom(current => pdfZoom(typeof next === 'number' ? next : next(current)));
  }
  const gestureZoom = useEffectEvent(changeZoom);

  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) return;
    anchor.current = null;
    const start = virtualizer.getOffsetForIndex(saved.index, 'start')?.[0];
    if (start !== undefined) virtualizer.scrollToOffset(start + PAGE_INSET + saved.offset * zoom);
  });

  useEffect(() => {
    const element = scroller.current!;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode);
      gestureZoom(current => current * factor);
    };
    // Always measure from the start, even after the fingers pass a zoom limit.
    let start: ReturnType<typeof touchPair> = null;
    let startZoom = 1;
    const track = (event: TouchEvent) => {
      start = touchPair(event);
      startZoom = currentZoom();
    };
    const move = (event: TouchEvent) => {
      if (!start) return;
      const to = touchPair(event);
      if (!to) return;
      event.preventDefault();
      const view = { zoom: startZoom, pan: { x: 0, y: 0 } };
      gestureZoom(pinchStep(view, start.a, start.b, to.a, to.b).zoom);
    };
    const listeners = new AbortController();
    const { signal } = listeners;
    element.addEventListener('wheel', wheel, { signal, passive: false });
    element.addEventListener('touchstart', track, { signal, passive: true });
    element.addEventListener('touchmove', move, { signal, passive: false });
    element.addEventListener('touchend', track, { signal });
    element.addEventListener('touchcancel', track, { signal });
    return () => listeners.abort();
  }, []);

  return (
    <>
      <div role="group" aria-label="Zoom" className="flex shrink-0 items-center justify-center gap-1 border-b border-hairline bg-sidebar py-1.5 pointer-coarse:gap-3">
        <IconButton size="sm" label="Zoom out" icon="minus" disabled={zoom <= PDF_MIN} onClick={() => changeZoom(zoom / 1.25)} />
        <span className="w-11 text-center text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
        <IconButton size="sm" label="Zoom in" icon="plus" disabled={zoom >= PDF_MAX} onClick={() => changeZoom(zoom * 1.25)} />
        <IconButton size="sm" label="Reset" icon="rotate-ccw" onClick={() => changeZoom(1)} />
      </div>
      <div ref={scroller} role="list" aria-label="Pages" className="min-h-0 flex-1 overflow-auto bg-sidebar" style={{ touchAction: 'pan-x pan-y' }}>
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {rows.map((row) => (
            <div key={row.key} role="listitem" data-index={row.index} ref={virtualizer.measureElement} className="absolute left-0 w-full" style={{ padding: PAGE_INSET, transform: `translateY(${row.start}px)` }}>
              <PdfPage doc={doc} number={row.index + 1} zoom={zoom} estimatedHeight={row.size - 2 * PAGE_INSET} />
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

function PdfPage({ doc, number, zoom, estimatedHeight }: {
  readonly doc: PDFDocumentProxy;
  readonly number: number;
  readonly zoom: number;
  readonly estimatedHeight: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [baseWidth, setBaseWidth] = useState<number>();
  const [error, setError] = useState<RenderedSurface | null>(null);
  useEffect(() => {
    let cancelled = false;
    let cancel: (() => void) | null = null;
    // Resize immediately in CSS. Keep the last bitmap during a gesture and redraw once it settles.
    const draw = () => doc
      .getPage(number)
      .then((page) => {
        const element = canvas.current;
        if (cancelled || element === null) return;
        const base = page.getViewport({ scale: 1.5 });
        setBaseWidth(base.width);
        // Bound bitmap memory independently of the displayed size.
        const scale = Math.min(zoom, Math.sqrt(8_000_000 / (base.width * base.height)));
        const viewport = page.getViewport({ scale: 1.5 * scale });
        element.width = viewport.width;
        element.height = viewport.height;
        const task = page.render({ canvas: element, viewport });
        cancel = () => task.cancel();
        return task.promise;
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(describeSurface(failure));
      });
    const timer = canvas.current?.hasAttribute('width') ? window.setTimeout(draw, 100) : undefined;
    if (timer === undefined) void draw();
    return () => {
      window.clearTimeout(timer);
      cancelled = true;
      cancel?.();
    };
  }, [doc, number, zoom]);
  return error === null ? (
    <canvas ref={canvas} aria-label={`Page ${number}`} className="mx-auto block h-auto bg-white shadow-sm"
      style={{
        width: `${zoom * 100}%`,
        maxWidth: baseWidth === undefined ? '100%' : baseWidth * zoom,
        // A newly mounted canvas has a default 2:1 aspect ratio until the page loads.
        height: baseWidth === undefined ? estimatedHeight : undefined,
      }} />
  ) : (
    <OwnerSurface variant="inline" prefix={`Page ${number} could not be drawn`} surface={error} />
  );
}
