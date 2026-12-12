// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { listRecords, OpenedRecord, RECORD_KIND_STYLE, type RecordFile } from './records';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const listing = (entries: readonly object[]) => ({ type: 'application/json', body: JSON.stringify({ entries }) });
const ROUTE: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a@records/reports/': listing([{ name: 'old.md', isDir: false, mtimeMs: 1000 }, { name: 'drafts', isDir: true, mtimeMs: 9000 }, { name: 'new.md', isDir: false, mtimeMs: 3000 }]),
  '/api/file/p-a@records/qa/': listing([{ name: 'a b.png', isDir: false, mtimeMs: 3000 }]),
  '/api/file/p-a@uploads/': listing([{ name: 'shot.png', isDir: false, mtimeMs: 4000 }, { name: 'shot.png.relay-media', isDir: false, mtimeMs: 4000 }]),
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

test('listRecords merges the folders newest first (by path between equals), skips directories and reads a missing folder as empty', async () => {
  const records = await listRecords('p-a');
  expect(records.map(({ path, kind, url }) => [path, kind, url])).toEqual([
    ['uploads/shot.png', 'upload', '/api/file/p-a@uploads/shot.png'],
    ['qa/a b.png', 'screenshot', '/api/file/p-a@records/qa/a%20b.png'],
    ['reports/new.md', 'report', '/api/file/p-a@records/reports/new.md'],
    ['reports/old.md', 'report', '/api/file/p-a@records/reports/old.md'],
  ]);
  expect(Object.keys(RECORD_KIND_STYLE)).toEqual(['report', 'design', 'screenshot', 'doc', 'upload']);
});

test('listRecords fails, naming the folder, when a listing is refused', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, status: 500 })));
  await expect(listRecords('p-a')).rejects.toThrow('The docs could not be listed (500).');
});

function renderOpened(record: RecordFile) {
  const onClose = vi.fn();
  const onFail = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<OpenedRecord record={record} onClose={onClose} onFail={onFail} />));
  return { onClose, onFail };
}

test('OpenedRecord shows a record in the viewer once its type is read, and reports a failed read then closes', async () => {
  renderOpened({ path: 'reports/new.md', url: '/api/file/p-a@records/reports/new.md', kind: 'report', mtimeMs: 3000 });
  await settle();
  await settle();
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('Findings');

  const failing = renderOpened({ path: 'reports/gone.md', url: '/api/file/p-a@records/reports/gone.md', kind: 'report', mtimeMs: 1 });
  await settle();
  expect(failing.onFail).toHaveBeenCalledWith(expect.stringContaining('reports/gone.md'));
  expect(failing.onClose).toHaveBeenCalled();
});
