// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { HtmlFrame, InlineHtmlPreview } from './InlineHtmlPreview';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const PAGE = '<h1>Hello</h1>';
/** A self-contained interactive page: a CDN library and an inline script, which only `allow-scripts` lets run. */
const APP =
  '<script src="https://cdn.jsdelivr.net/npm/canvas-confetti@1"></script><button id="b">0</button><script>b.onclick = () => (b.textContent = String(+b.textContent + 1));</script>';

/** The anchor helper every frame carries, appended after the page; the page tests below look at the page without it. */
const ANCHORS = /<script data-relay-anchors>(.*)<\/script>$/s;
const srcdocOf = (frame: Element | null | undefined) => (frame?.getAttribute('srcdoc') ?? '').replace(ANCHORS, '');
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
afterEach(() => { document.body.innerHTML = ''; document.documentElement.removeAttribute('style'); });
test('an interactive page runs as written in Relay theme tokens, scripts allowed but never same-origin, inline and in the full-screen modal', () => {
  const names = [
    'background', 'card', 'secondary', 'foreground', 'muted-foreground', 'border', 'primary', 'success', 'warning', 'destructive',
    ...Array.from({ length: 8 }, (_, i) => `series-${i + 1}`),
  ];
  names.forEach((name, i) => document.documentElement.style.setProperty(`--${name}`, `rgb(${i} 0 0)`));
  const root = mount();
  act(() => root.render(<InlineHtmlPreview html={APP} />));
  click(document.querySelector('button[aria-label="Expand"]'));
  const frames = Array.from(document.querySelectorAll('iframe'));
  expect(frames.map((frame) => frame.getAttribute('sandbox'))).toEqual(['allow-scripts', 'allow-scripts']);
  for (const frame of frames) {
    const page = srcdocOf(frame);
    const style = /^<html data-tint="original" data-theme="original"><style data-relay-theme>(.*?)<\/style>/.exec(page)?.[1] ?? '';
    expect(page.slice(page.indexOf('</style>') + 8)).toBe(APP); // the page itself, untouched, after the theme
    expect(style).toMatch(/^:root\[data-tint\]\{color-scheme:dark;/); // outranks a page's bare `:root` fallbacks
    names.forEach((name, i) => expect(style).toContain(`--${name}:rgb(${i} 0 0);`));
    expect(style).toContain('background:var(--background);color:var(--foreground)');
  }
  act(() => root.unmount());
  // and the page's root carries the tint in place of its own.
  const headed = ' <!-- <html> -->\n<!DOCTYPE html><!-- page --><html lang="en" data-tint="carbon" data-theme="light"><head><title>t</title></head><body>x</body></html>';
  const bare = '<!doctype html><p>x</p>';
  const again = mount();
  act(() => again.render(<><InlineHtmlPreview html={headed} /><InlineHtmlPreview html={bare} /></>));
  const [first, second] = Array.from(document.querySelectorAll('iframe'), srcdocOf);
  expect(first).toMatch(/^ <!-- <html> -->\n<!DOCTYPE html><!-- page --><html data-tint="original" data-theme="original" lang="en"><head><style data-relay-theme>.*<\/style><title>t<\/title><\/head><body>x<\/body><\/html>$/);
  expect(second).toMatch(/^<!doctype html><html data-tint="original" data-theme="original"><style data-relay-theme>.*<\/style><p>x<\/p>$/);
  act(() => again.unmount());
});
test('the theme lands in the head when opening tags contain quoted greater-than signs', () => {
  const html = `<!doctype html><html data-label='Outer > label'><!-- head follows --><head data-label="A > B"><title>x</title></head></html>`;
  const root = mount();
  act(() => root.render(<InlineHtmlPreview html={html} />));
  const page = new DOMParser().parseFromString(srcdocOf(document.querySelector('iframe')), 'text/html');
  act(() => root.unmount());
  expect(page.documentElement.getAttribute('data-label')).toBe('Outer > label');
  expect(page.head.getAttribute('data-label')).toBe('A > B');
  expect(page.head.firstElementChild?.matches('style[data-relay-theme]')).toBe(true);
});
test('attribute-looking text inside a quoted root value is kept and never mistaken for the tint', () => {
  const title = 'A > data-theme=dark data-tint="x"';
  const render = (html: string) => {
    const root = mount();
    act(() => root.render(<HtmlFrame className="" html={html} device="desktop" title="t" />));
    const page = new DOMParser().parseFromString(srcdocOf(document.querySelector('iframe')), 'text/html');
    act(() => root.unmount());
    return page;
  };
  const themed = render(`<html title='${title}' data-theme=light data-tint=carbon lang="en"><head></head><body>x</body></html>`);
  expect(themed.documentElement.getAttribute('title')).toBe(title);
  expect(themed.documentElement.getAttribute('data-theme')).toBe('original');
  expect(themed.documentElement.getAttribute('lang')).toBe('en');
  expect(themed.head.firstElementChild?.matches('style[data-relay-theme]')).toBe(true);
  // `auto` leaves a standalone document alone: the tint text in its title does not opt it in.
  const standalone = `<html title="${title.replace(/"/g, '&quot;')}"><head></head><body>x</body></html>`;
  expect(render(standalone).querySelector('style[data-relay-theme]')).toBeNull();
});
test('inline fragments receive the theme before scripts containing a quoted HTML document', () => {
  const script = '<script>const page = "<html><body>x</body></html>"</script>';
  const root = mount();
  act(() => root.render(<InlineHtmlPreview html={script} />));
  const page = srcdocOf(document.querySelector('iframe'));
  expect(page).toMatch(/^<html data-tint="original" data-theme="original"><style data-relay-theme>/);
  expect(page.endsWith(`</style>${script}`)).toBe(true);
  act(() => root.unmount());
});
test('Expand opens a full-viewport modal with its own Preview/Code and Desktop/Mobile toggles, closed by Esc or Close', () => {
  const root = mount();
  act(() => root.render(<InlineHtmlPreview html={PAGE} />));
  click(document.querySelector('button[aria-label="Expand"]'));
  expect(inModal('h2').textContent).toBe('Preview');
  const frame = inModal('iframe');
  expect(srcdocOf(frame)).toMatch(new RegExp(`</style>${PAGE}$`));
  expect(inModal('header').contains(inDialog('Mobile') ?? null)).toBe(true); // one header: title, toggles, Close
  click(inDialog('Mobile'));
  expect(inModal('iframe').style.maxWidth).toBe('390px');
  expect(document.querySelector('iframe')?.style.maxWidth).toBe(''); // the card keeps its own width
  click(inDialog('Tablet'));
  expect(inModal('iframe').style.maxWidth).toBe('768px');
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
test('every frame, themed or not, carries an anchor helper that scrolls #id and #name links inside the page and never navigates the frame', () => {
  const root = mount();
  const helperOf = (html: string, theme?: 'none') => {
    act(() => root.render(<HtmlFrame className="" html={html} device="desktop" title="t" {...(theme === undefined ? {} : { theme })} />));
    return ANCHORS.exec(document.querySelector('iframe')?.getAttribute('srcdoc') ?? '')?.[1] ?? '';
  };
  const themed = helperOf(PAGE);
  const unthemed = helperOf('<!DOCTYPE html><html><body>x</body></html>');
  expect(themed).not.toBe('');
  expect(unthemed).toBe(themed);
  act(() => root.unmount());
  const frameDocument = document.implementation.createHTMLDocument('mock-up');
  frameDocument.body.innerHTML = '<a id="l1" href="#plans">Plans</a><a id="l2" href="#">Top</a><a id="l3" href="#legacy">Old</a><a id="l4" href="#gone">Gone</a><a id="l5" href="https://example.com/">Out</a><h2 id="plans">Plans</h2><a name="legacy"></a>';
  const scrollTo = vi.fn();
  new Function('document', 'scrollTo', themed)(frameDocument, scrollTo);
  const scrolled = (id: string) => {
    const target = frameDocument.getElementById(id) ?? frameDocument.getElementsByName(id)[0];
    const scrollIntoView = vi.fn();
    target!.scrollIntoView = scrollIntoView;
    return scrollIntoView;
  };
  const plans = scrolled('plans');
  const legacy = scrolled('legacy');
  const press = (id: string) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    frameDocument.getElementById(id)?.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(press('l1')).toBe(true);
  expect(plans).toHaveBeenCalledTimes(1);
  expect(press('l3')).toBe(true);
  expect(legacy).toHaveBeenCalledTimes(1);
  expect(press('l2')).toBe(true); // `#` goes to the top, never to a blank frame
  expect(scrollTo).toHaveBeenCalledTimes(1);
  expect(press('l4')).toBe(true); // a missing target is a quiet no-op, still not a navigation
  expect(scrollTo).toHaveBeenCalledTimes(1);
  expect(press('l5')).toBe(false); // real links are left alone
});
