// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';

/** Every prose text handed to the real Markdown renderer, in order: what was redrawn. */
const parsed: string[] = [];
vi.mock('react-markdown', async (load) => {
  const real = await load<typeof import('react-markdown')>();
  return { ...real, default: (props: Parameters<typeof real.default>[0]) => (parsed.push(String(props.children)), real.default(props)) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noCard = () => null;

function draw(text: string) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = (next: string) =>
    act(() => {
      root.render(<ChatMarkdown text={next} streaming={false} renderCard={noCard} />);
    });
  show(text);
  return { host, show };
}

afterEach(() => {
  document.body.innerHTML = '';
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

test('a closed chart fence draws as a chart; one still streaming stays code', () => {
  const chart = '{"type":"bar","title":"Merged","x":["Mon"],"series":[{"name":"Merged","values":[3]}]}';
  const { host, show } = draw(`Here:\n\n\`\`\`chart\n${chart}`);
  expect(host.querySelector('svg[role="img"]')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe(chart);

  show(`Here:\n\n\`\`\`chart\n${chart}\n\`\`\``);
  expect(host.querySelector('svg[role="img"]')?.getAttribute('aria-label')).toBe('Merged');
});
