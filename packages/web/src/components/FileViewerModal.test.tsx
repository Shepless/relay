// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi, describe } from 'vitest';
import { AttachmentChips, useAttachments, type Upload } from './attachments';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';
import { fileKindOf, FileViewerModal, type FileKind } from './FileViewerModal';
import { BELOW_MD } from '../ui/use-media-query';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { OpenedRecord } from './records';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** pdfjs-dist, faked: `imported` turns true only when something imports it, so a test can see it is loaded on demand. */
const pdf = vi.hoisted(() => ({ imported: false, opened: [] as { url: string; disableAutoFetch?: boolean; disableStream?: boolean }[] }));
vi.mock('pdfjs-dist', () => {
  pdf.imported = true;
  const page = { getViewport: ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 600 * scale }), render: () => ({ promise: Promise.resolve(), cancel: () => undefined }) };
  return {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: (options: { url: string; disableAutoFetch?: boolean; disableStream?: boolean }) => {
      pdf.opened.push(options);
      return { promise: Promise.resolve({ numPages: 12, getPage: () => Promise.resolve(page) }), destroy: () => Promise.resolve() };
    },
  };
});

// jsdom lays nothing out: a scroller shows 600 px, and a scroll moves it where it was asked to and says so
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
  if (this.getAttribute('aria-label') === 'Pages') return 600;
  const canvas = this.firstElementChild;
  if (canvas instanceof HTMLCanvasElement) return 16 + 900 * Number.parseFloat(canvas.style.width) / 100;
  return 100;
});
vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
  return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
});
HTMLElement.prototype.scrollIntoView = () => undefined; // Radix Select scrolls its chosen option into view
HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
  this.scrollTop = typeof options === 'object' ? (options.top ?? 0) : 0;
  queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
};

/** Someone else's standalone page: no Relay tint, so the viewer shows it exactly as written. */
const PAGE = '<html><head></head><body><script>run()</script></body></html>';
/** The file route, faked: each path answers its type and body, and every request is kept. */
const FILES: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a/docs/notes.md': { type: 'text/markdown; charset=utf-8', body: '# Notes\n\nHello **there**' },
  '/api/file/p-a@uploads/shot%20one.png': { type: 'image/png', body: 'png' },
  '/api/file/p-a@uploads/spec%20%E2%80%94%20v2.pdf': { type: 'application/pdf', body: 'pdf' },
  '/api/file/p-a/designs/page.html': { type: 'text/html; charset=utf-8', body: '<html lang="en" data-tint="mock"><head><style>:root{--background:#123456}</style></head><body><p>Mock-up</p></body></html>' },
  '/api/file/p-a/page.html': { type: 'text/html; charset=utf-8', body: PAGE },
};
const requests: { url: string; method: string }[] = [];
const writeText = vi.fn(() => Promise.resolve());
beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      requests.push({ url, method: init?.method ?? 'GET' });
      const file = FILES[url] ?? { type: 'text/plain; charset=utf-8', body: Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`).join('\n') };
      const headers = new Headers({ 'content-type': file.type, 'content-length': String(file.body.length) });
      return Promise.resolve({ ok: true, status: 200, headers, text: () => Promise.resolve(file.body) });
    }),
  );
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals(); });
const mount = (): Root => createRoot(document.body.appendChild(document.createElement('div')));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string, within: ParentNode = document) =>
  Array.from(within.querySelectorAll<HTMLElement>('button, a')).find((each) => each.getAttribute('aria-label') === label || each.textContent?.trim() === label);
const fileUrl = (path: string) => `/api/file/p-a/${path}`;
const actions: ChatActions = {
  answer: () => Promise.resolve(),
  loadSlicePlan: () => Promise.resolve(''),
  release: () => Promise.resolve(),
  move: () => Promise.resolve(),
  upload: () => Promise.resolve(''),
  fileUrl,
  filesExist: () => Promise.resolve([]),
  loadItemBlob: () => Promise.resolve(''),
};
function open(kind: FileKind, path: string, line: number | null = null): Root {
  const root = mount();
  act(() => root.render(<FileViewerModal open onOpenChange={() => undefined} path={path} url={fileUrl(path)} meta={{ kind, size: 100 }} line={line} />));
  return root;
}
test('the viewer shows each type in its own view, opens text at its line, and loads pdfjs-dist only when a PDF opens', async () => {
  const views: [FileKind, string, string][] = [ ['image', 'shot.png', 'img'], ['audio', 'clip.mp3', 'audio[controls]'], ['video', 'clip.mp4', 'video[controls]']];
  for (const [kind, path, selector] of views) {
    const root = open(kind, path);
    expect(dialog()?.querySelector(selector)?.getAttribute('src')).toBe(fileUrl(path)); // streamed from the file route
    act(() => root.unmount());
  }
  const page = open('html', 'page.html');
  await settle();
  const frame = dialog()?.querySelector('iframe[sandbox="allow-scripts"]');
  expect(frame?.hasAttribute('src')).toBe(false);
  expect(String(frame?.getAttribute('srcdoc')).startsWith(`${PAGE}<script data-relay-anchors>`)).toBe(true); // someone else's document, rendered as written (the anchor helper follows it)
  expect(button('Open raw', dialog() as HTMLElement)).toBeUndefined(); // never launched outside the sandbox
  act(() => page.unmount());
  const binary = open('binary', 'data.bin');
  expect(button('Download data.bin', dialog() as HTMLElement)?.getAttribute('href')).toBe(`${fileUrl('data.bin')}?download=1`);
  act(() => binary.unmount());
  const code = open('code', 'src/app.ts', 500);
  await settle();
  expect(dialog()?.querySelectorAll('[role="listitem"]').length).toBeLessThan(100); // only lines near it are drawn
  act(() => code.unmount());
  expect(pdf.imported).toBe(false); // nothing above loaded the PDF renderer
  act(() => open('pdf', 'spec.pdf').unmount()); // closed before the renderer loads
  await settle();
  expect(pdf.opened).toEqual([]); // so no document (nor worker) is opened behind it
  const doc = open('pdf', 'spec.pdf');
  await settle();
  await settle();
  expect(pdf.imported).toBe(true);
  expect(pdf.opened).toEqual([{ url: fileUrl('spec.pdf'), disableAutoFetch: true, disableStream: true }]); // pages by range, never the whole file
  expect(dialog()?.querySelector('canvas[aria-label="Page 1"]')).not.toBeNull();
  act(() => doc.unmount());
});

const percent = () => dialog()?.querySelector('[aria-label="Zoom"]')?.textContent;
function dispatch(target: Element, event: Event) {
  act(() => void target.dispatchEvent(event));
  return event.defaultPrevented;
}

test('an SVG shares image wheel, pinch and reset controls', () => {
  const root = open(fileKindOf('image/svg+xml'), 'drawing.svg');
  const image = dialog()!.querySelector('img')!;
  expect(dispatch(image, new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -500 }))).toBe(true);
  expect(percent()).toBe('112%');
  dispatch(image, new MouseEvent('dblclick', { bubbles: true }));
  expect(percent()).toBe('100%');
  const pointer = (type: string, pointerId: number, clientX: number) =>
    dispatch(image, new PointerEvent(type, { bubbles: true, pointerType: 'touch', pointerId, clientX }));
  pointer('pointerdown', 1, 10);
  pointer('pointerdown', 2, 40);
  pointer('pointermove', 2, 70);
  expect(percent()).toBe('200%');
  act(() => button('Reset')!.click());
  expect(percent()).toBe('100%');
  act(() => root.unmount());
});

test('PDF zoom leaves plain wheel and one finger free to scroll and redraws pages at the settled scale', async () => {
  const root = open('pdf', 'spec.pdf');
  await settle();
  await settle();
  const pages = dialog()!.querySelector('[aria-label="Pages"]')!;
  const page = pages.querySelector('canvas')!;
  const original = page.width;
  const wheel = (options: WheelEventInit) => dispatch(pages, new WheelEvent('wheel', { cancelable: true, deltaY: -100, ...options }));
  const touch = (type: string, ...xs: number[]) => dispatch(pages, Object.assign(new Event(type, { cancelable: true }), {
    touches: xs.map(clientX => ({ clientX, clientY: 10 })),
  }));
  vi.useFakeTimers();
  try {
    expect(wheel({})).toBe(false);
    touch('touchstart', 10);
    expect(touch('touchmove', 20)).toBe(false);
    expect(percent()).toBe('100%');
    expect(wheel({ ctrlKey: true })).toBe(true);
    expect(percent()).toBe('112%');
    expect(wheel({ metaKey: true, deltaY: 100 })).toBe(true);
    expect(percent()).toBe('100%');
    act(() => button('Zoom in')!.click());
    expect(percent()).toBe('125%');
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(page.width).toBe(original * 1.25);
    act(() => button('Zoom out')!.click());
    expect(percent()).toBe('100%');
    touch('touchstart', 20, 50);
    expect(touch('touchmove', 20, 80)).toBe(true);
    expect(percent()).toBe('200%');
    touch('touchmove', 20, 320);
    expect(percent()).toBe('400%');
    touch('touchmove', 20, 50);
    expect(percent()).toBe('100%');
    touch('touchmove', 20, 22);
    expect(percent()).toBe('50%');
    touch('touchend', 20);
    expect(touch('touchmove', 30)).toBe(false);
    act(() => button('Reset')!.click());
    expect(percent()).toBe('100%');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});

test('reset keeps the same passage visible across resized PDF pages', async () => {
  // During scrolling the virtualizer measures newly mounted rows through ResizeObserver.
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly resize: (entries: Partial<ResizeObserverEntry>[]) => void) {}
    observe(target: HTMLElement) {
      if (target.getAttribute('role') !== 'listitem') return;
      queueMicrotask(() => this.resize([{ target, borderBoxSize: [{ blockSize: target.offsetHeight, inlineSize: 600 }] }]));
    }
    unobserve() {}
    disconnect() {}
  });
  const root = open('pdf', 'spec.pdf');
  await settle();
  const pages = dialog()!.querySelector<HTMLElement>('[aria-label="Pages"]')!;
  const scroll = async (top: number) => {
    await act(async () => pages.scrollTo({ top }));
  };
  const passage = (number: number, offset: number) => {
    const row = pages.querySelector<HTMLElement>(`[aria-label="Page ${number}"]`)?.parentElement;
    expect(row).toBeTruthy();
    const start = Number.parseFloat(row!.style.transform.slice('translateY('.length));
    expect(pages.scrollTop - start).toBeCloseTo(8 + offset);
    expect(pages.scrollTop - start).toBeLessThan(row!.offsetHeight);
  };
  try {
    for (let i = 0; i < 7; i++) act(() => button('Zoom in')!.click());
    expect(percent()).toBe('400%');
    await scroll(8 + 2800);
    passage(1, 2800);
    await act(async () => button('Reset')!.click());
    passage(1, 700);
    // Visit enough rows for the first pages to leave the mounted range.
    for (let i = 1; i <= 4; i++) await scroll(i * 916 + 8 + 100);
    passage(5, 100);
    await act(async () => button('Zoom in')!.click());
    passage(5, 125);
    await act(async () => button('Reset')!.click());
    passage(5, 100);
    await scroll(pages.scrollTop + 916);
    passage(6, 100);
    await scroll(pages.scrollTop - 2 * 916);
    passage(4, 100);
  } finally {
    act(() => root.unmount());
  }
});

const UPLOADS = '/srv/relay/projects/p-a/uploads';
const sent = (attachments: string[]): ChatItem => ({ kind: 'user_message', id: 1, ordinal: 1, turnId: 1, at: 1_796_637_600_000, streaming: false, text: 'Look', source: 'owner', attachments });
test('a sent image opens full screen and a sent PDF in the pdf.js viewer, each from the uploads route', async () => {
  const root = mount();
  act(() => root.render(<ChatFeed turns={new Map()} items={[sent([`${UPLOADS}/shot one.png`, `${UPLOADS}/spec — v2.pdf`])]} running={false} actions={actions} />));
  const image = '/api/file/p-a@uploads/shot%20one.png';
  expect(button('Open shot one.png')?.querySelector('img')?.getAttribute('src')).toBe(image); // a tile, before anything is opened
  await act(async () => button('Open shot one.png')?.click());
  await settle();
  expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe(image);
  act(() => button('Zoom in')!.click());
  expect(percent()).toBe('125%');
  await act(async () => button('Close', dialog() as HTMLElement)?.click());
  await act(async () => button('Open spec — v2.pdf')?.click());
  await settle();
  await settle();
  expect(pdf.opened.at(-1)?.url).toBe('/api/file/p-a@uploads/spec%20%E2%80%94%20v2.pdf');
  act(() => root.unmount());
});
function Composer({ upload }: { readonly upload: Upload }) {
  const attachments = useAttachments(upload);
  return (
    <>
      <button type="button" onClick={() => attachments.add([new File(['x'], 'shot.png', { type: 'image/png' })])}>Attach</button>
      <AttachmentChips attachments={attachments} />
    </>
  );
}
test('a picked image shows as a thumbnail while it uploads, and its object URL is let go when it is removed', async () => {
  const revoked: string[] = [];
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:shot', revokeObjectURL: (url: string) => void revoked.push(url) }));
  const root = mount();
  act(() => root.render(<Composer upload={() => new Promise<string>(() => undefined)} />));
  await act(async () => button('Attach')?.click());
  expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:shot'); // before the upload has finished
  expect(document.querySelector('[aria-label="Uploading"]')).not.toBeNull();
  await act(async () => button('Remove shot.png')?.click());
  expect(revoked).toEqual(['blob:shot']);
  expect(document.querySelector('img')).toBeNull();
  act(() => root.unmount());
});

test('the header offers the file actions in its one row on a desktop, and behind ⋯ on a phone', async () => {
  const path = 'docs/notes.md';
  const desktop = open('markdown', path);
  const header = () => dialog()?.querySelector('header') as HTMLElement;
  expect(header().querySelector('[data-slot="modal-subtitle"]')?.textContent).toBe(path);
  expect(button('Download', header())?.getAttribute('href')).toBe(`${fileUrl(path)}?download=1`);
  expect(button('Open raw', header())?.getAttribute('href')).toBe(fileUrl(path));
  await act(async () => button('Copy path', header())?.click());
  expect(writeText).toHaveBeenLastCalledWith(path);
  expect(button('Copied', header())).toBeDefined();
  act(() => desktop.unmount());

  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} }));
  const phone = open('markdown', path);
  expect(header().querySelector('[data-slot="modal-subtitle"]')).toBeNull();
  expect(button('Download', header())?.getAttribute('href')).toBe(`${fileUrl(path)}?download=1`);
  expect(button('Copy path', header())).toBeUndefined();
  expect(button('Open raw', header())).toBeUndefined();
  await act(async () => button('More file actions', header())?.click());
  const menu = document.querySelector<HTMLElement>('[aria-label="File actions"]') as HTMLElement;
  expect(menu.textContent).toContain(path);
  expect(button('Open raw', menu)?.getAttribute('href')).toBe(fileUrl(path));
  writeText.mockRejectedValueOnce(new Error('denied'));
  await act(async () => button('Copy path', menu)?.click());
  expect(button('Copy failed', menu)).toBeDefined();
  act(() => phone.unmount());
});

describe('records', () => {
  const ROUTE: Readonly<Record<string, { type: string; body: string }>> = { '/api/file/p-a@records/reports/new.md': { type: 'text/markdown; charset=utf-8', body: '# Findings' } };
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const file = ROUTE[url];
        if (file === undefined) return Promise.resolve({ ok: false, status: 404, headers: new Headers() });
        const headers = new Headers({ 'content-type': file.type, 'content-length': String(file.body.length) });
        return Promise.resolve({ ok: true, status: 200, headers, text: () => Promise.resolve(file.body), json: () => Promise.resolve(JSON.parse(file.body) as unknown) });
      }),
    );
  });
  afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
  async function renderOpened(record: { readonly path: string; readonly url: string }) {
    const onClose = vi.fn();
    const onFail = vi.fn();
    const root = pageRoot();
    await act(async () => root.render(<OpenedRecord record={record} onClose={onClose} onFail={onFail} />));
    return { onClose, onFail };
  }
  test('OpenedRecord shows a record in the viewer once its type is read, and reports a failed read then closes', async () => {
    await renderOpened({ path: 'reports/new.md', url: '/api/file/p-a@records/reports/new.md' });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    const failing = await renderOpened({ path: 'reports/gone.md', url: '/api/file/p-a@records/reports/gone.md' });
    expect(failing.onFail).toHaveBeenCalledWith(expect.objectContaining({ details: expect.stringContaining('reports/gone.md') }));
    expect(failing.onClose).toHaveBeenCalled();
  });
});
