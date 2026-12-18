// @vitest-environment jsdom
import { parseChartSpec } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { Chart, ChartBlock, ChartPanel } from './ChartBlock';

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
const fills = (host: ParentNode, selector: string) => all(host, selector).map((node) => (node as SVGElement).style.fill);
const fire = (node: Element | null | undefined, type: string, init: MouseEventInit = {}) => act(() => void node?.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init })));
const selectView = (host: ParentNode, label: 'Chart' | 'Table') =>
  fire(all(host, '[role="radio"]').find((radio) => radio.textContent === label), 'click');
const strongLabels = (host: ParentNode) => all(host, 'text').filter((node) => (node as SVGElement).style.fill === 'var(--foreground)');
const legend = (host: ParentNode) => all(host, '[aria-label="Legend"] li').map((item) => item.textContent);

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test('bars are thin, rounded only at their far end, 2 px apart, in series order, with one value label and a legend only for 2+ series', () => {
  const single = draw(spec('bar'));
  expect(fills(single, '[data-mark="bar"]')).toEqual(['var(--series-1)', 'var(--series-1)', 'var(--series-1)']);
  const d = single.querySelector('[data-mark="bar"]')?.getAttribute('d') ?? '';
  const [base] = /V([\d.]+)Z$/.exec(d)?.slice(1) ?? [];
  expect(d).toMatch(new RegExp(`^M[\\d.]+,${base}V`)); // square on the baseline …
  expect(d.match(/Q/g)).toHaveLength(2); // … rounded at the far end
  expect(strongLabels(single).map((node) => node.textContent)).toEqual(['5']); // only the peak is labelled
  expect(legend(single)).toEqual([]);

  const grouped = draw(spec('bar', two));
  expect(fills(grouped, '[data-mark="bar"]')).toEqual([...Array(3).fill('var(--series-1)'), ...Array(3).fill('var(--series-2)')]);
  const startX = (node: Element | undefined) => Number(/^M([\d.]+)/.exec(node?.getAttribute('d') ?? '')?.[1]);
  const bars = all(grouped, '[data-mark="bar"]');
  const width = Number(/H([\d.]+)/.exec(bars[0]?.getAttribute('d') ?? '')?.[1]) + 4 - startX(bars[0]); // H runs to x + size - radius
  expect(startX(bars[3]) - startX(bars[0]) - width).toBeCloseTo(2); // same label, next series: 2 px over
  expect(width).toBeLessThanOrEqual(16);
  expect(strongLabels(grouped)).toEqual([]);
  expect(legend(grouped)).toEqual(['Merged', 'Failed']);
});

test('every chart type draws its own marks', () => {
  const host = (type: string, series: unknown = two) => draw(spec(type, series));
  const hbar = host('hbar', one);
  expect(fills(hbar, '[data-mark="bar"]')).toHaveLength(3);
  expect(strongLabels(hbar).map((node) => node.textContent)).toEqual(['5']);

  const line = host('line');
  expect(all(line, '[data-mark="line"]').map((node) => node.getAttribute('stroke-width'))).toEqual(['2', '2']);
  expect(all(line, 'text').map((node) => node.textContent)).toEqual(expect.arrayContaining(['Merged', 'Failed'])); // direct labels
  expect(legend(line)).toEqual(['Merged', 'Failed']);

  const area = host('area');
  expect(all(area, 'path').filter((node) => (node as SVGElement).style.fillOpacity === '0.15')).toHaveLength(2);

  const stacked = host('stacked-bar');
  const segments = all(stacked, '[data-mark="bar"]');
  expect(segments).toHaveLength(5); // Tue's empty Failed segment is not drawn
  // only each stack's top segment is rounded: Failed on Mon and Wed, Merged on Tue
  expect(segments.filter((node) => node.getAttribute('d')?.includes('Q'))).toHaveLength(3);
  expect(strongLabels(stacked).map((node) => node.textContent)).toEqual(['6']); // the tallest stack only

  const ring = draw(spec('donut', one, { unit: 'slices' }));
  expect(fills(ring, '[data-mark="segment"]')).toEqual(['var(--series-1)', 'var(--series-2)', 'var(--series-3)']);
  expect(legend(ring)).toEqual(x);
  expect(strongLabels(ring).map((node) => node.textContent)).toEqual(['10 slices']);

  const stat = draw(spec('stat', one, { unit: 'slices' }));
  expect(stat.querySelector('[data-mark="stat"]')?.textContent).toBe('Wed2 slices');
  expect(stat.querySelector('[data-mark="stat"] [data-mark="line"]')).not.toBeNull();
});

test('a row-based hbar spec draws as a chart', () => {
  const host = draw(JSON.stringify({ type: 'hbar', title: 'Slices', data: [{ label: 'A', value: 3 }, { label: 'B', value: 5 }] }));
  expect(host.querySelector('svg[role="img"]')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test('a spec that is not one shows the exact reason over its raw JSON', () => {
  for (const text of ['{ "type": "bar"', spec('radar')]) {
    const host = draw(text);
    const reason = parseChartSpec(text);
    expect(reason.ok).toBe(false);
    if (!reason.ok) expect(host.querySelector('[role="alert"]')?.textContent).toBe(reason.reason);
    expect(host.querySelector('pre code')?.textContent).toBe(text);
    expect(host.querySelector('svg[role="img"]')).toBeNull();
  }
});

test('Table shows the same data as an accessible table, and Chart brings the chart back', () => {
  const host = draw(spec('bar', two));
  selectView(host, 'Table');
  expect(host.querySelector('svg[role="img"]')).toBeNull();
  expect(host.querySelector('caption')?.textContent).toBe('Slices');
  expect(all(host, 'thead th[scope="col"]').map((cell) => cell.textContent)).toEqual(['Label', 'Merged', 'Failed']);
  expect(all(host, 'tbody tr').map((row) => all(row, 'th, td').map((cell) => cell.textContent))).toEqual([['Mon', '3', '1'], ['Tue', '5', '0'], ['Wed', '2', '4']]);
  selectView(host, 'Chart');
  expect(host.querySelector('svg[role="img"]')).not.toBeNull();
});

test('hover or tap shows a tooltip per label, with a crosshair on lines; a donut segment shows its share', () => {
  const line = draw(spec('line', two, { unit: 'slices' }));
  fire(line.querySelector('[data-hit="1"]'), 'pointerover');
  expect(line.querySelector('[role="tooltip"]')?.textContent).toBe('TueMerged5 slicesFailed0 slices');
  expect(line.querySelector('[data-mark="crosshair"]')).not.toBeNull();
  fire(line.querySelector('[data-hit="1"]'), 'pointerout', { relatedTarget: document.body }); // the pointer leaves the chart
  expect(line.querySelector('[role="tooltip"], [data-mark="crosshair"]')).toBeNull();

  const bars = draw(spec('bar'));
  fire(bars.querySelector('[data-hit="2"]'), 'pointerdown');
  expect(bars.querySelector('[role="tooltip"]')?.textContent).toBe('WedMerged2');
  expect(bars.querySelector('[data-mark="crosshair"]')).toBeNull();

  const ring = draw(spec('donut'));
  fire(ring.querySelector('[data-mark="segment"]'), 'pointerdown');
  expect(ring.querySelector('[role="tooltip"]')?.textContent).toBe('MonMerged3 · 30%');
});

test('a tap keeps its tooltip after the finger lifts, and tapping it again hides it', () => {
  const host = draw(spec('bar', two));
  const hit = host.querySelector('[data-hit="1"]');
  const touch = (type: string, init: PointerEventInit = {}) => act(() => void hit?.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch', ...init })));
  touch('pointerdown');
  touch('pointerout', { relatedTarget: document.body }); // the finger lifts: touch leaves the chart
  expect(host.querySelector('[role="tooltip"]')?.textContent).toBe('TueMerged5Failed0');
  touch('pointerdown');
  expect(host.querySelector('[role="tooltip"]')).toBeNull();
});

test('a tooltip at the top of the chart opens below its anchor, inside the card', () => {
  const tops = ['hbar', 'bar'].map((type) => {
    const host = draw(spec(type, two));
    fire(host.querySelector(type === 'hbar' ? '[data-hit="0"]' : '[data-hit="1"]'), 'pointerdown'); // the first row; the peak
    return Number.parseFloat((host.querySelector('[role="tooltip"]') as HTMLElement).style.top);
  });
  for (const top of tops) expect(top).toBeGreaterThanOrEqual(12 + 16); // below an anchor no higher than the chart's top
});

test('Expand opens the chart full screen', () => {
  const host = draw(spec('area', two));
  act(() => all(host, 'button').find((button) => button.textContent?.includes('Expand'))?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  const modal = document.querySelector('[data-slot="modal"]');
  expect(modal?.querySelector('h2')?.textContent).toBe('Slices');
  expect(modal?.querySelector('svg[role="img"]')?.getAttribute('height')).toBe('420');
});

test('at 390 px the chart is drawn to the card width, nothing past its edge', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe() {
        this.report([{ contentRect: { width: 390 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      disconnect() {}
    },
  );
  const long = 'Merged slices across every project in this workspace';
  const host = draw(spec('line', [{ name: long, values: [3, 5, 2] }, two[1]]));
  const svg = host.querySelector('svg[role="img"]');
  expect(svg?.getAttribute('viewBox')).toMatch(/^0 0 390 /);
  expect(svg?.getAttribute('width')).toBe('100%');
  for (const node of all(host, 'rect, line')) expect(Number(node.getAttribute('x') ?? node.getAttribute('x2'))).toBeLessThanOrEqual(390);
  for (const rect of all(host, 'rect')) expect(Number(rect.getAttribute('width'))).toBeGreaterThan(40); // the plot keeps its room
  const direct = all(host, 'text').find((node) => node.textContent?.endsWith('…'));
  expect(long.startsWith(direct?.textContent?.slice(0, -1) ?? '-')).toBe(true); // the direct label is cut; the legend names it in full
  expect(legend(host)).toContain(long);

  const crowded = draw(JSON.stringify({ type: 'bar', title: 'Busy', x: Array.from({ length: 16 }, (_, i) => `d${i}`), series: Array.from({ length: 8 }, (_, k) => ({ name: `s${k}`, values: Array(16).fill(k + 1) })) }));
  for (const bar of all(crowded, '[data-mark="bar"]')) expect(bar.getAttribute('d')).not.toMatch(/-/); // no negative bar size
});

test('every colour drawn is a Relay token: no literal hex, rgb or hsl, and only the allowed variables', () => {
  const allowed = new Set(['--card', '--foreground', '--muted-foreground', '--border', ...Array.from({ length: 5 }, (_, i) => `--series-${i + 1}`)]);
  const eight = Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, values: [1, 2, 3] }));
  for (const type of ['bar', 'hbar', 'line', 'area', 'stacked-bar', 'donut', 'stat']) {
    const host = draw(spec(type, eight));
    fire(host.querySelector('[data-hit="0"], [data-mark="segment"]'), 'pointerdown');
    const markup = host.innerHTML;
    expect(markup, type).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    for (const [, name] of markup.matchAll(/var\((--[\w-]+)\)/g)) expect(allowed, `${type} ${name}`).toContain(name);
  }
});

test('Chart reports the activated item by click and by Enter or Space after arrowing to it, and is inert without onSelect', () => {
  const parsed = parseChartSpec(spec('bar', two));
  if (!parsed.ok) throw new Error(parsed.reason);
  const onSelect = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<Chart spec={parsed.spec} height={180} onSelect={onSelect} />));
  expect(host.querySelector('svg[role="img"]')?.getAttribute('height')).toBe('180');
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

test('a ChartPanel is a Panel titled by the chart, with its toolbar above the chart, the same Chart/Table toggle and series in token order', () => {
  const parsed = parseChartSpec(spec('stacked-bar', [...two, { name: 'Held', values: [1, 1, 1] }, { name: 'Retried', values: [0, 1, 0] }, { name: 'Merged late', values: [2, 0, 1] }]));
  if (!parsed.ok) throw new Error(parsed.reason);
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<ChartPanel spec={parsed.spec} toolbar={<p>Pick a measure</p>} />));
  const panel = host.querySelector('section');
  expect(panel?.querySelector(':scope > header')?.textContent).toContain('Slices');
  expect(panel?.querySelector(':scope > div > p')?.textContent).toBe('Pick a measure');
  expect(fills(panel as Element, '[data-mark="bar"]').filter((fill, at, every) => every.indexOf(fill) === at)).toEqual([1, 2, 3, 4, 5].map((n) => `var(--series-${n})`));
  selectView(panel as Element, 'Table');
  expect(panel?.querySelector('caption')?.textContent).toBe('Slices');
});

test('stat items without metadata render as separate cards without an implied trend', () => {
  const items = [{ label: 'A', value: 4 }, { label: 'B', value: 2 }];
  const host = draw(JSON.stringify({ type: 'stat', title: 'Latency', items }));
  expect(all(host, '[data-mark="stat"]').map((card) => card.textContent)).toEqual(['A4', 'B2']);
  expect(host.querySelector('[data-mark="stat"] svg')).toBeNull();
});

test('long stat trends preserve alternating highs and lows in time order within the point budget', () => {
  const values = Array.from({ length: 481 }, (_, i) => i % 2 * 100);
  const host = draw(spec('stat', [{ name: 'Latency', values }], { x: values.map((_, i) => String(i)) }));
  const path = host.querySelector('[data-mark="stat"] [data-mark="line"]')?.getAttribute('d') ?? '';
  const points = path.slice(1).split('L').map((point) => point.split(',').map(Number));
  expect(points.length).toBeLessThanOrEqual(241);
  expect(new Set(points.map(([, y]) => y))).toEqual(new Set([22, 2]));
  const times = points.map(([x]) => x);
  expect(times.every((time, i) => i === 0 || Number(time) > Number(times[i - 1]))).toBe(true);
});

test('stat cards pair each reading with its semantic delta and optional trend', () => {
  const host = draw(spec('stat', one, {
    deltas: ['-58%', '+3%', '0%'], tones: ['good', 'bad', 'neutral'], sparklines: [[3, -1, 2], [], [2, 2]],
  }));
  const cards = all(host, '[data-mark="stat"]');
  expect(cards.map((card) => card.textContent)).toEqual(['Mon3-58%', 'Tue5+3%', 'Wed20%']);
  for (const [i, colour] of ['success', 'destructive', 'muted-foreground'].entries()) {
    expect(cards[i]?.querySelector(`.text-${colour}.tabular-nums`)?.textContent).toBe(['-58%', '+3%', '0%'][i]);
  }
  expect(cards[0]?.querySelector('svg path')?.getAttribute('d')).toMatch(/^M[^L]+L[^L]+L[^L]+$/);
  expect(cards[1]?.querySelector('svg')).toBeNull();
  expect(cards[2]?.querySelector('svg path')?.getAttribute('d')).toMatch(/^M[\d.]+,([\d.]+)L[\d.]+,\1$/);
});

test('heatmap shares stepped shading across rows and identifies hovered and focused cells', () => {
  const host = draw(spec('heatmap', [one[0], { name: 'Delta', values: [-5, 0, 3.1] }], { unit: 'ms' }));
  expect(host.querySelector('.overflow-x-auto table')).toBeTruthy();
  expect(all(host, 'th').map((node) => node.textContent)).toEqual([...x, 'Merged', 'Delta']);
  const cells = all(host, '[data-mark="heatmap"]');
  const colours = cells.map((node) => (node as HTMLElement).style.backgroundColor);
  const steps = all(host, '[aria-label="Legend"] span span').map((node) => (node as HTMLElement).style.backgroundColor);
  expect(steps).toHaveLength(5);
  expect(new Set(steps).size).toBe(5);
  expect(colours).toEqual([steps[3], steps[4], steps[3], steps[0], steps[2], steps[3]]);
  fire(cells[3], 'pointerover');
  expect(host.querySelector('[role="tooltip"]')?.textContent).toBe('Delta · Mon: -5 ms');
  fire(cells[1], 'focusin');
  expect(host.querySelector('[role="tooltip"]')?.textContent).toBe('Merged · Tue: 5 ms');
  fire(cells[1], 'focusout');
  expect(host.querySelector('[role="tooltip"]')).toBeNull();
});

test('heatmap has one tab stop that follows arrow navigation without wrapping at edges', () => {
  const host = draw(spec('heatmap', two));
  const cells = host.querySelectorAll<HTMLElement>('tbody td');
  const stops = () => all(host, 'tbody td[tabindex="0"]');
  const press = (key: string) => act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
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
