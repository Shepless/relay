// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OpenedRecord } from './records';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const ROUTE: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a@records/reports/new.md': { type: 'text/markdown; charset=utf-8', body: '# Findings' },
};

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

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

function renderOpened(record: { readonly path: string; readonly url: string }) {
  const onClose = vi.fn();
  const onFail = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<OpenedRecord record={record} onClose={onClose} onFail={onFail} />));
  return { onClose, onFail };
}

test('OpenedRecord shows a record in the viewer once its type is read, and reports a failed read then closes', async () => {
  renderOpened({ path: 'reports/new.md', url: '/api/file/p-a@records/reports/new.md' });
  await settle();
  await settle();
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('Findings');

  const failing = renderOpened({ path: 'reports/gone.md', url: '/api/file/p-a@records/reports/gone.md' });
  await settle();
  expect(failing.onFail).toHaveBeenCalledWith(expect.stringContaining('reports/gone.md'));
  expect(failing.onClose).toHaveBeenCalled();
});
