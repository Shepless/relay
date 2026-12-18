// @vitest-environment jsdom
import { parseChartSpec } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { Chart, ChartBlock } from './ChartBlock';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const x = ['Mon', 'Tue', 'Wed'];
const one = [{ name: 'Merged', values: [3, 5, 2] }];
const two = [...one, { name: 'Failed', values: [1, 0, 4] }];
const spec = (type: string, series: unknown = one, extra: object = {}) => JSON.stringify({ type, title: 'Slices', x, series, ...extra });
function draw(text: string) {
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<ChartBlock text={text} />));
  return host;
}
const all = (host: ParentNode, selector: string) => Array.from(host.querySelectorAll(selector));
const fire = (node: Element | null | undefined, type: string, init: MouseEventInit = {}) => act(() => void node?.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init })));
afterEach(() => { document.body.innerHTML = ''; vi.unstubAllGlobals(); });
test('Chart reports the activated item by click and by Enter or Space after arrowing to it, and is inert without onSelect', () => {
  const parsed = parseChartSpec(spec('bar', two));
  if (!parsed.ok) throw new Error(parsed.reason);
  const onSelect = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<Chart spec={parsed.spec} height={180} onSelect={onSelect} />));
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
