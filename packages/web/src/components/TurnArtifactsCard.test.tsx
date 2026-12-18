// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';
import type { ArtifactActions } from './TurnArtifactsCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

/** The file route, faked: a report is Markdown, a design a web page, a screenshot an image, anything else 1,000 numbered lines of text. */
const FILES: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a@records/reports/audit.md': { type: 'text/markdown; charset=utf-8', body: '# Audit\n\nAll **clear**' },
  '/api/file/p-a@records/designs/home.html': { type: 'text/html; charset=utf-8', body: '<h1>Home</h1>' },
  '/api/file/p-a@records/qa/home.png': { type: 'image/png', body: 'png' },
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const file = FILES[url] ?? { type: 'text/plain; charset=utf-8', body: Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`).join('\n') };
      const headers = new Headers({ 'content-type': file.type, 'content-length': String(file.body.length) });
      return Promise.resolve({ ok: true, status: 200, headers, text: () => Promise.resolve(file.body) });
    }),
  );
});

/** Every root `render` mounted: unmounted before the page is cleared, so no feed observer outlives its test. */
const roots: Root[] = [];
const clear = () => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
};

afterEach(() => {
  clear();
  vi.unstubAllGlobals();
});

const actions: ChatActions = {
  answer: () => Promise.resolve(),
  loadSlicePlan: () => Promise.resolve(''),
  release: () => Promise.resolve(),
  move: () => Promise.resolve(),
  upload: () => Promise.resolve(''),
  fileUrl: (path) => `/api/file/p-a/${path}`,
  filesExist: () => Promise.resolve([]),
  loadItemBlob: () => Promise.resolve(''),
};

/** The engine's `turn_artifact` notice for `artifact`, in turn 1. */
const artifact = (id: number, shown: Record<string, unknown>, state: string | null = null): ChatItem => ({
  kind: 'notice', id, ordinal: id, turnId: 1, at: 1_796_637_600_000, streaming: false, noticeKind: 'turn_artifact', text: JSON.stringify(shown), state,
});
const reply = (id: number): ChatItem => ({ kind: 'assistant_message', id, ordinal: id, turnId: 1, at: 1_796_637_600_000, streaming: false, text: 'Done.' });

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const cards = () => Array.from(document.querySelectorAll<HTMLElement>('[data-slot="card"]'));
const button = (text: string, within: ParentNode = document) => Array.from(within.querySelectorAll<HTMLElement>('button')).find((each) => each.textContent?.includes(text));
const closeDialog = () => act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

async function render(items: readonly ChatItem[], artifactActions: ArtifactActions | null = null): Promise<void> {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<ChatFeed turns={new Map()} items={items} running={false} openNeeds={null} actions={actions} artifactActions={artifactActions} />));
  await settle();
}

test('a lone nested file opens at its line and exposes the full path as a description', async () => {
  await render([artifact(1, { type: 'file', path: 'docs/guide.txt', line: 7 })]);
  expect(cards()).toHaveLength(1);
  const open = button('guide.txt:7', cards()[0]) as HTMLElement;
  expect(open.className).toContain('cursor-pointer');
  expect(open.textContent).not.toContain('docs/guide.txt');
  expect(document.getElementById(open.getAttribute('aria-describedby') ?? '')?.textContent).toBe('docs/guide.txt');
  await act(async () => open.click());
  await settle();
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('7line 7');
  closeDialog();
});

test('a ready single file keeps its truncating name, size, type and chevron in one row', async () => {
  await render([artifact(1, { type: 'file', path: 'README.md' })]);
  const ready = cards()[0]?.querySelector('button');
  expect(ready?.disabled).toBe(false);
  expect(Array.from(ready?.children ?? []).map((child) => child.textContent)).toEqual(['', 'README.md', '8.7 KB', 'File', '']);
  expect(ready?.querySelector('.truncate')?.textContent).toBe('README.md');
  expect(ready?.lastElementChild?.tagName).toBe('svg');
});

test('several files in a turn share one Files card and each row opens the viewer at its line', async () => {
  // a reply between them does not split the turn's card; the same file shown twice is two rows, each keyed by its own notice
  const keyClash = vi.spyOn(console, 'error');
  const again = artifact(4, { type: 'file', path: 'src/app.ts', line: 42 });
  await render([artifact(1, { type: 'file', path: 'src/app.ts', line: 42 }), reply(2), artifact(3, { type: 'file', path: 'README.md' }), again]);
  expect(keyClash.mock.calls.flat().join(' ')).not.toContain('same key');
  keyClash.mockRestore();
  expect(cards()).toHaveLength(1);
  const card = cards()[0] as HTMLElement;
  expect(card.getAttribute('aria-label')).toBe('Files');
  expect(card.querySelectorAll('li')).toHaveLength(3);
  // a file at the project's top says its name once, with no folder line repeating it
  expect(card.querySelector('li:nth-child(2) .label')?.textContent).toBe('README.md');

  await act(async () => button('app.ts:42', card)?.click());
  await settle();
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('42line 42');
});

test('grouped files show the shortest distinguishing path suffix for a shared basename', async () => {
  await render([
    artifact(1, { type: 'file', path: 'packages/web/src/index.ts', line: 12 }),
    artifact(2, { type: 'file', path: 'packages/engine/src/index.ts' }),
    artifact(3, { type: 'file', path: 'packages/web/test/index.ts' }),
    artifact(4, { type: 'file', path: 'packages/web/src/index.ts', line: 18 }),
  ]);
  const labels = Array.from(cards()[0]?.querySelectorAll('li button .label') ?? []);
  expect(labels.map((label) => label.textContent)).toEqual(['web/src/index.ts:12', 'engine/src/index.ts', 'test/index.ts', 'web/src/index.ts:18']);
  expect(labels[0]?.getAttribute('title')).toBe('packages/web/src/index.ts');
});

test('a turn that shows a file, keeps a report, a design and a screenshot, and proposes knowledge draws one card of five rows, each opening (a proposal is read-only)', async () => {
  const recordUrl = (path: string) => `/api/file/p-a@records/${path}`;
  await render(
    [
      artifact(1, { type: 'file', path: 'src/app.ts', line: 3 }),
      artifact(2, { type: 'report', title: 'Audit', path: 'reports/audit.md' }),
      artifact(3, { type: 'design', title: 'Home page', path: 'designs/home.html' }),
      artifact(4, { type: 'screenshot', title: 'Home QA', path: 'qa/home.png' }),
      artifact(5, { type: 'proposal', id: 'prop-1', pack: 'v3-architecture', file: 'notes.md', summary: 'Records live beside the roadmap' }),
    ],
    { recordUrl },
  );
  expect(cards()).toHaveLength(1);
  const card = cards()[0] as HTMLElement;
  expect(card.querySelectorAll('li')).toHaveLength(5);
  expect(card.getAttribute('aria-label')).toBe('Saved & shared');
  expect(card.querySelector('[data-slot="card-head"]')).toBeNull();
  const opens = ['app.ts:3', 'Audit', 'Home page', 'Home QA'].map((title) => button(title, card) as HTMLElement);
  // every control shows it is clickable, and every row's text truncates rather than widening the card at 360 px
  expect(opens.every((each) => each?.className.includes('cursor-pointer'))).toBe(true);
  expect(Array.from(card.querySelectorAll('li')).every((row) => row.className.includes('min-w-0') && row.querySelector('.truncate') !== null)).toBe(true);
  expect(opens[1]?.querySelector('.caption')?.textContent).toBe('Report');
  expect(opens.every((row) => row.querySelectorAll('svg').length === 2)).toBe(true);
  expect(card.textContent?.match(/Visual QA screenshot/g)).toHaveLength(1);

  await act(async () => opens[0]?.click());
  await settle();
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('3line 3');
  closeDialog();

  await act(async () => opens[1]?.click());
  await settle();
  expect(dialog()?.querySelector('h1')?.textContent).toBe('Audit'); // the report rendered as Markdown
  closeDialog();

  await act(async () => opens[2]?.click());
  await settle();
  const frame = dialog()?.querySelector('iframe');
  expect(frame?.hasAttribute('srcdoc')).toBe(true); // read as text, never run under the file route's own CSP
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  closeDialog();

  await act(async () => opens[3]?.click());
  await settle();
  expect(document.querySelector('[role="dialog"] img[src="/api/file/p-a@records/qa/home.png"]')).not.toBeNull();
  closeDialog();

  // the proposal row names what it said and where it went, with nothing to answer
  expect(card.textContent).toContain('Records live beside the roadmap');
  expect(card.textContent).toContain('v3-architecture/notes.md');
  expect(button('Accept', card)).toBeUndefined();
  expect(button('Dismiss', card)).toBeUndefined();
});

test('a historical proposal is read-only: pending offers no buttons and an answered one shows its answer', async () => {
  const shown = { type: 'proposal', id: 'prop-3', pack: 'notes', file: 'notes.md', summary: 'Use tokens' };
  await render([artifact(1, shown, 'pending')], { recordUrl: (path) => path });
  expect(button('Accept')).toBeUndefined();
  expect(button('Dismiss')).toBeUndefined();
  expect(document.body.textContent).not.toMatch(/Accepted|Dismissed/);
  clear();

  await render([artifact(1, shown, 'dismissed')], { recordUrl: (path) => path });
  expect(button('Dismiss')).toBeUndefined();
  expect(document.body.textContent).toContain('Dismissed');
});

test('a design saved and then shown by its path is one row keeping the saved title, and distinct paths keep every row in order', async () => {
  await render(
    [
      artifact(1, { type: 'design', title: 'Home page', path: 'designs/home.html' }),
      artifact(2, { type: 'report', title: 'Audit', path: 'reports/audit.md' }),
      artifact(3, { type: 'design', title: 'Home', path: 'designs/home.html' }), // `show_file`'s title, derived from the file name
    ],
    { recordUrl: (path) => path },
  );
  const rows = Array.from(cards()[0]?.querySelectorAll('li') ?? []).map((row) => row.querySelector('.label')?.textContent);
  expect(rows).toEqual(['Home page', 'Audit']);
  clear();

  // shown first, then saved: the saved title still wins, in the row's original place
  await render(
    [
      artifact(1, { type: 'design', title: 'Home', path: 'designs/home.html' }),
      artifact(2, { type: 'report', title: 'Audit', path: 'reports/audit.md' }),
      artifact(3, { type: 'design', title: 'Home page', path: 'designs/home.html' }),
    ],
    { recordUrl: (path) => path },
  );
  expect(Array.from(cards()[0]?.querySelectorAll('li .label') ?? []).map((label) => label.textContent)).toEqual(['Home page', 'Audit']);
});
