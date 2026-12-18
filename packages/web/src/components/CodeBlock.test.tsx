// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { WorkGroup } from './ChatWork';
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

function draw(lang: string, text: string, streaming = false) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = (next: boolean) => act(() => root.render(<CodeBlock lang={lang} text={text} streaming={next} />));
  render(streaming);
  return Object.assign(host, { render });
}

const copyButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]');
const toggle = (host: HTMLElement) => Array.from(host.querySelectorAll('button')).find((each) => /^Show (all|less)/.test(each.textContent));

/** jsdom's own `scrollIntoView` (if any), put back after each test so a mock never leaks into the next. */
const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

afterEach(() => {
  document.body.innerHTML = '';
  if (scrollIntoViewDescriptor === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  else Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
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
    copyButton(host)?.click();
    await Promise.resolve();
  });

  expect(writeText).toHaveBeenCalledWith(`${PATCH}\n`);
  expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe('Copied');
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Copied"]')!.click());
  expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe('Copy failed');
});

test.each([
  ['ts', 'head', 'line 1', 'line 24'],
  ['console', 'tail', 'line 37', 'line 60'],
] as const)('a %s block past 24 lines keeps its %s, toggles from below, copies all, and never folds while streaming', async (lang, keep, first, last) => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  const text = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n');
  const shownLines = (host: HTMLElement) => host.querySelector('pre')?.textContent.replace(/\n$/, '').split('\n') ?? [];

  // Given a block still being written, nothing is hidden and there is no toggle.
  const host = draw(lang, text, true);
  expect(shownLines(host)).toHaveLength(60);
  expect(toggle(host)).toBeUndefined();

  // When it is finished, it folds to 24 lines with a fade at the cut edge and the toggle after the pre.
  host.render(false);
  expect(shownLines(host)).toEqual(Array.from({ length: 24 }, (_, index) => `line ${index + (keep === 'head' ? 1 : 37)}`));
  expect([shownLines(host)[0], shownLines(host).at(-1)]).toEqual([first, last]);
  expect(host.querySelector('[data-fade]')?.getAttribute('data-fade')).toBe(keep === 'head' ? 'bottom' : 'top');
  const button = toggle(host);
  expect(button?.textContent).toBe('Show all 60 lines');
  expect(host.querySelector('pre')?.compareDocumentPosition(button as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

  // Copy takes the whole text while folded.
  await act(async () => {
    copyButton(host)?.click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith(text);

  act(() => toggle(host)?.click());
  expect(shownLines(host)).toHaveLength(60);
  expect(host.querySelector('[data-fade]')).toBeNull();
  expect(scrollIntoView).not.toHaveBeenCalled();
  act(() => toggle(host)?.click());
  expect(shownLines(host)).toHaveLength(24);
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
});

/** Claude's tool output as `claude-agent-acp` stored it (item 44916), escape codes verbatim. */
const CLAUDE_OUTPUT = '\u001b[1;32m✓\u001b[0m contract  \u001b[2m(214 tests)\u001b[0m';

test('an opened tool row shows its command and its real output in theme colours, no escape codes', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const item = { kind: 'tool_call', id: 1, ordinal: 1, turnId: 1, at: 0, streaming: false, callId: 'c1', title: 'npm test', toolKind: 'execute', state: 'completed', output: CLAUDE_OUTPUT } as const;
  act(() => createRoot(host).render(<WorkGroup items={[item]} live loadOutput={() => Promise.reject(new Error('not cut short'))} />));

  act(() => Array.from(host.querySelectorAll('button')).find((each) => each.textContent.includes('npm test'))?.click());

  const pre = host.querySelector('pre');
  expect(host.textContent).toContain('npm test');
  expect(pre?.textContent).toBe('✓ contract  (214 tests)');
  expect(pre?.querySelector('.text-success.font-bold')?.textContent).toBe('✓');
  expect(pre?.textContent).not.toMatch(/\u001b|\[[0-9;]*m/);
});

test('a work group is a borderless inline disclosure with compact 14px icons', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const item = { kind: 'tool_call', id: 1, ordinal: 1, turnId: 1, at: 0, streaming: false, callId: 'c1', title: 'npm test', toolKind: 'execute', state: 'completed', output: '' } as const;
  act(() => createRoot(host).render(<WorkGroup items={[item]} live={false} loadOutput={() => Promise.reject(new Error('not cut short'))} />));

  const trigger = host.querySelector('button[aria-expanded]');
  expect(host.firstElementChild?.className).toBe('caption min-w-0');
  expect(host.querySelector('.border-hairline')).toBeNull();
  expect(Array.from(trigger?.querySelectorAll('svg') ?? []).map((icon) => icon.getAttribute('width'))).toEqual(['14', '14']);
});

test('bare SGR codes colour an ansi fence and are stripped on Copy, while a text fence shows them literally', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const text = '[1;32mok[0m [38;5;208mwarn[0m done';

  const ansi = draw('ansi', text);
  const pre = ansi.querySelector('pre');
  expect(pre?.textContent).toBe('ok warn done');
  expect(pre?.querySelector('.text-success.font-bold')?.textContent).toBe('ok');
  await act(async () => {
    copyButton(ansi)?.click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('ok warn done');

  expect(draw('text', text).querySelector('pre')?.textContent).toBe(text);
  expect(draw('console', text).querySelector('pre')?.textContent).toBe(text);
});
