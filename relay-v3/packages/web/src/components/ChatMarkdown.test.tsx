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

test('GitHub-flavoured Markdown draws as real elements: headings, tables, task and nested lists, dividers, strikethrough, safe links, no raw HTML', () => {
  const { host } = draw(
    [
      '# Title',
      '###### Small',
      '| Slice | State |\n| --- | --- |\n| 06g | built |',
      '- [x] done\n- [ ] next',
      '* [x] loose\n\n* [ ] list',
      '3. outer\n   - inner',
      '---',
      '~~gone~~ and ***both***',
      '[ok](https://example.com) [bad](javascript:alert(1)) <b>raw</b> Array<string>',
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
  expect(host.querySelector('hr')).not.toBeNull();
  expect(host.querySelector('del')?.textContent).toBe('gone');
  expect(host.querySelector('em > strong, strong > em')?.textContent).toBe('both');
  const links = Array.from(host.querySelectorAll('a'));
  expect(links.map((link) => [link.textContent, link.getAttribute('href'), link.target, link.rel])).toEqual([['ok', 'https://example.com', '_blank', 'noopener noreferrer']]);
  expect(host.querySelector('b')).toBeNull();
  expect(host.textContent).toContain('<b>raw</b> Array<string>');
  expect(host.querySelector('pre code')?.textContent).toBe('const a = 1;');
  expect(host.querySelector('button[aria-label="Copy code"]')).not.toBeNull();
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
