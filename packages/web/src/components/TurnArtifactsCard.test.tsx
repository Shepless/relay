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

test('one file shown is its own File card; several in a turn are one "Files" card, each row opening the viewer at its line', async () => {
  await render([artifact(1, { type: 'file', path: 'docs/guide.txt', line: 7 })]);
  expect(cards()).toHaveLength(1);
  expect(cards()[0]?.textContent).toContain('guide.txt:7');
  const open = button('Open', cards()[0]) as HTMLElement;
  expect(open.className).toContain('cursor-pointer');
  await act(async () => open.click());
  await settle();
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('7line 7');
  closeDialog();
  clear();

  // a lone code file is a File card, never "Text": its name at its line, then its folder path
  await render([artifact(1, { type: 'file', path: 'src/screens/App.tsx', line: 12 })]);
  const badges = Array.from(cards()[0]?.querySelectorAll('span.h-5.bg-secondary') ?? []).map((each) => each.textContent);
  expect(badges).toEqual(['File']);
  expect(cards()[0]?.textContent).toContain('App.tsx:12src/screens/App.tsx');
  clear();

  // a lone file at the project's top is named once: no path line repeating it
  await render([artifact(1, { type: 'file', path: 'README.md' })]);
  expect(cards()[0]?.textContent?.match(/README\.md/g)).toHaveLength(1);
  clear();

  // a reply between them does not split the turn's card; the same file shown twice is two rows, each keyed by its own notice
  const keyClash = vi.spyOn(console, 'error');
  const again = artifact(4, { type: 'file', path: 'src/app.ts', line: 42 });
  await render([artifact(1, { type: 'file', path: 'src/app.ts', line: 42 }), reply(2), artifact(3, { type: 'file', path: 'README.md' }), again]);
  expect(keyClash.mock.calls.flat().join(' ')).not.toContain('same key');
  keyClash.mockRestore();
  expect(cards()).toHaveLength(1);
  const card = cards()[0] as HTMLElement;
  expect(card.textContent).toContain('Files');
  expect(card.querySelectorAll('li')).toHaveLength(3);
  // a file at the project's top says its name once, with no folder line repeating it
  expect(button('README.md', card)?.textContent).toBe('README.md');

  await act(async () => button('app.ts:42', card)?.click());
  await settle();
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('42line 42');
});

test('a turn that shows a file, keeps a report, a design and a screenshot, and proposes knowledge draws one card of five rows, each opening or answering', async () => {
  const resolveProposal = vi.fn<ArtifactActions['resolveProposal']>(() => Promise.resolve());
  const recordUrl = (path: string) => `/api/file/p-a@records/${path}`;
  await render(
    [
      artifact(1, { type: 'file', path: 'src/app.ts', line: 3 }),
      artifact(2, { type: 'report', title: 'Audit', path: 'reports/audit.md' }),
      artifact(3, { type: 'design', title: 'Home page', path: 'designs/home.html' }),
      artifact(4, { type: 'screenshot', title: 'Home QA', path: 'qa/home.png' }),
      artifact(5, { type: 'proposal', id: 'prop-1', pack: 'v3-architecture', file: 'notes.md', summary: 'Records live beside the roadmap' }),
    ],
    { recordUrl, resolveProposal },
  );
  expect(cards()).toHaveLength(1);
  const card = cards()[0] as HTMLElement;
  expect(card.querySelectorAll('li')).toHaveLength(5);
  expect(card.textContent?.match(/Saved & shared/g)).toHaveLength(1);
  const opens = ['app.ts:3', 'Audit', 'Home page', 'Home QA'].map((title) => button(title, card) as HTMLElement);
  // every control shows it is clickable, and every row's text truncates rather than widening the card at 360 px
  expect([...opens, button('Accept', card), button('Dismiss', card)].every((each) => each?.className.includes('cursor-pointer'))).toBe(true);
  expect(Array.from(card.querySelectorAll('li')).every((row) => row.className.includes('min-w-0') && row.querySelector('.truncate') !== null)).toBe(true);
  expect(card.textContent?.match(/Saved report/g)).toHaveLength(1);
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

  await act(async () => button('Accept', card)?.click());
  await settle();
  expect(resolveProposal).toHaveBeenCalledWith('prop-1', true);
  expect(button('Accept', card)).toBeUndefined();
  expect(card.textContent).toContain('Accepted');
});

test('a proposal answered before (its notice\'s server state) shows the answer, not buttons, when the chat is opened again', async () => {
  const resolveProposal = vi.fn<ArtifactActions['resolveProposal']>(() => Promise.resolve());
  const shown = { type: 'proposal', id: 'prop-3', pack: 'notes', file: 'notes.md', summary: 'Use tokens' };
  await render([artifact(1, shown, 'pending')], { recordUrl: (path) => path, resolveProposal });
  expect(button('Accept')).toBeDefined();
  clear();

  await render([artifact(1, shown, 'dismissed')], { recordUrl: (path) => path, resolveProposal });
  expect(button('Accept')).toBeUndefined();
  expect(button('Dismiss')).toBeUndefined();
  expect(document.body.textContent).toContain('Dismissed');
});

test('a proposal the owner cannot answer here offers no buttons, and a failed answer is said on its row', async () => {
  const proposal = artifact(1, { type: 'proposal', id: 'prop-2', pack: 'notes', file: 'notes.md', summary: 'Use tokens' });
  await render([proposal]);
  expect(button('Accept')).toBeUndefined();
  clear();

  await render([proposal], { recordUrl: (path) => path, resolveProposal: () => Promise.reject(new Error('No pending knowledge proposal "prop-2"')) });
  await act(async () => button('Dismiss')?.click());
  await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('No pending knowledge proposal');
  expect(button('Dismiss')).toBeDefined(); // still open to answer
});
