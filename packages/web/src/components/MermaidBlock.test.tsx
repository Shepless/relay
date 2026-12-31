// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { ChatMarkdown } from './ChatMarkdown';

/** Stands in for the diagram library: counts how often it is loaded, and fails on a source holding `oops` as a syntax error would. */
const mermaid = vi.hoisted(() => ({
  loads: 0,
  initialize: vi.fn(),
  render: vi.fn((id: string, source: string) =>
    source.includes('oops') ? Promise.reject(new Error('Parse error on line 2')) : Promise.resolve({ svg: `<svg id="${id}"><text>${source.length}</text></svg>` }),
  ),
}));
vi.mock('mermaid', () => { mermaid.loads++; return { default: { initialize: mermaid.initialize, render: mermaid.render } }; });
const DIAGRAM = 'graph TD\n  A --> B';
const fence = (body: string, closed = true) => `Here:\n\n\`\`\`mermaid\n${body}${closed ? '\n```' : ''}`;
function draw() {
  const root = pageRoot();
  const host = document.body;
  const show = async (text: string, streaming = false) => {
    await act(async () => {
      root.render(<ChatMarkdown text={text} streaming={streaming} renderCard={() => null} />);
      await Promise.resolve();
    });
  };
  return { host, show };
}
const button = (host: HTMLElement, name: string) => Array.from(host.querySelectorAll('button')).find((b) => (b.ariaLabel ?? b.textContent.trim()) === name);
afterEach(() => { unmountPages(); document.documentElement.removeAttribute('style'); });
test('mermaid loads only once a diagram fence closes, draws it strictly with Relay tokens, and toggles to code with no Copy', async () => {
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
  act(() => button(host, 'Code')?.click());
  expect(host.querySelector('[aria-label="Diagram"]')).toBeNull();
  expect(host.querySelector('pre code')?.textContent).toBe(DIAGRAM);
  act(() => button(host, 'Diagram')?.click());
  expect(host.querySelector('button[aria-label="Copy code"]')).toBeNull();
});

test.each([
  { name: 'diagram', text: fence(DIAGRAM), trigger: 'Expand', selector: '[aria-label="Expanded diagram"]' },
  { name: 'image', text: '![Plot](/api/uploads/plot.png)', trigger: 'Open Plot', selector: 'img' },
])('expanded $name shares wheel, pinch and drag with header controls and reopens fitted', async ({ text, trigger, selector }) => {
  const { host, show } = draw();
  await show(text);
  const open = () => act(() => button(host, trigger)!.click());
  const content = () => document.querySelector<HTMLElement>(`[role="dialog"] ${selector}`)!;
  const zoom = () => document.querySelector('header [aria-label="Zoom"]')!.textContent;
  const click = (label: string) => act(() => document.querySelector<HTMLButtonElement>(`header button[aria-label="${label}"]`)!.click());
  const pointer = (type: string, pointerId: number, clientX: number, button = 0) => {
    act(() => void content().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, clientX, button, pointerType: 'touch' })));
  };
  const transform = () => content().closest<HTMLElement>('[style*="translate"]')!.style.transform;
  open();
  const fitted = transform();
  act(() => void content().dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100 })));
  expect(zoom()).toBe('112%');
  click('Reset');
  pointer('pointerdown', 1, 0);
  pointer('pointerdown', 2, 20);
  pointer('pointermove', 2, 40);
  expect(zoom()).toBe('200%');
  pointer('pointerup', 2, 40);
  pointer('pointermove', 1, 30);
  expect(transform()).toContain('translate(30px');
  pointer('pointerup', 1, 30);
  pointer('pointerdown', 1, 30, 2);
  pointer('pointermove', 1, 90);
  expect(transform()).toContain('translate(30px');
  click('Reset');
  expect(transform()).toBe(fitted);
  expect(zoom()).toBe('100%');
  click('Zoom in');
  expect(zoom()).toBe('125%');
  pointer('pointerdown', 1, 0);
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  open();
  pointer('pointermove', 1, 50);
  expect(transform()).toBe(fitted);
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
