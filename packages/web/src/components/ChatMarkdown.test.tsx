// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';
import { renderToStaticMarkup } from 'react-dom/server';
import { CodeBlock } from './CodeBlock';

/** Every prose text handed to the real Markdown renderer, in order: what was redrawn. */
const parsed: string[] = [];
/** Each of those texts that went through the HTML5 parse (`rehype-raw`). */
const rawParsed: string[] = [];
vi.mock('react-markdown', async (load) => {
  const real = await load<typeof import('react-markdown')>();
  const raw = (await import('rehype-raw')).default;
  return {
    ...real,
    default: (props: Parameters<typeof real.default>[0]) => {
      parsed.push(String(props.children));
      if (props.rehypePlugins?.includes(raw) === true) rawParsed.push(String(props.children));
      return real.default(props);
    },
  };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noCard = () => null;
function draw(text: string, streaming = false) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = (next: string, writing = streaming) =>
    act(() => {
      root.render(<ChatMarkdown text={next} streaming={writing} renderCard={noCard} />);
    });
  show(text);
  return { host, show };
}
afterEach(() => { document.body.innerHTML = ''; parsed.length = 0; rawParsed.length = 0; });
test('prose HTML keeps only details, summary, kbd, sub, sup, br and mark; scripts, handlers and other tags are stripped', () => {
  const { host } = draw(
    [
      '<details><summary>More</summary>',
      'Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, H<sub>2</sub>O, x<sup>2</sup>, <mark>this</mark><br>next',
      '</details>',
      '<script>window.ran = true</script><b onclick="window.ran = true">bold</b> <img src="/api/x.png" onerror="window.ran = true" alt="pic"> <iframe src="https://evil.example"></iframe>',
    ].join('\n\n'),
  );
  expect(rawParsed).toHaveLength(1); // `<` present: the whole block is one HTML5 parse, so `<details>` spans its blank lines
  expect(host.querySelector('details summary')?.textContent).toBe('More');
  expect(Array.from(host.querySelectorAll('details kbd')).map((key) => key.textContent)).toEqual(['Ctrl', 'C']);
  for (const tag of ['sub', 'sup', 'mark', 'br']) expect(host.querySelector(`details ${tag}`)).not.toBeNull();
  expect(host.querySelector('script, b, iframe')).toBeNull();
  expect(host.innerHTML).not.toMatch(/onclick|onerror|window\.ran/);
  expect(host.textContent).toContain('bold');
});
test('same-origin images draw inline at a max height and open in the full-screen modal; remote images are plain links', () => {
  const { host } = draw('![Chart](/api/uploads/chart.png)\n\nSee ![Remote shot](https://cdn.example/shot.png) here. ![Empty]() ![Hash](#x)');
  const inline = host.querySelectorAll('img');
  expect(inline).toHaveLength(1);
  expect(inline[0]?.getAttribute('src')).toBe('/api/uploads/chart.png');
  const remote = host.querySelector('a');
  expect([remote?.textContent, remote?.getAttribute('href'), remote?.target]).toEqual(['Remote shot', 'https://cdn.example/shot.png', '_blank']);
  expect(host.textContent).toContain('See Remote shot here.'); // no stray `!`
  expect(host.textContent).toContain('Empty'); // an empty or hash-only source is only its alt text
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open Chart"]')?.click());
  const modal = document.querySelector('[data-slot="modal"]');
  expect(modal?.querySelector('h2')?.textContent).toBe('Chart');
  expect(modal?.querySelector('img')?.getAttribute('src')).toBe('/api/uploads/chart.png');
});
test('as a reply streams, only its last block redraws, and its elements are updated in place', () => {
  const head = 'First paragraph.\n\n```ts\nconst a = 1;\n```\n\n';
  const { host, show } = draw(`${head}| A |\n| - |\n| 1 |`);
  const table = host.querySelector('table');
  parsed.length = 0;
  show(`${head}| A |\n| - |\n| 1 |\n| 2 |`);
  expect(parsed).toEqual(['| A |\n| - |\n| 1 |\n| 2 |']);
  expect(host.querySelector('table')).toBe(table);
  expect(host.textContent).toContain('First paragraph.');
});

test.each([
  ['a trailing code fence', (lines: string) => `Intro\n\n\`\`\`ts\n${lines}`],
  ['a trailing tool fence', (lines: string) => `Intro\n\n\`\`\`tool Bash\n${lines}`],
  ['a list item fence', (lines: string) => `- step\n\n  \`\`\`ts\n${lines.replace(/^/gm, '  ')}\n  \`\`\``],
])('%s folds only when streaming ends', (_, reply) => {
  const text = reply(Array.from({ length: 30 }, (_, index) => `row ${index + 1}`).join('\n'));
  const { host, show } = draw(text, true);
  act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')?.click());
  const visibleLines = () => host.querySelector('pre')?.textContent.trimEnd().split('\n');
  expect(visibleLines()).toHaveLength(30);
  show(text, false);
  expect(visibleLines()).toHaveLength(24);
});

test.each([
  ['html', 'Generating preview…', '<p>Hello</p>', 'iframe'],
  ['chart', 'Generating chart…', '{"type":"bar","title":"Merged","x":["Mon"],"series":[{"name":"Merged","values":[3]}]}', 'svg[role="img"][aria-label="Merged"]'],
])('%s waits for closure during streaming and exposes unfinished source on stop', (kind, label, source, selector) => {
  const open = 'Here\n\n```' + kind + '\n' + source;
  const { host, show } = draw(open, true);
  const intro = host.querySelector('p');
  expect(host.querySelector('[role="status"]')?.textContent).toBe(label);
  expect(host.querySelector('pre, ' + selector)).toBeNull();
  show(open + '\n```');
  expect(host.querySelector('p')).toBe(intro);
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.querySelector(selector)).not.toBeNull();
  show(open, false);
  expect(host.querySelector('pre code')?.textContent).toBe(source);
});
test('Code keeps showing the growing source until toggled off', () => {
  const open = '```html\n<p>\n';
  const { host, show } = draw(open, true);
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-pressed]');
  expect(toggle?.textContent).toBe('Code');
  expect(host.textContent).toContain('1 line');
  act(() => toggle?.click());
  show(open + 'Hello');
  expect(host.textContent).toContain('2 lines');
  expect(host.querySelector('pre code')?.textContent).toBe('<p>\nHello');
  act(() => toggle?.click());
  expect(host.querySelector('pre')).toBeNull();
});

/** A 10 KB reply of headings, prose, a loose list and a table per section, with no raw HTML. */
function tenKilobyteReply(): string {
  const section = (n: number) => `## Part ${n}\n\nSome **bold** prose with \`code\` and a [link](https://example.com), ${'word '.repeat(30)}\n\n- one\n- two\n\n  still item two\n\n| A | B |\n| - | - |\n| ${n} | x |\n\n`;
  let reply = '';
  for (let n = 1; reply.length < 10_000; n += 1) reply += section(n);
  return reply;
}

/** Streams the reply's last 1 KB onto its first 9 KB, 40 characters a frame: what each frame parsed. */
function streamTail(reply: string) {
  const head = reply.slice(0, 9_000);
  const drawn = draw(head, true);
  const frames: { readonly text: string; readonly parsed: readonly string[] }[] = [];
  for (let end = head.length + 40; end <= reply.length; end += 40) {
    parsed.length = 0;
    drawn.show(reply.slice(0, end));
    frames.push({ text: reply.slice(0, end), parsed: [...parsed] });
  }
  drawn.show(reply);
  return { host: drawn.host, frames };
}
test('a 10 KB reply with no raw HTML streams by re-parsing only its trailing paragraph, never through rehype-raw', () => {
  const reply = tenKilobyteReply();
  const { host, frames } = streamTail(reply);
  for (const frame of frames) {
    // only the pieces written this frame are parsed, the last being the one still growing; never the 9 KB above them
    expect(frame.text.trimEnd().endsWith(frame.parsed.at(-1) ?? '-')).toBe(true);
    expect(frame.parsed.join('').length).toBeLessThan(500);
  }
  expect(rawParsed).toEqual([]);
  expect(host.querySelectorAll('h2')).toHaveLength(reply.match(/^## /gm)?.length ?? 0);
  expect(host.querySelectorAll('table')).toHaveLength(host.querySelectorAll('h2').length);
  expect(host.querySelector('ul > li:nth-child(2)')?.textContent).toContain('still item two'); // a loose list item is never split off
});
test('prose splits only at blank lines outside fences: a finished paragraph is never parsed again, a fence line with an info string stays code, and inline code never opens a fence', () => {
  const { host, show } = draw('First', true);
  parsed.length = 0;
  show('First\n\nSecond');
  expect(parsed).toEqual(['Second']); // `First` reads the same finished as it did growing
  show('Intro\n\n~~~\n~~~ts\n\ncode\n~~~\n\nAfter');
  expect(host.querySelectorAll('pre')).toHaveLength(1); // `~~~ts` is code, never the fence closing
  expect(host.querySelector('pre')?.textContent).toContain('code');
  show('- item\n\n  ```one``` two\n\nThen');
  parsed.length = 0;
  show('- item\n\n  ```one``` two\n\nThen more');
  expect(parsed).toEqual(['Then more']); // the inline code span left no fence open, so the paragraph after it splits off
});

describe('ChatCompare', () => {
  function draw(source: string, streaming = false) {
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(
      <ChatMarkdown text={'```compare\n' + source} streaming={streaming} renderCard={() => null} />,
    );
    return host;
  }
  test('open comparisons defer rendering and preserve source on abort or invalid closure', () => {
    expect(draw('{', true).querySelector('[role=status]')?.textContent).toContain('Generating comparison');
    expect(draw('{').querySelector('pre code')?.textContent).toBe('{');
    expect(draw('{\n```').querySelector('pre code')?.textContent).toBe('{');
  });
  test('a closed comparison with too many malformed rows falls back to the original code', () => {
    const source = JSON.stringify({ title: 'Plans', columns: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], rows: Array(80_000).fill({}) });
    expect(draw(source + '\n```', true).querySelector('pre code')?.textContent).toBe(source);
  });
});

describe('ChatTable', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  function draw() {
    const host = document.createElement('div');
    const root = createRoot(host);
    const show = (source: string, streaming = false) => act(() => {
      root.render(<ChatMarkdown text={'```table\n' + source} streaming={streaming} renderCard={() => null} />);
    });
    return { host, show, cleanup: () => act(() => root.unmount()) };
  }
  test('an open table shows progress, aborted and invalid tables preserve source', ({ onTestFinished }) => {
    const { host, show, cleanup } = draw();
    onTestFinished(cleanup);
    show('{', true);
    expect(host.querySelector('[role=status]')?.textContent).toContain('Generating table');
    show('{');
    expect(host.querySelector('pre code')?.textContent).toBe('{');
    const oversized = JSON.stringify({ columns: Array(80_000).fill({}), rows: [] });
    show(oversized + '\n```');
    expect(host.querySelector('pre code')?.textContent).toBe(oversized);
  });
  async function copyCsv(host: HTMLElement) {
    const writeText = vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Copy CSV"]')?.click());
      return writeText.mock.calls[0]?.[0];
    } finally { vi.unstubAllGlobals(); }
  }
  test('CSV preserves a final empty row in a single column', async ({ onTestFinished }) => {
    const { host, show, cleanup } = draw();
    onTestFinished(cleanup);
    show(JSON.stringify({ columns: [{ key: 'name', label: 'Name' }], rows: [{ name: 'Ada' }, { name: '' }] }) + '\n```');
    expect(await copyCsv(host)).toBe('Name\r\nAda\r\n""');
  });
  test('closed table sorts numbers both ways and copies escaped CSV in visible order', async ({ onTestFinished }) => {
    const { host, show, cleanup } = draw();
    onTestFinished(cleanup);
    show(JSON.stringify({
      title: 'Builds',
      columns: [{ key: 'count', label: 'Count' }, { key: 'state', label: 'State' }],
      rows: [{ count: 10, state: '=1' }, { count: 2, state: { text: 'Ready, "now"', tone: 'good' } }],
    }) + '\n```', true);
    const heading = host.querySelector('th button') as HTMLButtonElement;
    act(() => heading.click());
    const first = host.querySelector('td');
    expect(first?.textContent).toBe('2');
    expect(await copyCsv(host)).toBe('Count,State\r\n2,"Ready, ""now"""\r\n10,\'=1');
    act(() => heading.click());
    expect(host.querySelector('td')?.textContent).toBe('10');
  });
});

describe('CodeBlock', () => {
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
});
