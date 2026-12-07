// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { CodeBlock } from './CodeBlock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATCH = [
  'diff --git a/src/greet.ts b/src/greet.ts',
  '--- a/src/greet.ts',
  '+++ b/src/greet.ts',
  '@@ -1,3 +1,3 @@ export function greet()',
  ' export function greet() {',
  "-  return 'hello';",
  '+  return "hello, world";',
  ' }',
].join('\n');

function draw(lang: string, text: string) {
  const host = document.body.appendChild(document.createElement('div'));
  act(() => {
    createRoot(host).render(<CodeBlock lang={lang} text={text} />);
  });
  return host;
}

afterEach(() => {
  document.body.innerHTML = '';
});

test.each(['diff', 'patch'])('a %s block draws GitHub-style rows, never syntax tokens, scrolling sideways inside the block', (lang) => {
  const host = draw(lang, PATCH);

  const rows = Array.from(host.querySelectorAll<HTMLElement>('pre code > [data-diff]'), (row) => ({
    kind: row.dataset.diff,
    row: row.className,
    marker: row.querySelector('.select-none')?.className ?? '',
    text: row.textContent,
  }));
  expect(rows.map((row) => row.kind)).toEqual(['context', 'file', 'file', 'hunk', 'context', 'removed', 'added', 'context']);
  const [, oldFile, newFile, hunk, context, removed, added] = rows;
  expect(oldFile).toMatchObject({ row: expect.stringContaining('font-bold'), text: '--- a/src/greet.ts' });
  expect(newFile).toMatchObject({ row: expect.stringContaining('text-muted-foreground'), text: '+++ b/src/greet.ts' });
  expect(hunk).toMatchObject({ row: expect.stringContaining('text-info') });
  expect(context).toMatchObject({ row: expect.not.stringMatching(/bg-|text-/), marker: '' });
  expect(removed).toMatchObject({ row: expect.stringContaining('bg-destructive/10'), marker: expect.stringContaining('text-destructive'), text: "\u2212  return 'hello';" });
  expect(added).toMatchObject({ row: expect.stringContaining('bg-success/10'), marker: expect.stringContaining('text-success'), text: '+  return "hello, world";' });
  // A quoted string or keyword is never tokenised in a diff: no green string on the removed line, no keyword colours.
  expect(host.querySelectorAll('pre .text-warning, pre .text-info:not([data-diff]), pre [data-diff="removed"] .text-success')).toHaveLength(0);
  expect(host.querySelector('pre')?.className).toContain('overflow-x-auto');
  expect(host.querySelector('pre code')?.className).toContain('min-w-full');
});

test('Copy on a diff block copies the raw diff verbatim', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const host = draw('diff', `${PATCH}\n`);

  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')?.click();
    await Promise.resolve();
  });

  expect(writeText).toHaveBeenCalledWith(`${PATCH}\n`);
});
