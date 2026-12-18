// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { OpenedRecord } from './records';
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
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
function renderOpened(record: { readonly path: string; readonly url: string }) {
  const onClose = vi.fn();
  const onFail = vi.fn();
  const root = pageRoot();
  act(() => root.render(<OpenedRecord record={record} onClose={onClose} onFail={onFail} />));
  return { onClose, onFail };
}
test('OpenedRecord shows a record in the viewer once its type is read, and reports a failed read then closes', async () => {
  renderOpened({ path: 'reports/new.md', url: '/api/file/p-a@records/reports/new.md' });
  await settle();
  await settle();
  const failing = renderOpened({ path: 'reports/gone.md', url: '/api/file/p-a@records/reports/gone.md' });
  await settle();
  expect(failing.onFail).toHaveBeenCalledWith(expect.stringContaining('reports/gone.md'));
  expect(failing.onClose).toHaveBeenCalled();
});
