// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { InlineHtmlPreview } from './InlineHtmlPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = '<h1>Hello</h1>';
/** A self-contained interactive page: a CDN library and an inline script, which only `allow-scripts` lets run. */
const APP =
  '<script src="https://cdn.jsdelivr.net/npm/canvas-confetti@1"></script><button id="b">0</button><script>b.onclick = () => (b.textContent = String(+b.textContent + 1));</script>';
// jsdom gives `import.meta.url` an http scheme, so the stylesheet is found by directory.
const css = readFileSync(join(import.meta.dirname, '../styles/tokens.css'), 'utf8');

const mount = (): Root => createRoot(document.body.appendChild(document.createElement('div')));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
/** The one element `selector` finds inside the open modal. */
function inModal(selector: string): HTMLElement {
  const found = dialog()?.querySelector<HTMLElement>(selector);
  if (found == null) throw new Error(`the modal has no ${selector}`);
  return found;
}
const click = (element: Element | null | undefined) => act(() => (element as HTMLElement).click());
const inDialog = (text: string) =>
  Array.from(dialog()?.querySelectorAll('button') ?? []).find((each) => each.textContent?.trim().includes(text));

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('style');
});

test('slide-overs and the modal share one motion timing: 200 ms open, 150 ms close, none under reduced motion', () => {
  expect(css).toMatch(/--overlay-open:\s*200ms/);
  expect(css).toMatch(/--overlay-close:\s*150ms/);
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  expect(reduced).toMatch(/^@media[^{]*\{\s*:root\s*\{\s*--overlay-open:\s*0ms;\s*--overlay-close:\s*0ms;/);
  expect(css).toMatch(/@utility overlay-motion\s*\{\s*--tw-ease:\s*linear;/);

  const root = mount();
  act(() =>
    root.render(
      <Sheet open>
        <SheetContent aria-describedby={undefined}>
          <SheetTitle>Panel</SheetTitle>
        </SheetContent>
      </Sheet>,
    ),
  );
  const sheet = [document.querySelector('[data-slot="sheet-overlay"]'), document.querySelector('[data-slot="sheet-content"]')];
  expect(sheet[0]?.classList).toContain('motion-fade');
  expect(sheet[1]?.classList).toContain('motion-sheet');
  for (const part of sheet) expect(part?.className).not.toMatch(/duration-|ease-in-out|animate-/);
  act(() => root.render(<InlineHtmlPreview html={PAGE} />));
  click(document.querySelector('button[aria-label="Expand"]'));
  for (const slot of ['modal', 'modal-overlay']) expect(document.querySelector(`[data-slot="${slot}"]`)?.classList).toContain('motion-fade');
  act(() => root.unmount());
});

test('an interactive page runs as written in Relay theme tokens, scripts allowed but never same-origin, inline and in the full-screen modal', () => {
  const tokens = document.documentElement.style;
  tokens.setProperty('--foreground', '#fafafa');
  tokens.setProperty('--card', '#262626');
  for (let at = 1; at <= 8; at++) tokens.setProperty(`--series-${at}`, `#00000${at}`);
  const root = mount();
  act(() => root.render(<InlineHtmlPreview html={APP} />));
  click(document.querySelector('button[aria-label="Expand"]'));
  const frames = Array.from(document.querySelectorAll('iframe'));
  expect(frames.map((frame) => frame.getAttribute('sandbox'))).toEqual(['allow-scripts', 'allow-scripts']);
  for (const frame of frames) {
    const page = frame.getAttribute('srcdoc') ?? '';
    const style = /^<html data-tint="original" data-theme="original"><style data-relay-theme>(.*?)<\/style>/.exec(page)?.[1] ?? '';
    expect(page.slice(page.indexOf('</style>') + 8)).toBe(APP); // the page itself, untouched, after the theme
    expect(style).toMatch(/^:root\[data-tint\]\{color-scheme:dark;/); // outranks a page's bare `:root` fallbacks
    expect(style).toContain('--foreground:#fafafa;--card:#262626;');
    expect(style).toContain('--series-1:#000001;--series-2:#000002;--series-3:#000003;--series-4:#000004;--series-5:#000005;--series-6:#000006;--series-7:#000007;--series-8:#000008;');
    expect(style).toContain('background:var(--background);color:var(--foreground)');
  }
  act(() => root.unmount());

  // A page with a head gets the theme just before its close, so the page's own styles stay in charge; a doctype stays first,
  // and the page's root carries the tint in place of its own.
  const headed = '<!DOCTYPE html><html lang="en" data-theme="light"><head><title>t</title></head><body>x</body></html>';
  const bare = '<!doctype html><p>x</p>';
  const again = mount();
  act(() => again.render(<><InlineHtmlPreview html={headed} /><InlineHtmlPreview html={bare} /></>));
  const [first, second] = Array.from(document.querySelectorAll('iframe'), (frame) => frame.getAttribute('srcdoc') ?? '');
  expect(first).toMatch(/^<!DOCTYPE html><html data-tint="original" data-theme="original" lang="en"><head><title>t<\/title><style data-relay-theme>.*<\/style><\/head><body>x<\/body><\/html>$/);
  expect(second).toMatch(/^<!doctype html><html data-tint="original" data-theme="original"><style data-relay-theme>.*<\/style><p>x<\/p>$/);
  act(() => again.unmount());
});

test('Expand opens a full-viewport modal with its own Preview/Code and Desktop/Mobile toggles, closed by Esc or Close', () => {
  const root = mount();
  act(() => root.render(<InlineHtmlPreview html={PAGE} />));
  click(document.querySelector('button[aria-label="Expand"]'));
  expect(dialog()?.className).toMatch(/\bfixed\b.*\binset-0\b/);
  expect(inModal('h2').textContent).toBe('Preview');
  const frame = inModal('iframe');
  expect(frame.getAttribute('srcdoc')).toMatch(new RegExp(`</style>${PAGE}$`));
  expect(frame.parentElement?.className).toContain('flex-1');

  expect(inModal('header').contains(inDialog('Mobile') ?? null)).toBe(true); // one header: title, toggles, Close
  click(inDialog('Mobile'));
  expect(inModal('iframe').className).toContain('w-[390px]');
  expect(document.querySelector('iframe')?.className).not.toContain('w-[390px]'); // the card keeps its own width
  click(inDialog('Code'));
  expect(dialog()?.querySelector('iframe')).toBeNull();
  expect(inModal('pre code').textContent).toBe(PAGE);

  act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(dialog()).toBeNull();
  click(document.querySelector('button[aria-label="Expand"]'));
  expect(inModal('iframe')).toBeTruthy(); // each Expand opens on the preview
  click(inDialog('Close'));
  expect(dialog()).toBeNull();
  act(() => root.unmount());
});
