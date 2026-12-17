// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { AnnotationCard } from './AnnotationCard';
import { parseAnnotation } from './annotation-card-parse';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Shapes written by `webMessage` and `consoleMessage` in engine/src/views/preview-handlers.ts.
const SINGLE = [
  '**Preview annotation** · `/` · `934×693`', '',
  '1. **[Bug]** (`div > main span.caption`) — What does "degraded" mean?', '',
  '**Console errors**', "- `TypeError: Cannot read properties of undefined (reading 'p99')`",
].join('\n');
const MULTI = [
  '**Preview annotation** · `/settings` · `1280×800` · branch `slice/412`', '',
  '1. **[Bug]** (`form button:nth-of-type(2)`) — Save does nothing', 'and the value resets',
  '2. **[Copy]** (`812×44` box) — Call it "Runner type"?', '',
  '**Failed requests**', '- `PUT /api/rpc · 422 · 38 ms`', '',
  "_No screenshot: the page would not load. The callouts above are the owner's own._",
].join('\n');
const CONSOLE = [
  '**Console annotation** · stdout · lines 42–43 · command `npm test` · branch `main` · exit 1', '',
  'Why only the second run?', '', '```', ' ✓ ok', ' ✗ boom', '```',
].join('\n');

test('parses a single pin with its console errors', () => {
  expect(parseAnnotation(SINGLE)).toEqual({
    kind: 'web', route: '/', viewport: '934×693', branch: null, noScreenshot: null, networkErrors: [],
    pins: [{ n: 1, category: 'Bug', selector: 'div > main span.caption', box: null, note: 'What does "degraded" mean?' }],
    consoleErrors: ["TypeError: Cannot read properties of undefined (reading 'p99')"],
  });
});

test('parses several pins, a boxed area, a multi-line note, failed requests and the no-screenshot note', () => {
  expect(parseAnnotation(MULTI)).toMatchObject({
    branch: 'slice/412', networkErrors: ['PUT /api/rpc · 422 · 38 ms'], consoleErrors: [], noScreenshot: 'the page would not load',
    pins: [{ n: 1, note: 'Save does nothing\nand the value resets' }, { n: 2, category: 'Copy', selector: null, box: '812×44' }],
  });
});

test("a selector stops at its own closing backtick, whatever the owner's note quotes", () => {
  expect(parseAnnotation('**Preview annotation** · `/` · `1×1`\n\n1. **[Bug]** (`button.save`) — Expected (`ok`) — got error')).toMatchObject({
    pins: [{ selector: 'button.save', note: 'Expected (`ok`) — got error' }],
  });
});

test('parses a console annotation, with or without a note', () => {
  expect(parseAnnotation(CONSOLE)).toEqual({
    kind: 'console', tag: 'stdout', fromLine: 42, toLine: 43, command: 'npm test', branch: 'main', exit: '1', note: 'Why only the second run?', lines: [' ✓ ok', ' ✗ boom'],
  });
  expect(parseAnnotation('**Console annotation** · stderr · lines 1–1\n\n```\nx\n```')).toMatchObject({ note: '', command: null, exit: null, lines: ['x'] });
});

test('ordinary and malformed messages are not annotations', () => {
  expect(parseAnnotation('Please fix the **Preview annotation** flow')).toBeNull();
  expect(parseAnnotation('**Preview annotation** · `/` · `1×1`\n\nno pins here')).toBeNull();
});

afterEach(() => {
  document.body.innerHTML = '';
});

function show(text: string, screenshot: string | null = null) {
  const annotation = parseAnnotation(text);
  if (annotation === null) throw new Error('not an annotation');
  const onOpen = vi.fn();
  act(() => createRoot(document.body.appendChild(document.createElement('div'))).render(<AnnotationCard annotation={annotation} screenshot={screenshot} fileUrl={(path) => `/api/file/${path}`} onOpenAttachment={onOpen} />));
  return onOpen;
}

test('a web card leads with the owner notes, folds the selectors and errors, and opens its docked screenshot', () => {
  const onOpen = show(SINGLE, 'shots/a.png');
  expect(document.querySelector('[data-slot="card-head"] svg')?.getAttribute('width')).toBe('16');
  expect(document.body.textContent).toContain('What does "degraded" mean?');
  const details = document.querySelector('details') as HTMLDetailsElement;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain('1 selector');
  expect(details.textContent).toContain('div > main span.caption');
  expect(details.textContent).toContain('1 console error');
  act(() => (document.querySelector('button[aria-label^="Open annotated screenshot"]') as HTMLElement).click());
  expect(onOpen).toHaveBeenCalledWith('shots/a.png');
});

test('a web card without a screenshot says why', () => {
  show(MULTI);
  expect(document.querySelector('img')).toBeNull();
  expect(document.body.textContent).toContain('No screenshot: the page would not load');
  const details = document.querySelector('details') as HTMLDetailsElement;
  expect(details.textContent).toContain('#1 form button:nth-of-type(2)\n#2 no selector · 812×44 box');
});

test('a boxed area alone still keeps its target in the technical details', () => {
  show('**Preview annotation** · `/inbox` · `934×693`\n\n1. **[Layout]** (`640×120` box) — Too much space');
  const details = document.querySelector('details') as HTMLDetailsElement;
  expect(details.textContent).toContain('1 boxed area');
  expect(details.textContent).toContain('#1 no selector · 640×120 box');
});

test('a console card numbers the selected lines and names its command', () => {
  show(CONSOLE);
  const log = document.querySelector('pre') as HTMLElement;
  expect(Array.from(log.querySelectorAll('b')).map((line) => line.textContent)).toEqual(['42', '43']);
  expect(document.body.textContent).toContain('exit 1');
  expect(document.body.textContent).toContain('npm test');
  expect(document.querySelector('details')).toBeNull();
});
