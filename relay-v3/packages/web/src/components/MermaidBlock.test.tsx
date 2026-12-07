// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';

/** Stands in for the diagram library: counts how often it is loaded, and fails on a source holding `oops` as a syntax error would. */
const mermaid = vi.hoisted(() => ({
  loads: 0,
  initialize: vi.fn(),
  render: vi.fn((id: string, source: string) =>
    source.includes('oops') ? Promise.reject(new Error('Parse error on line 2')) : Promise.resolve({ svg: `<svg id="${id}"><text>${source.length}</text></svg>` }),
  ),
}));
vi.mock('mermaid', () => {
  mermaid.loads++;
  return { default: { initialize: mermaid.initialize, render: mermaid.render } };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DIAGRAM = 'graph TD\n  A --> B';
const fence = (body: string, closed = true) => `Here:\n\n\`\`\`mermaid\n${body}${closed ? '\n```' : ''}`;

function draw() {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = async (text: string, streaming = false) => {
    await act(async () => {
      root.render(<ChatMarkdown text={text} streaming={streaming} renderCard={() => null} />);
      await Promise.resolve();
    });
    // Let the lazy import and the render settle.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  return { host, show };
}

const button = (host: HTMLElement, name: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent.trim() === name);

afterEach(() => {
  document.body.innerHTML = '';
});

test('mermaid loads only once a diagram fence closes, draws it strictly with Relay tokens, and toggles to code with Copy of the source', async () => {
  document.documentElement.style.setProperty('--card', '#262626');
  const { host, show } = draw();

  await show('No diagram here.\n\n```ts\nconst a = 1;\n```');
  // An open fence is code, whether the reply is still streaming or stopped short.
  await show(fence('graph TD\n  A -->', false), true);
  await show(fence('graph TD\n  A -->', false), false);
  expect(mermaid.loads).toBe(0);
  expect(host.textContent).not.toContain('Diagram could not be drawn');
  expect(host.querySelector('pre code')?.textContent).toBe('graph TD\n  A -->');

  // Closing the fence draws it at once, though the reply is still streaming and nothing follows the fence.
  await show(fence(DIAGRAM), true);
  expect(mermaid.loads).toBe(1);
  expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', suppressErrorRendering: true, theme: 'base', themeVariables: expect.objectContaining({ primaryColor: '#262626' }) }));
  expect(host.querySelector('[aria-label="Diagram"] svg')).not.toBeNull();

  act(() => button(host, 'Code')?.click());
  expect(host.querySelector('[aria-label="Diagram"]')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe(DIAGRAM);
  act(() => button(host, 'Diagram')?.click());
  expect(host.querySelector('[aria-label="Diagram"] svg')).not.toBeNull();

  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')?.click();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith(DIAGRAM);
});

test('a syntax error falls back to code with a note', async () => {
  const { host, show } = draw();

  await show(fence('graph TD\n  oops'));
  expect(host.querySelector('[aria-label="Diagram"]')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe('graph TD\n  oops');
  expect(host.textContent).toContain('Diagram could not be drawn');
  expect(button(host, 'Diagram')).toBeUndefined();
});
