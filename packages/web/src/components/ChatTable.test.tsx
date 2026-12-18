// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';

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
  show('{}\n```');
  expect(host.querySelector('pre code')?.textContent).toBe('{}');
});

test('closed table sorts numbers both ways and copies escaped CSV in visible order', async ({ onTestFinished }) => {
  const { host, show, cleanup } = draw();
  onTestFinished(cleanup);
  const writeText = vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  show(JSON.stringify({
    title: 'Builds',
    columns: [{ key: 'count', label: 'Count' }, { key: 'state', label: 'State' }],
    rows: [{ count: 10, state: '=1' }, { count: 2, state: { text: 'Ready, "now"', tone: 'good' } }],
  }) + '\n```', true);
  const heading = host.querySelector('th button') as HTMLButtonElement;
  act(() => heading.click());
  const first = host.querySelector('td');
  expect(first?.textContent).toBe('2');
  expect(first?.classList.contains('text-right')).toBe(true);
  expect(first?.closest('.tabular-nums')).toBeTruthy();
  expect(host.querySelector('td .text-success')?.textContent).toBe('Ready, "now"');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Copy CSV"]')?.click());
  expect(writeText).toHaveBeenCalledWith('Count,State\r\n2,"Ready, ""now"""\r\n10,\'=1');
  act(() => heading.click());
  expect(host.querySelector('td')?.textContent).toBe('10');
});
