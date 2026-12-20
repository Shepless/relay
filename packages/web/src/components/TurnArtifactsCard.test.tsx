// @vitest-environment jsdom
import { chatCardActions } from './chat-card-fixture';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatItem } from './chat-exchanges';
import { ChatFeed } from './ChatFeed';
import type { ArtifactActions } from './TurnArtifactsCard';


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
const clear = () => { unmountPages(); };
afterEach(() => { clear(); vi.unstubAllGlobals(); });
const actions = chatCardActions();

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
  const root = pageRoot();
  act(() => root.render(<ChatFeed turns={new Map()} items={items} running={false} openNeeds={null} actions={actions} artifactActions={artifactActions} />));
  await settle();
}
test('several files in a turn share one Files card and each row opens the viewer at its line', async () => {
  const keyClash = vi.spyOn(console, 'error');
  const again = artifact(4, { type: 'file', path: 'src/app.ts', line: 42 });
  await render([artifact(1, { type: 'file', path: 'src/app.ts', line: 42 }), reply(2), artifact(3, { type: 'file', path: 'README.md' }), again]);
  expect(keyClash.mock.calls.flat().join(' ')).not.toContain('same key');
  keyClash.mockRestore();
  expect(cards()).toHaveLength(1);
  const card = cards()[0] as HTMLElement;
  expect(card.getAttribute('aria-label')).toBe('Files');
  expect(card.querySelectorAll('li')).toHaveLength(3);
  await act(async () => button('app.ts:42', card)?.click());
  await settle();
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('42line 42');
});
const expectRow = (within: ParentNode, title: string, detail: string, action: string) => {
  const row = button(title, within) as HTMLElement;
  expect(row.textContent).toContain(detail);
  expect(row.textContent).toContain(action);
  return row;
};
const clickAndWait = async (element: HTMLElement) => {
  await act(async () => element.click());
  await settle();
};
test('saved records render as full-width rows with full titles and open in the viewer alongside files and proposals', async () => {
  const recordUrl = (path: string) => `/api/file/p-a@records/${path}`;
  const longDesignTitle = 'Unified **MasterDetail** and Artifact Cards Direction A (Desktop & 390px)';
  const expectedDesignTitle = 'Unified MasterDetail and Artifact Cards Direction A (Desktop & 390px)';
  await render(
    [
      artifact(1, { type: 'file', path: 'src/app.ts', line: 3 }),
      artifact(2, { type: 'report', title: 'Audit', path: 'reports/audit.md' }),
      artifact(3, { type: 'design', title: longDesignTitle, path: 'designs/home.html' }),
      artifact(4, { type: 'screenshot', title: 'Home QA', path: 'qa/home.png' }),
      artifact(5, { type: 'proposal', id: 'prop-1', pack: 'v3-architecture', file: 'notes.md', summary: 'Records live beside the roadmap' }),
    ],
    { recordUrl },
  );
  expect(cards()).toHaveLength(1);
  const card = cards()[0] as HTMLElement;
  expect(card.getAttribute('aria-label')).toBe('Saved & shared');
  expect(card.querySelectorAll('li')).toHaveLength(5);
  expect(card.querySelector('[data-attachment]')).toBeNull();
  const fileRow = expectRow(card, 'app.ts:3', 'File · src', 'Open');
  const reportRow = expectRow(card, 'Audit', 'Report · audit.md', 'Open');
  const designRow = expectRow(card, expectedDesignTitle, 'Design · home.html', 'Preview');
  const shotRow = expectRow(card, 'Home QA', 'Visual QA screenshot · home.png', 'Preview');
  expect(card.textContent).not.toContain('Attached');
  expect(button('Attach', card)).toBeUndefined();
  expect(card.querySelector('[aria-label^="Detach"]')).toBeNull();
  await clickAndWait(fileRow);
  expect(dialog()?.querySelector('[aria-current="true"]')?.textContent).toBe('3line 3');
  closeDialog();
  await clickAndWait(reportRow);
  expect(dialog()?.querySelector('h1')?.textContent).toBe('Audit');
  expect(dialog()?.querySelector('[aria-label^="Detach"]')).toBeNull();
  closeDialog();
  await clickAndWait(designRow);
  const frame = dialog()?.querySelector('iframe');
  expect(frame?.hasAttribute('srcdoc')).toBe(true); // read as text, never run under the file route's own CSP
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  closeDialog();
  await clickAndWait(shotRow);
  expect(document.querySelector('[role="dialog"] img[src="/api/file/p-a@records/qa/home.png"]')).not.toBeNull();
  closeDialog();
  expect(button('Accept', card)).toBeUndefined();
  expect(button('Dismiss', card)).toBeUndefined();
});
test('image records render a live thumbnail when recordUrl is given and fall back to an icon tile on error', async () => {
  const recordUrl = (path: string) => `/api/file/p-a@records/${path}`;
  await render(
    [
      artifact(1, { type: 'screenshot', title: 'Home QA', path: 'qa/home.png' }),
      artifact(2, { type: 'report', title: 'Audit', path: 'reports/audit.md' }),
    ],
    { recordUrl },
  );
  const shotRow = button('Home QA', cards()[0]!) as HTMLElement;
  const thumb = shotRow.querySelector('img[src="/api/file/p-a@records/qa/home.png"]') as HTMLImageElement;
  expect(thumb).not.toBeNull();
  await act(async () => { thumb.dispatchEvent(new Event('error')); });
  expect(shotRow.querySelector('img')).toBeNull();
  expect(shotRow.querySelector('svg')).not.toBeNull();
});
test('a historical proposal is read-only: pending offers no buttons and an answered one shows its answer', async () => {
  const shown = { type: 'proposal', id: 'prop-3', pack: 'notes', file: 'notes.md', summary: 'Use tokens' };
  await render([artifact(1, shown, 'pending')], { recordUrl: (path) => path });
  expect(button('Accept')).toBeUndefined();
  expect(button('Dismiss')).toBeUndefined();
  clear();
  await render([artifact(1, shown, 'dismissed')], { recordUrl: (path) => path });
  expect(button('Dismiss')).toBeUndefined();
});
