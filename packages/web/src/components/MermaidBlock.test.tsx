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
  document.documentElement.removeAttribute('style');
});

test('mermaid loads only once a diagram fence closes, draws it strictly with Relay tokens, and toggles to code, and expands full screen with no Copy', async () => {
  const root = document.documentElement.style;
  root.setProperty('--card', '#262626');
  root.setProperty('--background', '#171717');
  root.setProperty('--foreground', '#fafafa');
  root.setProperty('--border', '#404040');
  root.setProperty('--accent', '#333333');
  for (let at = 1; at <= 5; at++) root.setProperty(`--series-${at}`, `#00000${at}`);
  const { host, show } = draw();

  await show('No diagram here.\n\n```ts\nconst a = 1;\n```');
  await show(fence('graph TD\n  A -->', false), true);
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Drawing diagram…');
  expect(host.querySelector('pre')).toBeNull();
  await show(fence('graph TD\n  A -->', false), false);
  expect(mermaid.loads).toBe(0);
  expect(host.textContent).not.toContain('Diagram could not be drawn');
  expect(host.querySelector('pre code')?.textContent).toBe('graph TD\n  A -->');

  // Closing the fence draws it at once, though the reply is still streaming and nothing follows the fence.
  await show(fence(DIAGRAM), true);
  expect(mermaid.loads).toBe(1);
  expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', suppressErrorRendering: true, theme: 'base' }));
  // Charts draw in Relay's surfaces and its categorical series, in order: xychart lines, pie slices and quadrants alike.
  const variables = mermaid.initialize.mock.lastCall?.[0].themeVariables;
  expect(variables).toMatchObject({
    primaryColor: '#262626',
    xyChart: { backgroundColor: '#171717', titleColor: '#fafafa', dataLabelColor: '#fafafa', legendTextColor: '#fafafa', xAxisLineColor: '#404040', yAxisTickColor: '#404040', plotColorPalette: '#000001, #000002, #000003, #000004, #000005' },
    pie1: '#000001',
    pie5: '#000005',
    pieStrokeColor: '#171717',
    pieLegendTextColor: '#fafafa',
    quadrant1Fill: '#262626',
    quadrant4Fill: '#333333',
    quadrantTitleFill: '#fafafa',
    quadrantInternalBorderStrokeFill: '#404040',
  });
  expect(host.querySelector('[aria-label="Diagram"] svg')).not.toBeNull();

  act(() => button(host, 'Code')?.click());
  expect(host.querySelector('[aria-label="Diagram"]')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe(DIAGRAM);
  act(() => button(host, 'Diagram')?.click());
  expect(host.querySelector('[aria-label="Diagram"] svg')).not.toBeNull();

  // There is no Copy on a diagram; Expand opens it full screen, where zoom changes its scale.
  expect(host.querySelector('button[aria-label="Copy code"]')).toBeNull();
  act(() => button(host, 'Expand')?.click());
  const expanded = document.querySelector<HTMLElement>('[role="dialog"] [aria-label="Expanded diagram"]');
  expect(expanded?.querySelector('svg')).not.toBeNull();
  act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Zoom in"]')?.click());
  expect(expanded?.style.transform).toContain('scale(1.25)');

  // A left-button drag pans; a right-button press never starts one.
  const pointer = (type: string, x: number, button = 0) => {
    const surface = document.querySelector('[role="dialog"] [aria-label="Expanded diagram"]')?.parentElement;
    act(() => void surface?.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: x, button })));
  };
  const fitted = /^translate\(0px(, 0px)?\) scale\(1\)$/;
  pointer('pointerdown', 10);
  pointer('pointermove', 40);
  pointer('pointerup', 40);
  expect(expanded?.style.transform).toBe('translate(30px, 30px) scale(1.25)');
  pointer('pointerdown', 40, 2);
  pointer('pointermove', 90);
  expect(expanded?.style.transform).toBe('translate(30px, 30px) scale(1.25)');

  // Reset zoom puts it back to fit; so does closing, whatever was left mid-drag.
  act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Reset zoom"]')?.click());
  expect(expanded?.style.transform).toMatch(fitted);
  act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Zoom in"]')?.click());
  pointer('pointerdown', 0);
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  act(() => button(host, 'Expand')?.click());
  const reopened = document.querySelector<HTMLElement>('[role="dialog"] [aria-label="Expanded diagram"]');
  pointer('pointermove', 50);
  expect(reopened?.style.transform).toMatch(fitted);
});

test('a syntax error falls back to code with a note', async () => {
  const { host, show } = draw();

  await show(fence('graph TD\n  oops'));
  expect(host.querySelector('[aria-label="Diagram"]')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe('graph TD\n  oops');
  expect(host.textContent).toContain('Diagram could not be drawn');
  expect(button(host, 'Diagram')).toBeUndefined();
  expect(button(host, 'Expand')).toBeUndefined();
});
