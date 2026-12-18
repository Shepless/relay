// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { SourceDiffSheet } from './SourceDiffSheet';
import type { DiffLineData } from './diff-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(unmountPages);

test('removing comment delimiters leaves added and unchanged code highlighted as live code', async () => {
  const lines: DiffLineData[] = [
    { kind: 'del', text: '/*', oldLine: 1, newLine: null },
    { kind: 'add', text: 'const x = 1', oldLine: null, newLine: 1 },
    { kind: 'context', text: 'const y = 2', oldLine: 2, newLine: 2 },
    { kind: 'del', text: '*/', oldLine: 3, newLine: null },
  ];
  const loadFullFile = async (path: string) => ({
    path, status: 'modified' as const, oldPath: null, binary: false, truncated: false,
    truncatedReason: null, additions: 1, deletions: 2, slices: [],
    hunks: [{ header: '@@', oldStart: 1, newStart: 1, oldLines: 3, newLines: 2, lines }],
  });
  await act(async () => {
    renderOnWire(<SourceDiffSheet projectId={null} path="a.ts" loadFullFile={loadFullFile} onClose={() => undefined} />);
  });
  await act(async () => {
    const { highlightDiff } = await import('./highlight');
    await highlightDiff('a.ts', lines);
  });
  const [open, added, retained, close] = Array.from(document.querySelectorAll('code'),
    row => row.querySelector<HTMLElement>('span[style]')?.style.color);
  expect(open).toBeTruthy();
  expect(close).toBe(open);
  expect(added).toBeTruthy();
  expect(retained).toBe(added);
  expect(retained).not.toBe(open);
});

test('retry keeps the responsive drawer open and explains single-file limits', async () => {
  let failed = false;
  const loadFullFile = async (path: string) => {
    if (!failed) {
      failed = true;
      throw new Error('offline');
    }
    return { path, status: 'added' as const, oldPath: null, binary: false, truncated: true,
      truncatedReason: 'file_too_large' as const, additions: 0, deletions: 0, hunks: [], slices: [] };
  };
  await act(async () => {
    renderOnWire(<SourceDiffSheet projectId={null} path="huge" loadFullFile={loadFullFile} onClose={() => undefined} />);
  });
  const sheet = document.querySelector('[role="dialog"]')!;
  expect(sheet.className).toContain('max-md:w-full');
  expect(sheet.className).toContain('md:w-[50vw] md:min-w-[520px] md:max-w-[960px]');
  await act(async () => sheet.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(sheet.textContent).toContain('too large');
});

test.each([0, 1])('source header and gutter with %i additions', async additions => {
  const line = { kind: 'context' as const, text: 'const x = 42', oldLine: 79, newLine: 79 };
  const loadFullFile = async (path: string) => ({
    path, status: 'modified' as const, oldPath: null, binary: false, truncated: false,
    truncatedReason: null, additions, deletions: 0, slices: [],
    hunks: [{ header: '@@', oldStart: 79, newStart: 79, oldLines: 1, newLines: 1, lines: [line] }],
  });
  await act(async () => {
    renderOnWire(<SourceDiffSheet projectId={null} path="src/a.ts" loadFullFile={loadFullFile} onClose={() => undefined} />);
  });
  const sheet = document.querySelector('[role="dialog"]')!;
  expect(sheet.querySelector('[data-slot="sheet-title"] svg')?.textContent).toBe('TS');
  expect(sheet.textContent?.includes('@@')).toBe(Boolean(additions));
  expect(sheet.textContent?.includes('−0')).toBe(Boolean(additions));
  const region = sheet.querySelector('section[aria-label="src/a.ts"]')!;
  expect(region.querySelector('button[aria-expanded]')).toBeNull();
  const code = region.querySelector('code')!;
  expect(code.parentElement?.textContent?.match(/79/g)).toHaveLength(additions ? 2 : 1);
  expect(code.textContent?.trim()).toBe(line.text);
  await act(async () => {
    const { highlight } = await import('./highlight');
    await highlight('a.ts', [line.text]);
  });
  expect(code.querySelectorAll('span[style]').length).toBeGreaterThan(1);
  expect(code.textContent?.trim()).toBe(line.text);
});
