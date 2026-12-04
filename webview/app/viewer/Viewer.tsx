import { Button, IconButton } from '../Button';
import { useEffect, useMemo, useRef, useState } from 'react';
import { hostCapabilities } from '../hostCapabilities';
import { fileLink, isWebLink } from '../links';
import type { ViewerFile } from '../../../src/shared/contracts/viewer';
import type { Bridge } from '../bridge';
import { Markdown } from '../Markdown';
import { Icon } from '../ui';

type Act = 'edit' | 'open' | 'reveal' | 'browser' | 'changes';

/**
 * The Relay Viewer: any file Relay shows you, as what it is. Markdown as a page, pictures, PDFs, video
 * and sound, tables, JSON, code and text; anything else described, with a way to open it in VS Code.
 * One tab per file; it follows the file as it changes. Editing is one button away, never by accident.
 */
export function Viewer({ bridge, file, src, line, sessionId, pdfWorker, onFile }: { bridge: Bridge; file: string; src: string; line?: number; sessionId?: string; pdfWorker?: string; /** Shown inside Relay: a file this one links to is opened by Relay, not in a tab. */ onFile?(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void }) {
  const [shown, setShown] = useState<ViewerFile | undefined>();
  const [version, setVersion] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void bridge.host('host.viewer.read', { file, sessionId }).then((answer) => {
      if (current) {
        setFailed(!answer.ok);
        if (answer.ok) {
          setShown(answer.value);
        }
      }
    });
    return () => {
      current = false;
    };
  }, [bridge, file, sessionId, version]);
  useEffect(() => bridge.onRefresh(() => setVersion((n) => n + 1)), [bridge]);
  const act = (action: Act) => void bridge.host('host.viewer.act', { file, action, sessionId, line });
  if (failed) {
    return <p className="k-empty">This file could not be read.</p>;
  }
  if (!shown) {
    return <p className="k-empty">Loading…</p>;
  }
  // (the same address with the version on it, so a picture or a PDF that changed is loaded again)
  const address = version ? `${src}${src.includes('?') ? '&' : '?'}v=${version}` : src;
  return <ViewerPage file={shown} src={address} line={line} pdfWorker={pdfWorker} onAct={act} onLink={(href) => openLink(bridge, href, shown.path, sessionId, onFile)} />;
}

/** A link in a markdown file: a web page in the browser, a file (from the file's own folder) in the Viewer. */
function openLink(bridge: Bridge, href: string, from: string, sessionId: string | undefined, onFile?: (path: string, from: { cwd?: string; line?: number; sessionId?: string }) => void): void {
  if (isWebLink(href)) {
    void bridge.host('host.openExternal', { url: href });
    return;
  }
  const file = fileLink(href);
  if (file) {
    const cwd = from.replace(/[\\/][^\\/]*$/, '');
    if (onFile) {
      onFile(file.path, { cwd, line: file.line, sessionId });
    } else {
      void bridge.host('host.openFile', { path: file.path, cwd, line: file.line, sessionId });
    }
  }
}

/** The page for one file, drawn from what was read: its bar, a note on where it is, and the file as what it is. */
export function ViewerPage({ file, src, line, pdfWorker, onAct, onLink }: { file: ViewerFile; src: string; line?: number; pdfWorker?: string; onAct(action: Act): void; onLink(href: string): void }) {
  const folder = src.replace(/\/[^/?]*(\?.*)?$/, '');
  const isWeb = hostCapabilities().isWeb;
  return (
    <div className={`viewer viewer-${file.kind}`}>
      <header className="viewer-bar">
        <Icon name={ICON[file.kind]} />
        <span className="viewer-name" title={file.path}>
          {file.name}
        </span>
        <span className="viewer-path">{file.kind === 'missing' ? '' : file.path}</span>
        <span className="spacer" />
        {file.changed ? (
          <Button title="What the chat changed in it, as a diff" onClick={() => onAct('changes')}>
            <Icon name="diff" /> Show changes
          </Button>
        ) : null}
        {file.kind !== 'missing' && !isWeb ? (
          <>
            <Button title="Open its source in an editor, to change it" onClick={() => onAct(file.kind === 'other' ? 'open' : 'edit')}>
              <Icon name={file.kind === 'other' ? 'link-external' : 'edit'} /> {file.kind === 'other' ? 'Open in VS Code' : 'Edit'}
            </Button>
            <IconButton icon="folder-opened" label="Show it in the file list" onClick={() => onAct('reveal')} />
          </>
        ) : null}
      </header>
      {file.where ? <div className="viewer-where">{file.where}</div> : null}
      {file.cut ? <div className="viewer-where">This file is large: the first 2 MB are shown.{isWeb ? '' : ' Edit opens all of it.'}</div> : null}
      <div className="viewer-body">{body(file, src, folder, line, pdfWorker, onAct, onLink, isWeb)}</div>
    </div>
  );
}

const ICON: Record<ViewerFile['kind'], string> = { markdown: 'markdown', html: 'globe', image: 'file-media', pdf: 'file-pdf', text: 'file-code', csv: 'table', json: 'json', video: 'device-camera-video', audio: 'unmute', other: 'file-binary', missing: 'warning' };

function body(file: ViewerFile, src: string, folder: string, line: number | undefined, pdfWorker: string | undefined, onAct: (action: Act) => void, onLink: (href: string) => void, isWeb: boolean) {
  switch (file.kind) {
    case 'markdown':
      return (
        <div className="viewer-page">
          <Markdown text={file.text ?? ''} onLink={onLink} imagesFrom={folder} />
        </div>
      );
    case 'image':
      return <Picture src={src} name={file.name} />;
    case 'pdf':
      return <Pdf src={src} worker={pdfWorker} />;
    case 'video':
      return <video className="viewer-media" src={src} controls />;
    case 'audio':
      return <audio className="viewer-audio" src={src} controls />;
    case 'csv':
      return <Table text={file.text ?? ''} tabs={/\.tsv$/i.test(file.name)} />;
    case 'json':
      return <Json text={file.text ?? ''} />;
    case 'text':
      return <Code text={file.text ?? ''} line={line} />;
    case 'missing':
      return (
        <div className="k-box viewer-note">
          <Icon name="warning" />
          <div>
            <b>{file.name} is not there.</b>
            <p>It may not have been written yet, or it was moved or removed. This tab shows it if it appears.</p>
            {file.looked.length ? (
              <>
                <p>Looked for it in:</p>
                <ul>
                  {file.looked.map((place) => (
                    <li key={place}>
                      <code>{place}</code>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        </div>
      );
    default:
      return (
        <div className="k-box viewer-note">
          <Icon name="file-binary" />
          <div>
            <b>{file.name}</b>
            <p>{size(file.size)}. Relay does not show this kind of file itself.</p>
            {!isWeb ? (
              <Button variant="primary" onClick={() => onAct('open')}>
                <Icon name="link-external" /> Open in VS Code
              </Button>
            ) : null}
          </div>
        </div>
      );
  }
}

/** A size in plain words. */
export function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A picture: fitted to the tab, actual size on a click, on a checkerboard so transparency shows. */
function Picture({ src, name }: { src: string; name: string }) {
  const [actual, setActual] = useState(false);
  return (
    <div className={`viewer-picture${actual ? ' actual' : ''}`}>
      <img src={src} alt={name} title={actual ? 'Click to fit' : 'Click for actual size'} onClick={() => setActual(!actual)} />
    </div>
  );
}

const CODE_CHUNK = 200;

/** Text and code with line numbers; grouped into 200-line chunks with content-visibility: auto; a line asked for is marked and scrolled to. */
export function Code({ text, line }: { text: string; line?: number }) {
  const marked = useRef<HTMLDivElement>(null);
  const chunks = useMemo(() => {
    const lines = text.replace(/\n$/, '').split('\n');
    const out: { start: number; lines: string[] }[] = [];
    for (let start = 0; start < lines.length; start += CODE_CHUNK) {
      out.push({ start, lines: lines.slice(start, start + CODE_CHUNK) });
    }
    return out;
  }, [text]);
  useEffect(() => marked.current?.scrollIntoView({ block: 'center' }), [line, text]);
  return (
    <div className="viewer-code" role="document">
      {chunks.map((chunk) => (
        <div key={chunk.start} className="code-chunk">
          {chunk.lines.map((content, offset) => {
            const number = chunk.start + offset + 1;
            return (
              <div key={number} ref={number === line ? marked : undefined} className={`code-line${number === line ? ' at' : ''}`}>
                <span className="code-n">{number}</span>
                <span className="code-t">{content || ' '}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** Rows of a CSV or TSV file: quoted fields may hold commas, quotes ("") and line breaks. */
export function parseTable(text: string, tabs: boolean): string[][] {
  const separator = tabs ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"' && !cell) {
      quoted = true;
    } else if (char === separator) {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') {
        index++;
      }
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const ROWS_SHOWN = 5000;

/** A table, its first row as the header, kept in view while scrolling. */
export function Table({ text, tabs }: { text: string; tabs: boolean }) {
  const rows = useMemo(() => parseTable(text, tabs), [text, tabs]);
  if (!rows.length) {
    return <p className="k-empty">This file is empty.</p>;
  }
  const [head, ...rest] = rows;
  return (
    <div className="viewer-table">
      <table>
        <thead>
          <tr>
            {head.map((cell, index) => (
              <th key={index}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rest.slice(0, ROWS_SHOWN).map((row, index) => (
            <tr key={index}>
              {row.map((cell, column) => (
                <td key={column}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rest.length > ROWS_SHOWN ? <p className="hint">The first {ROWS_SHOWN} of {rest.length} rows are shown.</p> : null}
    </div>
  );
}

/** JSON as a tree: objects and lists fold, the first two levels open. Text that is not valid JSON is shown as it is. */
export function Json({ text }: { text: string }) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false as const };
    }
  }, [text]);
  if (!parsed.ok) {
    return (
      <>
        <div className="viewer-where">This is not valid JSON (it may have comments), so it is shown as text.</div>
        <Code text={text} />
      </>
    );
  }
  return (
    <div className="viewer-json">
      <JsonNode value={parsed.value} depth={0} />
    </div>
  );
}

function JsonNode({ value, depth, name }: { value: unknown; depth: number; name?: string }) {
  const label = name !== undefined ? <span className="json-key">{name}: </span> : null;
  if (value === null || typeof value !== 'object') {
    return (
      <div className="json-leaf">
        {label}
        <span className={`json-${value === null ? 'null' : typeof value}`}>{typeof value === 'string' ? JSON.stringify(value) : String(value)}</span>
      </div>
    );
  }
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index), item] as const) : Object.entries(value as Record<string, unknown>);
  const open = Array.isArray(value) ? '[' : '{';
  const close = Array.isArray(value) ? ']' : '}';
  return (
    <details className="json-node" open={depth < 2}>
      <summary>
        {label}
        {open}
        <span className="json-count">
          {entries.length} {Array.isArray(value) ? (entries.length === 1 ? 'item' : 'items') : entries.length === 1 ? 'key' : 'keys'}
        </span>
        {close}
      </summary>
      <div className="json-children">
        {entries.slice(0, 1000).map(([key, item]) => (
          <JsonNode key={key} value={item} depth={depth + 1} name={key} />
        ))}
      </div>
    </details>
  );
}

/**
 * pdf.js reads a PDF in a worker. A page in VS Code cannot start one from the extension's files (they
 * are another origin), so its code is fetched and started from memory, once. If that is refused,
 * pdf.js is pointed at the file and finds its own way.
 */
let pdfWorker: Promise<void> | undefined;
function startPdfWorker(pdfjs: typeof import('pdfjs-dist'), worker: string | undefined): Promise<void> {
  if (!worker) {
    return Promise.resolve();
  }
  pdfWorker ??= (async () => {
    try {
      const code = await (await fetch(worker)).text();
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      try {
        pdfjs.GlobalWorkerOptions.workerPort = new Worker(url, { type: 'module' });
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      pdfjs.GlobalWorkerOptions.workerSrc = worker;
    }
  })();
  return pdfWorker;
}

/** A PDF, rendered lazily page by page as pages scroll into view (off-screen canvases released, worker/document destroyed on unmount). */
function Pdf({ src, worker }: { src: string; worker?: string }) {
  const holder = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pages, setPages] = useState(0);
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    let cancelled = false;
    const target = holder.current;
    if (!target) {
      return;
    }
    target.replaceChildren();
    let loadingTask: { destroy(): Promise<void> } | undefined;
    let doc: { numPages: number; getPage(n: number): Promise<any>; destroy(): Promise<void> } | undefined;
    let observer: IntersectionObserver | undefined;
    const tasks = new Map<number, { cancel(): void }>();
    const rendered = new Set<number>();

    const releaseCanvas = (canvas: HTMLCanvasElement, pageNum: number) => {
      tasks.get(pageNum)?.cancel();
      tasks.delete(pageNum);
      rendered.delete(pageNum);
      canvas.width = 0;
      canvas.height = 0;
    };

    void (async () => {
      try {
        const pdfjs = await import(/* webpackChunkName: "pdf" */ 'pdfjs-dist');
        await startPdfWorker(pdfjs, worker);
        if (cancelled) {
          return;
        }
        const task = pdfjs.getDocument({ url: src, isEvalSupported: false });
        loadingTask = task;
        const loaded = await task.promise;
        if (cancelled) {
          void loaded.destroy();
          return;
        }
        doc = loaded;
        setPages(loaded.numPages);
        const total = Math.min(loaded.numPages, 300);
        const width = Math.max(320, target.clientWidth - 24);
        const dpr = window.devicePixelRatio || 1;
        // Read page 1's aspect ratio for initial placeholder sizing so scrolling stays stable
        const first = await loaded.getPage(1);
        if (cancelled) {
          return;
        }
        const firstBase = first.getViewport({ scale: 1 });
        const cssWidth = width * zoom;
        const defaultHeight = Math.round((firstBase.height / firstBase.width) * cssWidth);

        const canvases = new Map<number, HTMLCanvasElement>();
        const renderPage = async (pageNum: number) => {
          if (cancelled || !doc || rendered.has(pageNum)) {
            return;
          }
          const canvas = canvases.get(pageNum);
          if (!canvas) {
            return;
          }
          rendered.add(pageNum);
          try {
            const page = await doc.getPage(pageNum);
            if (cancelled || !rendered.has(pageNum)) {
              return;
            }
            const base = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: (width / base.width) * zoom * dpr });
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            canvas.style.width = `${viewport.width / dpr}px`;
            canvas.style.height = `${viewport.height / dpr}px`;
            const renderTask = page.render({ canvas, canvasContext: canvas.getContext('2d') as CanvasRenderingContext2D, viewport });
            tasks.set(pageNum, renderTask);
            await renderTask.promise;
            tasks.delete(pageNum);
          } catch {
            tasks.delete(pageNum);
            rendered.delete(pageNum);
          }
        };

        for (let number = 1; number <= total; number++) {
          const canvas = window.document.createElement('canvas');
          canvas.className = 'pdf-page';
          canvas.dataset.page = String(number);
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${defaultHeight}px`;
          target.appendChild(canvas);
          canvases.set(number, canvas);
        }

        if (typeof IntersectionObserver !== 'undefined') {
          observer = new IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                const canvas = entry.target as HTMLCanvasElement;
                const pageNum = Number(canvas.dataset.page);
                if (entry.isIntersecting) {
                  void renderPage(pageNum);
                } else if (rendered.has(pageNum)) {
                  releaseCanvas(canvas, pageNum);
                }
              }
            },
            { rootMargin: '400px 0px' },
          );
          canvases.forEach((canvas) => observer?.observe(canvas));
        } else {
          for (let number = 1; number <= total && !cancelled; number++) {
            await renderPage(number);
          }
        }
      } catch {
        if (!cancelled) {
          setProblem('This PDF could not be shown. Edit opens it with whatever VS Code has for PDFs.');
        }
      }
    })();
    return () => {
      cancelled = true;
      observer?.disconnect();
      tasks.forEach((task) => task.cancel());
      tasks.clear();
      rendered.clear();
      target.querySelectorAll('canvas').forEach((canvas) => {
        canvas.width = 0;
        canvas.height = 0;
      });
      target.replaceChildren();
      if (doc) {
        void doc.destroy();
      } else if (loadingTask) {
        void loadingTask.destroy();
      }
    };
  }, [src, worker, zoom]);
  return (
    <div className="viewer-pdf">
      <div className="pdf-tools">
        <IconButton icon="zoom-out" label="Smaller" onClick={() => setZoom((value) => Math.max(0.5, value - 0.25))} />
        <span>{Math.round(zoom * 100)}%</span>
        <IconButton icon="zoom-in" label="Larger" onClick={() => setZoom((value) => Math.min(3, value + 0.25))} />
        {pages ? <span className="hint">{pages > 300 ? `the first 300 of ${pages} pages` : `${pages} page${pages === 1 ? '' : 's'}`}</span> : null}
      </div>
      {problem ? <p className="problem">{problem}</p> : null}
      <div ref={holder} className="pdf-pages" />
    </div>
  );
}
