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
