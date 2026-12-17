// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { SourceDiffSheet } from './SourceDiffSheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(unmountPages);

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
  expect(sheet.textContent?.includes('−0')).toBe(Boolean(additions));
  const code = sheet.querySelector('code')!;
  expect(code.parentElement?.textContent?.match(/79/g)).toHaveLength(additions ? 2 : 1);
  expect(code.textContent?.trim()).toBe(line.text);
  await act(async () => {
    const { highlight } = await import('./highlight');
    await highlight('a.ts', [line.text]);
  });
  expect(code.querySelectorAll('span[style]').length).toBeGreaterThan(1);
  expect(code.textContent?.trim()).toBe(line.text);
});
