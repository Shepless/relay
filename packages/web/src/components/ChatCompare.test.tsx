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
  const source = JSON.stringify({
    title: 'Plans',
    columns: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    rows: Array(80_000).fill({}),
  });
  expect(draw(source + '\n```', true).querySelector('pre code')?.textContent).toBe(source);
});

test('closing a streaming scorecard aligns the recommendation and delta with its option', () => {
  const host = draw(JSON.stringify({
    title: 'Performance',
    columns: [{ id: 'a', label: 'Before', badge: 'Baseline' }, { id: 'b', label: 'After', recommended: true }],
    rows: [{ label: 'Latency', values: ['50 ms', { text: '30 ms', tone: 'good', delta: '−20 ms' }] }],
  }) + '\n```', true);
  const table = host.querySelector('table[aria-label="Performance"]');
  if (!table) throw new Error('Missing comparison table');
  expect(table.closest('.overflow-x-auto')).toBeTruthy();
  expect(table.classList.contains('tabular-nums')).toBe(true);
  expect(table.querySelector('th:nth-child(2)')?.textContent).toContain('Baseline');
  expect(table.querySelector('th:last-child')?.textContent).toContain('Recommended');
  expect(table.querySelector('th[scope=row]')?.textContent).toBe('Latency');
  expect(table.querySelector('td')?.textContent).toBe('50 ms');
  expect(table.querySelector('td:last-child')?.classList.contains('bg-primary/5')).toBe(true);
  expect(table.querySelector('td:last-child .text-success')?.textContent).toContain('−20 ms');
});
