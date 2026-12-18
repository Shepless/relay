// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';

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

afterEach(() => {
  document.body.innerHTML = '';
  parsed.length = 0;
  rawParsed.length = 0;
});

test('GitHub-flavoured Markdown draws as real elements: headings, tables, task and nested lists, code in a list item, footnotes, escapes, dividers, strikethrough, safe links', () => {
  const { host } = draw(
    [
      '# Title',
      '###### Small',
      '| Slice | State |\n| --- | --- |\n| 06g | built |',
      '- [x] done\n- [ ] next',
      '* [x] loose\n\n* [ ] list',
      '3. outer\n   - inner',
      '- step\n\n  ```sh\n  npm ci\n  ```',
      'Noted[^1] and \\*not em\\*\n\n[^1]: The note.',
      '---',
      '~~gone~~ and ***both***',
      '[ok](https://example.com) [bad](javascript:alert(1))',
      '```ts\nconst a = 1;\n```',
    ].join('\n\n'),
  );

  expect(host.querySelector('h1')?.textContent).toBe('Title');
  expect(host.querySelector('h6')?.textContent).toBe('Small');
  expect(host.querySelector('.overflow-x-auto > table td')?.textContent).toBe('06g');
  const boxes = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([[true, true], [false, true], [true, true], [false, true]]);
  const taskLists = Array.from(host.querySelectorAll('ul')).filter((list) => list.querySelector('input'));
  expect(taskLists.map((list) => list.classList.contains('list-none'))).toEqual([true, true]);
  expect(host.querySelector('ol')?.getAttribute('start')).toBe('3');
  expect(host.querySelector('ol > li > ul > li')?.textContent).toBe('inner');
  expect(host.querySelector('li pre code')?.textContent).toBe('npm ci'); // a fence inside a list item is a CodeBlock
  expect(host.querySelector('li button[aria-label="Copy code"]')).not.toBeNull();
  expect(host.querySelector('sup')?.textContent).toBe('1');
  expect(host.querySelector('section.footnotes li')?.textContent).toContain('The note.');
  expect(host.textContent).toContain('*not em*');
  expect(host.querySelector('hr')).not.toBeNull();
  expect(host.querySelector('del')?.textContent).toBe('gone');
  expect(host.querySelector('em > strong, strong > em')?.textContent).toBe('both');
  const links = Array.from(host.querySelectorAll('a'));
  expect(links.map((link) => [link.textContent, link.getAttribute('href'), link.target, link.rel])).toEqual([['ok', 'https://example.com', '_blank', 'noopener noreferrer']]);
  expect(Array.from(host.querySelectorAll('pre code')).map((code) => code.textContent)).toEqual(['npm ci', 'const a = 1;']);
});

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
  expect(host.querySelector('kbd')?.className).toContain('border-b-2');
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
  expect(inline[0]?.className).toContain('max-h-80');
  const remote = host.querySelector('a');
  expect([remote?.textContent, remote?.getAttribute('href'), remote?.target]).toEqual(['Remote shot', 'https://cdn.example/shot.png', '_blank']);
  expect(host.textContent).toContain('See Remote shot here.'); // no stray `!`
  expect(host.textContent).toContain('Empty'); // an empty or hash-only source is only its alt text

  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open Chart"]')?.click());
  const modal = document.querySelector('[data-slot="modal"]');
  expect(modal?.querySelector('h2')?.textContent).toBe('Chart');
  expect(modal?.querySelector('img')?.getAttribute('src')).toBe('/api/uploads/chart.png');
});

test('a blockquote is a framed prose box whose Copy button copies the quote without its markers', async () => {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const { host } = draw('Before\n\n> First line\n> **second** line');

  const quote = host.querySelector('blockquote');
  expect(quote?.textContent).toContain('second line');
  expect(quote?.className).not.toContain('font-mono');
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Copy quote"]')?.click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith('First line\n**second** line');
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
  const toggle = host.querySelector<HTMLButtonElement>('header button');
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

/** Streams the reply's last 1 KB onto its first 9 KB, 40 characters a frame: each frame's time, and what it parsed. */
function streamTail(reply: string) {
  const head = reply.slice(0, 9_000);
  const drawn = draw(head, true);
  const frames: { readonly ms: number; readonly text: string; readonly parsed: readonly string[] }[] = [];
  for (let end = head.length + 40; end <= reply.length; end += 40) {
    parsed.length = 0;
    const started = process.threadCpuUsage();
    drawn.show(reply.slice(0, end));
    const { user, system } = process.threadCpuUsage(started);
    frames.push({ ms: (user + system) / 1000, text: reply.slice(0, end), parsed: [...parsed] });
  }
  drawn.show(reply);
  return { host: drawn.host, frames };
}

test('a 10 KB reply with no raw HTML streams in under 5 ms a frame: only its trailing paragraph re-parses, never through rehype-raw', () => {
  const reply = tenKilobyteReply();
  // each frame timed by the CPU this test's own thread spent on it (never the time the full suite's other files, or this
  // process's GC and compiler threads, kept it waiting), as its fastest of eight streams: the first warms the parser, and
  // a pause lands in one stream, not all. A warm frame costs about 1.5 ms; re-parsing the whole reply costs tens.
  const runs = Array.from({ length: 8 }, () => streamTail(reply));
  const fastest = runs[0]!.frames.map((_, frame) => Math.min(...runs.map((run) => run.frames[frame]!.ms))).sort((a, b) => a - b);
  expect(fastest[Math.floor(fastest.length / 2)]).toBeLessThan(5);

  for (const frame of runs.at(-1)!.frames) {
    // only the pieces written this frame are parsed, the last being the one still growing; never the 9 KB above them
    expect(frame.text.trimEnd().endsWith(frame.parsed.at(-1) ?? '-')).toBe(true);
    expect(frame.parsed.join('').length).toBeLessThan(500);
  }
  expect(rawParsed).toEqual([]);
  const { host } = runs.at(-1)!;
  expect(host.querySelectorAll('h2')).toHaveLength(reply.match(/^## /gm)?.length ?? 0);
  expect(host.querySelectorAll('table')).toHaveLength(host.querySelectorAll('h2').length);
  expect(host.querySelector('ul > li:nth-child(2)')?.textContent).toContain('still item two'); // a loose list item is never split off
}, 15_000); // eight 10 KB streams take ~4.6 s alone, so the 5 s default trips under a parallel check's CPU load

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
