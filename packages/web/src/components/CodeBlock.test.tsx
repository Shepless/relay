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
test('Copy on a diff block copies the raw diff verbatim', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const host = draw('diff', `${PATCH}\n`);
  await act(async () => { copyButton(host)?.click(); await Promise.resolve(); });
  expect(writeText).toHaveBeenCalledWith(`${PATCH}\n`);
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
  host.render(false);
  expect(shownLines(host)).toEqual(Array.from({ length: 24 }, (_, index) => `line ${index + (keep === 'head' ? 1 : 37)}`));
  expect([shownLines(host)[0], shownLines(host).at(-1)]).toEqual([first, last]);
  const button = toggle(host);
  expect(host.querySelector('pre')?.compareDocumentPosition(button as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  // Copy takes the whole text while folded.
  await act(async () => { copyButton(host)?.click(); await Promise.resolve(); });
  expect(writeText).toHaveBeenCalledWith(text);
  act(() => toggle(host)?.click());
  expect(shownLines(host)).toHaveLength(60);
  expect(scrollIntoView).not.toHaveBeenCalled();
  act(() => toggle(host)?.click());
  expect(shownLines(host)).toHaveLength(24);
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
});
