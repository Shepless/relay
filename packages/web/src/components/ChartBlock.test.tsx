// @vitest-environment jsdom
import { parseChartSpec } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { Chart, ChartBlock } from './ChartBlock';
const x = ['Mon', 'Tue', 'Wed'];
const one = [{ name: 'Merged', values: [3, 5, 2] }];
const two = [...one, { name: 'Failed', values: [1, 0, 4] }];
const spec = (type: string, series: unknown = one, extra: object = {}) => JSON.stringify({ type, title: 'Slices', x, series, ...extra });
function draw(text: string) {
  const root = pageRoot();
  const host = document.body.lastElementChild as HTMLElement;
  act(() => root.render(<ChartBlock text={text} />));
  return host;
}
const all = (host: ParentNode, selector: string) => Array.from(host.querySelectorAll(selector));
const fire = (node: Element | null | undefined, type: string, init: MouseEventInit = {}) => act(() => void node?.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init })));
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
test('Chart reports the activated item by click and by Enter or Space after arrowing to it, and is inert without onSelect', () => {
  const parsed = parseChartSpec(spec('bar', two));
  if (!parsed.ok) throw new Error(parsed.reason);
  const onSelect = vi.fn();
  const root = pageRoot();
  const host = document.body.lastElementChild as HTMLElement;
  act(() => root.render(<Chart spec={parsed.spec} height={180} onSelect={onSelect} />));
  fire(host.querySelector('[data-hit="2"]'), 'click');
  expect(onSelect).toHaveBeenLastCalledWith(2);
  const svg = host.querySelector('svg[role="img"]');
  const key = (name: string) => act(() => void svg?.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
  key('Enter'); // nothing is active yet
  expect(onSelect).toHaveBeenCalledTimes(1);
  key('ArrowRight'); // activates item 0
  key('ArrowRight');
  key('Enter');
  expect(onSelect).toHaveBeenLastCalledWith(1);
  key(' ');
  expect(onSelect).toHaveBeenCalledTimes(3);
  const plain = draw(spec('bar'));
  fire(plain.querySelector('[data-hit="1"]'), 'click');
  expect(onSelect).toHaveBeenCalledTimes(3);
});
test('heatmap has one tab stop that follows arrow navigation without wrapping at edges', () => {
  const host = draw(spec('heatmap', two));
  const cells = host.querySelectorAll<HTMLElement>('tbody td');
  const stops = () => all(host, 'tbody td[tabindex="0"]');
  const press = (key: string) => act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
  expect(stops()).toEqual([cells[0]]);
  act(() => cells[0]?.focus());
  press('ArrowRight');
  press('ArrowDown');
  expect(document.activeElement).toBe(cells[4]);
  expect(stops()).toEqual([cells[4]]);
  expect(host.querySelector('[role="tooltip"]')?.textContent).toBe('Failed · Tue: 0');
  press('ArrowLeft');
  press('ArrowLeft');
  expect(document.activeElement).toBe(cells[3]);
  press('ArrowUp');
  expect(document.activeElement).toBe(cells[0]);
  expect(stops()).toEqual([cells[0]]);
});

test('expanded chart zooms with wheel, pinch and header controls and reopens fitted', () => {
  const host = draw(spec('bar'));
  const expand = () => fire(all(host, 'button').find(b => b.textContent.trim() === 'Expand'), 'click');
  const zoom = () => document.querySelector('[role="dialog"] header [aria-label="Zoom"]')!.textContent;
  expand();
  const svg = document.querySelector('[role="dialog"] svg[role="img"]')!;
  const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 });
  act(() => void svg.dispatchEvent(wheel));
  expect(wheel.defaultPrevented).toBe(true);
  expect(zoom()).toBe('112%');
  fire(document.querySelector('header [aria-label="Reset"]'), 'click');
  expect(zoom()).toBe('100%');
  const touch = (type: string, pointerId: number, clientX: number) =>
    act(() => void svg.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch', pointerId, clientX })));
  touch('pointerdown', 1, 10);
  touch('pointerdown', 2, 30);
  touch('pointermove', 2, 50);
  expect(zoom()).toBe('200%');
  fire(document.querySelector('header [aria-label="Zoom out"]'), 'click');
  expect(zoom()).toBe('160%');
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expand();
  expect(zoom()).toBe('100%');
});

test('expanded table leaves wheel scrolling alone', () => {
  const host = draw(spec('bar'));
  for (const label of ['Table', 'Expand']) fire(all(host, 'button').find(b => b.textContent.trim() === label), 'click');
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[aria-label="Zoom"]')).toBeNull();
  const table = dialog.querySelector('table')!;
  // Observe the viewer before the document scroll lock handles the event.
  let consumed: boolean | undefined;
  dialog.addEventListener('wheel', event => { consumed = event.defaultPrevented; }, { once: true });
  const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
  act(() => void table.dispatchEvent(wheel));
  expect(consumed).toBe(false);
});
