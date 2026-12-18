// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';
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
