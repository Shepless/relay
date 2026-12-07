// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';
import { FileViewerModal, type FileKind } from './FileViewerModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** pdfjs-dist, faked: `imported` turns true only when something imports it, so a test can see it is loaded on demand. */
const pdf = vi.hoisted(() => ({ imported: false, opened: [] as { url: string; disableAutoFetch?: boolean; disableStream?: boolean }[] }));
vi.mock('pdfjs-dist', () => {
  pdf.imported = true;
  const page = { getViewport: () => ({ width: 600, height: 800 }), render: () => ({ promise: Promise.resolve(), cancel: () => undefined }) };
  return {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: (options: { url: string; disableAutoFetch?: boolean; disableStream?: boolean }) => {
      pdf.opened.push(options);
      return { promise: Promise.resolve({ numPages: 2, getPage: () => Promise.resolve(page) }), destroy: () => Promise.resolve() };
    },
  };
});

// jsdom lays nothing out: a scroller shows 600 px, and a scroll moves it where it was asked to and says so
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
  return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
});
HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
  this.scrollTop = typeof options === 'object' ? (options.top ?? 0) : 0;
  queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
};

/** The file route, faked: each path answers its type and body, and every request is kept. */
const FILES: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a/docs/notes.md': { type: 'text/markdown; charset=utf-8', body: '# Notes\n\nHello **there**' },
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

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const mount = (): Root => createRoot(document.body.appendChild(document.createElement('div')));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string, within: ParentNode = document) =>
  Array.from(within.querySelectorAll<HTMLElement>('button, a')).find((each) => each.getAttribute('aria-label') === label || each.textContent?.trim() === label);

const fileUrl = (path: string) => `/api/file/p-a/${path}`;
const notice = (text: string): ChatItem => ({ kind: 'notice', id: 2, ordinal: 2, turnId: 1, at: 1_796_637_600_000, streaming: false, noticeKind: 'show_file', text, state: null });
const actions: ChatActions = {
  answer: () => Promise.resolve(),
  loadSlicePlan: () => Promise.resolve(''),
  release: () => Promise.resolve(),
  move: () => Promise.resolve(),
  upload: () => Promise.resolve(''),
  fileUrl,
  filesExist: () => Promise.resolve([]),
};

test('a file Lead shows is an inline card (name, type, size, Open) that opens the full-screen viewer with Copy path, Download and Open raw', async () => {
  const root = mount();
  act(() => root.render(<ChatFeed turns={new Map()} items={[notice('docs/notes.md')]} running={false} openNeeds={null} actions={actions} />));
  await settle();
  const card = document.querySelector<HTMLElement>('[data-slot="card"]') ?? document.body;
  expect(card.textContent).toContain('notes.md');
  expect(card.textContent).toContain('Markdown');
  expect(card.textContent).toContain('24 B');
  expect(requests).toEqual([{ url: '/api/file/p-a/docs/notes.md', method: 'HEAD' }]); // the card reads no bytes

  await act(async () => button('Open', card)?.click());
  await settle();
  const modal = dialog() as HTMLElement;
  expect(modal.querySelector('h1')?.textContent).toBe('Notes'); // rendered Markdown
  expect(button('Download', modal)?.getAttribute('href')).toBe('/api/file/p-a/docs/notes.md?download=1');
  expect(button('Open raw', modal)?.getAttribute('href')).toBe('/api/file/p-a/docs/notes.md');
  await act(async () => button('Copy path', modal)?.click());
  expect(writeText).toHaveBeenCalledWith('docs/notes.md');
  // outside a secure context there is no clipboard: Copy says it failed rather than throwing
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  await act(async () => button('Copied', modal)?.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  await act(async () => button('Copy path', modal)?.click());
  expect(button('Copy failed', modal)).toBeDefined();
  act(() => root.unmount());
});

function open(kind: FileKind, path: string, line: number | null = null): Root {
  const root = mount();
  act(() => root.render(<FileViewerModal open onOpenChange={() => undefined} path={path} url={fileUrl(path)} meta={{ kind, size: 100 }} line={line} />));
  return root;
}

test('the viewer shows each type in its own view, opens text at its line, and loads pdfjs-dist only when a PDF opens', async () => {
  const views: [FileKind, string, string][] = [
    ['image', 'shot.png', 'img'],
    ['html', 'page.html', 'iframe[sandbox="allow-scripts"]'],
    ['audio', 'clip.mp3', 'audio[controls]'],
    ['video', 'clip.mp4', 'video[controls]'],
  ];
  for (const [kind, path, selector] of views) {
    const root = open(kind, path);
    expect(dialog()?.querySelector(selector)?.getAttribute('src')).toBe(fileUrl(path)); // streamed from the file route
    act(() => root.unmount());
  }
  const binary = open('binary', 'data.bin');
  expect(button('Download data.bin', dialog() as HTMLElement)?.getAttribute('href')).toBe(`${fileUrl('data.bin')}?download=1`);
  act(() => binary.unmount());

  const code = open('code', 'src/app.ts', 500);
  await settle();
  const marked = dialog()?.querySelector('[aria-current="true"]');
  expect(marked?.textContent).toBe('500line 500'); // the asked-for line, numbered and marked
  expect(dialog()?.querySelectorAll('[role="listitem"]').length).toBeLessThan(100); // only lines near it are drawn
  act(() => code.unmount());

  const image = open('image', 'shot.png');
  await act(async () => button('Show at full size')?.click());
  expect(button('Fit to screen')).toBeDefined();
  act(() => image.unmount());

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
