import { IconButton } from '../Button';
import { useEffect, useRef, useState } from 'react';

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
export function Pdf({ src, worker }: { src: string; worker?: string }) {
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
