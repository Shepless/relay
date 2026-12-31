import { parseChartSpec, type ChartSpec } from '@relay-v3/contract';
import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { ExitPresence } from '../ui/presence';
import { BlockFrame } from './CodeBlock';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { SegmentedControl } from './relay/SegmentedControl';
import { useZoomPan, ZoomPanControls, ZoomPanSurface } from './relay/ZoomPanSurface';

/** The chart-only palette is five colours; a sixth series wraps back to the first. */
const SERIES_COUNT = 5;
/** Every colour a chart draws with is a Relay token: series in order, text in text tokens, grid and axes recessive. */
const seriesColour = (index: number) => `var(--series-${(index % SERIES_COUNT) + 1})`;
const TEXT = 'var(--foreground)';
const MUTED = 'var(--muted-foreground)';
const GRID = 'var(--border)';
const FONT = 11;
const GAP = 2;
const RADIUS = 4;
const BAR_MAX = 16;
const AXIS_ROOM = 22;

const NUMBER = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
const format = (value: number, unit: string | undefined) => `${NUMBER.format(value)}${unit === undefined || unit === '' ? '' : ` ${unit}`}`;
const valueAt = (values: readonly number[], index: number) => values[index] ?? 0;
const textWidth = (text: string) => text.length * FONT * 0.6;
/** `text` cut with an ellipsis to fit `room` px. */
const fit = (text: string, room: number, chars = Math.max(1, Math.floor(room / (FONT * 0.6)))) => (text.length <= chars ? text : `${text.slice(0, chars - 1)}…`);
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const peakOf = (values: readonly number[]) => values.reduce((best, value, i) => (value > valueAt(values, best) ? i : best), 0);
const linear = (lo: number, hi: number, from: number, to: number) => (value: number) => from + ((value - lo) / (hi - lo)) * (to - from);

type View = 'chart' | 'table';
const VIEWS = [{ value: 'chart', label: 'Chart' }, { value: 'table', label: 'Table' }] as const;

/**
 * A closed ```` ```chart ```` fence: its JSON spec, read by the contract's `parseChartSpec`, drawn in plain SVG inside the
 * code frame with a Chart/Table toggle and Expand. A spec that is not one shows why, over its raw JSON. Memoised, so a
 * reply streaming below never redraws it.
 */
export const ChartBlock = memo(function ChartBlock({ text }: { readonly text: string }) {
  const result = useMemo(() => parseChartSpec(text), [text]);
  if (result.ok) return <Chart spec={result.spec} />;
  return (
    <BlockFrame title={<span className="font-mono">chart</span>} actions={null}>
      <p role="alert" className="border-b px-3 py-2 text-xs text-warning">{result.reason}</p>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed"><code>{text}</code></pre>
    </BlockFrame>
  );
});

/** What a chart shares wherever it sits: its body in either view, its controls (Chart/Table, Expand) and the expanded modal. */
function useChart(spec: ChartSpec, height: number, onSelect: ((index: number) => void) | undefined) {
  const [view, setView] = useState<View>('chart');
  const [expanded, setExpanded] = useState(false);
  const body = (shown: View, tall: number) => (shown === 'chart' ? <ChartView spec={spec} height={tall} onSelect={onSelect} /> : <ChartTable spec={spec} />);
  const unit = spec.unit !== undefined && spec.unit !== '' && <span className="shrink-0">({spec.unit})</span>;
  const title = <span className="flex min-w-0 items-center gap-1.5 pr-2"><span className="truncate font-medium text-foreground">{spec.title}</span>{unit}</span>;
  const controls = (
    <span className="flex shrink-0 items-center gap-1">
      <SegmentedControl size="sm" aria-label="Chart view" items={VIEWS} value={view} onValueChange={(next) => setView(next === 'table' ? 'table' : 'chart')} />
      <Button variant="ghost" size="sm" onClick={() => setExpanded(true)} className="text-muted-foreground"><Icon name="maximize-2" size={14} /> Expand</Button>
    </span>
  );
  const modal = (
    <ExitPresence value={expanded ? view : null}>
      {(shown) => (
        <ChartModal title={spec.title} view={shown} onOpenChange={setExpanded}>
          {body(shown, 420)}
        </ChartModal>
      )}
    </ExitPresence>
  );
  return { drawn: body(view, height), title, controls, modal };
}

function ChartModal({ title, view, onOpenChange, children }: {
  readonly title: string;
  readonly view: View;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}) {
  const controller = useZoomPan();
  const chart = view === 'chart';
  return (
    <Modal open onOpenChange={onOpenChange} title={title} description="A chart from this chat" actions={chart && <ZoomPanControls controller={controller} />}>
      {chart ? (
        <ZoomPanSurface controller={controller}>
          <div className="min-w-min p-4">{children}</div>
        </ZoomPanSurface>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
      )}
    </Modal>
  );
}

/**
 * A validated spec drawn in the code frame with a Chart/Table toggle and Expand. `onSelect(index)` makes each bar, point or
 * segment activatable: by click or tap, or by Enter or Space on the item the arrow keys have reached.
 */
export function Chart({ spec, height = 240, onSelect }: { readonly spec: ChartSpec; readonly height?: number; readonly onSelect?: (index: number) => void }) {
  const { drawn, title, controls, modal } = useChart(spec, height, onSelect);
  return (
    <BlockFrame title={title} actions={controls} className="bg-card">
      {drawn}
      {modal}
    </BlockFrame>
  );
}

/** The same chart framed with its title, the Chart/Table toggle and Expand in the header, for a page that draws one. `toolbar` is a row above the chart, for a choice of what it draws. */
export function ChartPanel({ spec, height = 240, onSelect, toolbar }: { readonly spec: ChartSpec; readonly height?: number; readonly onSelect?: (index: number) => void; readonly toolbar?: ReactNode }) {
  const { drawn, title, controls, modal } = useChart(spec, height, onSelect);
  return (
    <BlockFrame title={title} actions={controls} className="bg-card">
      {toolbar}
      {drawn}
      {modal}
    </BlockFrame>
  );
}

/** The same data as an accessible table: one row per label, one column per series. */
function ChartTable({ spec }: { readonly spec: ChartSpec }) {
  const cell = 'border-t px-3 py-1.5';
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <caption className="sr-only">{spec.title}</caption>
        <thead className="bg-muted/60">
          <tr><th scope="col" className="px-3 py-1.5 font-medium"><span className="sr-only">Label</span></th>{spec.series.map((series, k) => <th key={k} scope="col" className="px-3 py-1.5 font-medium">{series.name}</th>)}</tr>
        </thead>
        <tbody>
          {spec.x.map((name, i) => (
            <tr key={i}>
              <th scope="row" className={`${cell} font-normal text-muted-foreground`}>{name}</th>
              {spec.series.map((series, k) => <td key={k} className={`${cell} tabular-nums`}>{NUMBER.format(valueAt(series.values, i))}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The width the chart has, kept current as its card resizes (down to 390 px); `fallback` until it is measured. */
function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => (entry?.contentRect.width ?? 0) >= 1 && setWidth(Math.floor(entry?.contentRect.width ?? 0)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

type Point = { readonly x: number; readonly y: number };
/** One drawn chart: its marks, its height, and where the tooltip of each of its `count` hoverable items points. */
type Drawing = { readonly height: number; readonly marks: ReactNode; readonly count: number; readonly anchor: (index: number) => Point };
/** `pick(index)` is the props that make an element choose item `index` on hover or tap. */
type Pick = (index: number) => { readonly onPointerEnter: () => void; readonly onPointerDown: (event: PointerEvent) => void; readonly onClick: () => void };
type Frame = { readonly spec: ChartSpec; readonly width: number; readonly height: number; readonly active: number | null; readonly pick: Pick };

function ChartView({ spec, height, onSelect }: { readonly spec: ChartSpec; readonly height: number; readonly onSelect: ((index: number) => void) | undefined }) {
  const [ref, width] = useWidth(600);
  const [active, setActive] = useState<number | null>(null);
  // A tap keeps its tooltip after the finger lifts (touch fires pointerleave then); tapping the same item again, or away, hides it.
  const pick: Pick = (index) => ({ onPointerEnter: () => setActive(index), onPointerDown: (event) => setActive((at) => (event.pointerType === 'touch' && at === index ? null : index)), onClick: () => onSelect?.(index) });
  if (spec.type === 'heatmap') return <Heatmap spec={spec} />;
  if (spec.type === 'stat') return <StatGrid spec={spec} />;
  const drawing = DRAW[spec.type]({ spec, width, height, active, pick });
  const step = (event: KeyboardEvent) => {
    if (event.key === 'Escape') setActive(null);
    if ((event.key === 'Enter' || event.key === ' ') && active !== null && onSelect !== undefined) {
      event.preventDefault();
      onSelect(active);
    }
    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (delta === 0 || drawing.count === 0) return;
    event.preventDefault();
    setActive((at) => (at === null ? (delta > 0 ? 0 : drawing.count - 1) : (at + delta + drawing.count) % drawing.count));
  };
  return (
    <div ref={ref} className="relative w-full min-w-0 p-3">
      <svg role="img" aria-label={spec.title} tabIndex={drawing.count > 0 ? 0 : -1} width="100%" height={drawing.height} viewBox={`0 0 ${width} ${drawing.height}`}
        className={cn('block max-w-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50', onSelect !== undefined && 'cursor-pointer')} onPointerLeave={(event) => event.pointerType !== 'touch' && setActive(null)} onBlur={() => setActive(null)} onKeyDown={step}>
        {drawing.marks}
      </svg>
      {active !== null && active < drawing.count && <Tooltip spec={spec} index={active} at={drawing.anchor(active)} width={width} height={drawing.height} />}
      <Legend spec={spec} />
    </div>
  );
}

/** What one label holds: every series' value there, or for a donut its segment's value and share. */
function tipRows(spec: ChartSpec, index: number) {
  if (spec.type !== 'donut') return spec.series.map((series, k) => ({ name: series.name, value: format(valueAt(series.values, index), spec.unit), colour: seriesColour(k) }));
  const values = spec.series[0]?.values ?? [];
  const total = sum(values);
  const share = total === 0 ? 0 : Math.round((valueAt(values, index) / total) * 100);
  return [{ name: spec.series[0]?.name ?? '', value: `${format(valueAt(values, index), spec.unit)} · ${share}%`, colour: seriesColour(index) }];
}

/** Item `index`'s tooltip: above its anchor in the chart's lower half, below it in the upper half, inside the card either way. */
function Tooltip({ spec, index, at, width, height }: { readonly spec: ChartSpec; readonly index: number; readonly at: Point; readonly width: number; readonly height: number }) {
  const rows = tipRows(spec, index);
  const tall = 34 + rows.length * 16; // padding, border and the label row, then 16 px per value row
  const left = Math.min(Math.max(at.x, 70), width - 70) + 12; // the chart sits inside 12 px padding
  const top = Math.max(4, Math.min(at.y < height / 2 ? at.y + 20 : at.y + 4 - tall, height + 20 - tall));
  return (
    <div role="tooltip" className="pointer-events-none absolute z-10 -translate-x-1/2 rounded-md border bg-card px-2 py-1.5 text-xs text-foreground shadow-md" style={{ left, top }}>
      <div className="mb-1 font-medium">{spec.x[index]}</div>
      {rows.map((row, k) => <div key={k} className="flex items-center gap-1.5 whitespace-nowrap"><span className="size-2 rounded-sm" style={{ background: row.colour }} /><span className="text-muted-foreground">{row.name}</span><span className="ml-auto pl-2 tabular-nums">{row.value}</span></div>)}
    </div>
  );
}

/** A legend for 2+ series (a donut's is its labels); one series needs none, its title names it. */
function Legend({ spec }: { readonly spec: ChartSpec }) {
  const names = spec.type === 'donut' ? spec.x : spec.series.length < 2 ? [] : spec.series.map((series) => series.name);
  if (names.length === 0) return null;
  return (
    <ul aria-label="Legend" className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
      {names.map((name, index) => <li key={index} className="flex items-center gap-1.5"><span className="size-2 rounded-sm" style={{ background: seriesColour(index) }} />{name}</li>)}
    </ul>
  );
}

/** Ticks at a round step (1, 2 or 5 × 10ⁿ) covering `min`..`max`. */
function niceTicks(min: number, max: number): number[] {
  const hi = max === min ? min + 1 : max;
  const raw = (hi - min) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let at = Math.floor(min / step) * step; at < hi + step - step / 1e6; at += step) ticks.push(Number(at.toPrecision(12)));
  return ticks;
}

/** A bar from `base` to `end` along its value axis, rounded by 4 px at its far end only, so it stands square on the baseline. */
function barPath(cross: number, size: number, base: number, end: number, horizontal: boolean): string {
  const r = Math.min(RADIUS, size / 2, Math.abs(end - base));
  const d = end < base ? 1 : -1;
  if (!horizontal) return `M${cross},${base}V${end + d * r}Q${cross},${end} ${cross + r},${end}H${cross + size - r}Q${cross + size},${end} ${cross + size},${end + d * r}V${base}Z`;
  return `M${base},${cross}H${end + d * r}Q${end},${cross} ${end},${cross + r}V${cross + size - r}Q${end},${cross + size} ${end + d * r},${cross + size}H${base}Z`;
}

type End = { readonly at: number; readonly key: number };
/** Label positions spread at least `gap` apart, in order, within `lo`..`hi` (the stack moves up if it runs past `hi`). */
function spread(ends: readonly End[], gap: number, lo: number, hi: number): End[] {
  const placed = [...ends].sort((a, b) => a.at - b.at).reduce<End[]>((out, end) => [...out, { ...end, at: Math.max(end.at, (out.at(-1)?.at ?? lo - gap) + gap) }], []);
  const over = Math.max(0, (placed.at(-1)?.at ?? hi) - hi);
  return placed.map((end) => ({ ...end, at: end.at - over }));
}

const label = (x: number, y: number, text: string, options: { readonly anchor?: 'start' | 'end'; readonly strong?: boolean } = {}) => <text x={x} y={y} fontSize={FONT} textAnchor={options.anchor ?? 'middle'} dominantBaseline="middle" style={{ fill: options.strong === true ? TEXT : MUTED }}>{text}</text>;
const gridLine = (key: number, x1: number, x2: number, y1: number, y2: number, zero: boolean) => <line key={key} x1={x1} x2={x2} y1={y1} y2={y2} strokeWidth={1} strokeOpacity={zero ? 1 : 0.5} style={{ stroke: GRID }} />;
const hitRect = (pick: Pick, i: number, x: number, y: number, width: number, height: number) => <rect key={`h${i}`} data-hit={i} x={x} y={y} width={width} height={height} style={{ fill: 'transparent' }} {...pick(i)} />;
const dim = (active: number | null, i: number) => (active === null || active === i ? 1 : 0.55);

type Axes = { readonly left: number; readonly right: number; readonly labelRoom: number; readonly top: number; readonly bottom: number; readonly ticks: readonly number[]; readonly y: (value: number) => number; readonly band: number; readonly centre: (index: number) => number };

/** Direct labels for 2–4 series on lines, areas and stacks; 1 series needs none, 5+ only the legend. */
const directLabelled = (spec: ChartSpec) => spec.series.length >= 2 && spec.series.length <= 4 && spec.type !== 'bar';
const totalsOf = (spec: ChartSpec) => spec.x.map((_, i) => sum(spec.series.map((series) => valueAt(series.values, i))));

function axesFor(spec: ChartSpec, width: number, height: number, values: readonly number[]): Axes {
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values));
  const left = 8 + Math.max(...ticks.map((tick) => textWidth(NUMBER.format(tick))));
  // direct labels take at most a quarter of the width; longer names are cut to fit (the legend names them in full)
  const labelRoom = directLabelled(spec) ? Math.min(width * 0.25 - 12, Math.max(...spec.series.map((series) => textWidth(series.name)))) : 0;
  const right = width - (directLabelled(spec) ? 12 + labelRoom : 8);
  const band = Math.max(1, right - left) / spec.x.length;
  const y = linear(ticks[0] ?? 0, ticks.at(-1) ?? 1, height - AXIS_ROOM, 16);
  return { left, right, labelRoom, top: 16, bottom: height - AXIS_ROOM, ticks, y, band, centre: (i) => left + band * (i + 0.5) };
}

/** 2 px lines (an area filled faintly beneath), with each series' point marked at the hovered label. */
function lineMarks(spec: ChartSpec, { y, centre }: Axes, active: number | null): { marks: ReactNode[]; ends: End[] } {
  const last = spec.x.length - 1;
  const marks = spec.series.flatMap((series, k) => {
    const colour = seriesColour(k);
    const points = series.values.map((value, i) => `${centre(i)},${y(value)}`).join('L');
    const path = spec.x.length === 1 ? `M${points}L${points}` : `M${points}`; // a single label draws as a round-capped dot
    return [
      spec.type === 'area' && <path key={`a${k}`} d={`M${centre(0)},${y(0)}L${points}L${centre(last)},${y(0)}Z`} style={{ fill: colour, fillOpacity: 0.15 }} />,
      <path key={`l${k}`} data-mark="line" d={path} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" style={{ stroke: colour, fill: 'none' }} />,
      active !== null && <circle key={`p${k}`} cx={centre(active)} cy={y(valueAt(series.values, active))} r={3.5} style={{ fill: colour }} />,
    ];
  });
  return { marks, ends: spec.series.map((series, key) => ({ at: y(valueAt(series.values, last)), key })) };
}

/** Thin bars 2 px apart; a stack's segments are 2 px apart and only its top one is rounded. */
function barMarks(spec: ChartSpec, { y, centre, band }: Axes, active: number | null): { marks: ReactNode[]; ends: End[] } {
  const stacked = spec.type === 'stacked-bar';
  const n = stacked ? 1 : spec.series.length;
  const group = Math.min(band * 0.7, n * BAR_MAX + (n - 1) * GAP);
  const gap = Math.min(GAP, group / (2 * n)); // crowded groups close their gaps before a bar shrinks to nothing
  const size = (group - (n - 1) * gap) / n;
  const below = (k: number, i: number) => (stacked ? sum(spec.series.slice(0, k).map((s) => valueAt(s.values, i))) : 0);
  const isTop = (k: number, i: number) => !stacked || spec.series.slice(k + 1).every((s) => valueAt(s.values, i) === 0);
  const marks = spec.series.flatMap((series, k) =>
    series.values.map((value, i) => {
      if (stacked && value === 0) return null; // an empty segment is not drawn
      const [base, x] = [y(below(k, i)) - (stacked && below(k, i) > 0 ? GAP : 0), centre(i) - group / 2 + (stacked ? 0 : k * (size + gap))];
      const end = stacked ? Math.min(base, y(below(k, i) + value)) : y(value);
      const d = isTop(k, i) ? barPath(x, size, base, end, false) : `M${x},${base}V${end}H${x + size}V${base}Z`;
      return <path key={`b${k}-${i}`} data-mark="bar" d={d} style={{ fill: seriesColour(k), opacity: dim(active, i) }} />;
    }),
  );
  const at = (key: number, i: number) => y(below(key, i) + valueAt(spec.series[key]?.values ?? [], i) / 2);
  return { marks, ends: stacked ? spec.series.map((_, key) => ({ at: at(key, spec.x.length - 1), key })) : [] };
}

/** One value label per chart, never one per bar: the peak of a single series, or the tallest stack. */
function peakLabel(spec: ChartSpec, axes: Axes, totals: readonly number[]): ReactNode {
  const values = spec.type === 'stacked-bar' ? totals : spec.series.length === 1 ? (spec.series[0]?.values ?? []) : null;
  if (values === null) return null;
  const at = peakOf(values);
  const value = valueAt(values, at);
  return label(axes.centre(at), axes.y(Math.max(0, value)) - 8, NUMBER.format(value), { strong: true });
}

/** Recessive grid and axis labels; x labels thin out so they never collide at narrow widths. */
function grid(spec: ChartSpec, axes: Axes): ReactNode {
  const every = Math.max(1, Math.ceil((Math.max(...spec.x.map(textWidth)) + 8) / axes.band));
  return (
    <>
      {axes.ticks.map((tick) => gridLine(tick, axes.left, axes.right, axes.y(tick), axes.y(tick), tick === 0))}
      {axes.ticks.map((tick) => <g key={`t${tick}`}>{label(axes.left - 6, axes.y(tick), NUMBER.format(tick), { anchor: 'end' })}</g>)}
      {spec.x.map((name, i) => (i % every === 0 ? <g key={i}>{label(axes.centre(i), axes.bottom + 12, name)}</g> : null))}
    </>
  );
}

/** Bars, stacked bars, lines and areas: a value axis up the left, labels along the bottom, one hover band per label. */
function cartesian({ spec, width, height, active, pick }: Frame): Drawing {
  const totals = totalsOf(spec);
  const stacked = spec.type === 'stacked-bar';
  const lines = spec.type === 'line' || spec.type === 'area';
  const axes = axesFor(spec, width, height, stacked ? totals : spec.series.flatMap((series) => series.values));
  const body = lines ? lineMarks(spec, axes, active) : barMarks(spec, axes, active);
  const { centre, top, bottom, band, y } = axes;
  const highest = (i: number) => (stacked ? valueAt(totals, i) : Math.max(...spec.series.map((s) => valueAt(s.values, i))));
  const names = directLabelled(spec) ? spread(body.ends, FONT + 2, top + FONT / 2, bottom - FONT / 2) : [];
  return {
    height,
    count: spec.x.length,
    anchor: (i) => ({ x: centre(i), y: y(highest(i)) }),
    marks: (
      <>
        {grid(spec, axes)}
        {lines && active !== null && <line data-mark="crosshair" x1={centre(active)} x2={centre(active)} y1={top} y2={bottom} strokeWidth={1} style={{ stroke: MUTED }} />}
        {body.marks}
        {peakLabel(spec, axes, totals)}
        {names.map((end) => <g key={`d${end.key}`}>{label(axes.right + 6, end.at, fit(spec.series[end.key]?.name ?? '', axes.labelRoom), { anchor: 'start' })}</g>)}
        {spec.x.map((_, i) => hitRect(pick, i, axes.left + band * i, top, band, bottom - top))}
      </>
    ),
  };
}

/** Horizontal bars: one row per label, its name on the left, values growing right; the peak of a single series labelled. */
function horizontal({ spec, width, active, pick }: Frame): Drawing {
  const n = spec.series.length;
  const size = 10;
  const row = n * size + (n - 1) * GAP + 12;
  const height = 8 + spec.x.length * row + AXIS_ROOM;
  const bottom = height - AXIS_ROOM;
  const ticks = niceTicks(Math.min(0, ...spec.series.flatMap((s) => s.values)), Math.max(0, ...spec.series.flatMap((s) => s.values)));
  const left = Math.min(width * 0.35, 8 + Math.max(...spec.x.map(textWidth)));
  const x = linear(ticks[0] ?? 0, ticks.at(-1) ?? 1, left, width - 40);
  const rowTop = (i: number) => 14 + i * row;
  const only = n === 1 ? (spec.series[0]?.values ?? []) : null;
  const peak = only === null ? null : peakOf(only);
  return {
    height,
    count: spec.x.length,
    anchor: (i) => ({ x: x(Math.max(...spec.series.map((s) => valueAt(s.values, i)))), y: rowTop(i) }),
    marks: (
      <>
        {ticks.map((tick) => gridLine(tick, x(tick), x(tick), 8, bottom, tick === 0))}
        {ticks.map((tick) => <g key={`t${tick}`}>{label(x(tick), bottom + 12, NUMBER.format(tick))}</g>)}
        {spec.x.map((name, i) => <g key={`n${i}`}>{label(left - 6, rowTop(i) + (row - 12) / 2, fit(name, left - 8), { anchor: 'end' })}</g>)}
        {spec.x.flatMap((_, i) => spec.series.map((series, k) => (
          <path key={`b${k}-${i}`} data-mark="bar" d={barPath(rowTop(i) + k * (size + GAP), size, x(0), x(valueAt(series.values, i)), true)} style={{ fill: seriesColour(k), opacity: dim(active, i) }} />
        )))}
        {only !== null && peak !== null && label(x(Math.max(0, valueAt(only, peak))) + 6, rowTop(peak) + size / 2, NUMBER.format(valueAt(only, peak)), { anchor: 'start', strong: true })}
        {spec.x.map((_, i) => hitRect(pick, i, 0, rowTop(i) - 6, width, row))}
      </>
    ),
  };
}

/** An arc segment of a ring from angle `a0` to `a1` (radians, clockwise from twelve o'clock). */
function arc(cx: number, cy: number, inner: number, outer: number, a0: number, a1: number): string {
  const end = Math.min(a1, a0 + Math.PI * 2 - 1e-4);
  const large = end - a0 > Math.PI ? 1 : 0;
  const at = (r: number, a: number) => `${cx + r * Math.sin(a)},${cy - r * Math.cos(a)}`;
  return `M${at(outer, a0)}A${outer},${outer} 0 ${large} 1 ${at(outer, end)}L${at(inner, end)}A${inner},${inner} 0 ${large} 0 ${at(inner, a0)}Z`;
}

/** A donut of the first series: one segment per label, 2 px apart, its total in the middle. */
function donut({ spec, width, height, active, pick }: Frame): Drawing {
  const values = spec.series[0]?.values ?? [];
  const total = sum(values);
  const [cx, cy] = [width / 2, height / 2];
  const outer = Math.max(8, Math.min(height, width) / 2 - 8);
  const inner = outer * 0.62;
  const pad = GAP / outer;
  const starts = values.map((_, i) => (total === 0 ? 0 : (sum(values.slice(0, i)) / total) * Math.PI * 2));
  const ends = values.map((value, i) => valueAt(starts, i) + (total === 0 ? 0 : (value / total) * Math.PI * 2));
  return {
    height,
    count: values.length,
    anchor: (i) => ({ x: cx + outer * Math.sin((valueAt(starts, i) + valueAt(ends, i)) / 2), y: cy - outer * Math.cos((valueAt(starts, i) + valueAt(ends, i)) / 2) }),
    marks: (
      <>
        <circle cx={cx} cy={cy} r={(outer + inner) / 2} strokeWidth={outer - inner} style={{ stroke: GRID, fill: 'none', strokeOpacity: 0.3 }} />
        {values.map((_, i) => {
          const [a0, a1] = [valueAt(starts, i), valueAt(ends, i)];
          return a1 - a0 > pad ? <path key={i} data-mark="segment" d={arc(cx, cy, inner, active === i ? outer + 3 : outer, a0 + pad / 2, a1 - pad / 2)} style={{ fill: seriesColour(i) }} {...pick(i)} /> : null;
        })}
        <text x={cx} y={cy} fontSize={22} textAnchor="middle" dominantBaseline="middle" style={{ fill: TEXT }}>{format(total, spec.unit)}</text>
      </>
    ),
  };
}

const toneClass = { good: 'text-success', bad: 'text-destructive', neutral: 'text-muted-foreground' };

/** Keep both endpoints and each bucket's extremes in time order so periodic spikes cannot disappear. */
function sparklineIndices(values: readonly number[]): number[] {
  const budget = 241;
  if (values.length <= budget) return values.map((_, i) => i);
  const buckets = Math.floor((budget - 2) / 2);
  const indices = [0];
  let start = 1;
  for (let bucket = 1; bucket <= buckets; bucket++) {
    const end = 1 + Math.floor(bucket * (values.length - 2) / buckets);
    let min = start;
    let max = start;
    for (let i = start + 1; i < end; i++) {
      const value = valueAt(values, i);
      if (value < valueAt(values, min)) min = i;
      if (value > valueAt(values, max)) max = i;
    }
    indices.push(Math.min(min, max));
    if (min !== max) indices.push(Math.max(min, max));
    start = end;
  }
  indices.push(values.length - 1);
  return indices;
}

function Sparkline({ values, colour }: { readonly values: readonly number[]; readonly colour: string }) {
  if (values.length === 0) return null;
  const indices = sparklineIndices(values);
  const samples = indices.map((index) => valueAt(values, index));
  const lo = Math.min(...samples);
  const hi = Math.max(...samples);
  const sx = linear(0, Math.max(1, values.length - 1), 1, 119);
  // Halve extreme values before subtracting if the full range would overflow.
  const scale = Number.isFinite(hi - lo) ? 1 : 0.5;
  const sy = hi === lo ? () => 12 : linear(lo * scale, hi * scale, 22, 2);
  const points = indices.map((index) => `${sx(index)},${sy(valueAt(values, index) * scale)}`);
  return (
    <svg aria-hidden="true" className="mt-auto h-6 w-full" viewBox="0 0 120 24" preserveAspectRatio="none">
      {values.length === 1 ? <circle cx="60" cy="12" r="2" fill={colour} /> : (
        <path data-mark="line" d={`M${points.join('L')}`} fill="none" stroke={colour}
          strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      )}
    </svg>
  );
}

function StatGrid({ spec }: { readonly spec: ChartSpec }) {
  // Without metric columns, x is a timeline and each series contributes only its latest reading.
  const metrics = spec.deltas !== undefined || spec.tones !== undefined || spec.sparklines !== undefined;
  const labels = metrics ? spec.x : spec.x.slice(-1);
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2 p-3 tabular-nums">
      {spec.series.map((series, k) => labels.map((name, i) => {
        const index = metrics ? i : spec.x.length - 1;
        const delta = spec.deltas?.[i];
        const tone = toneClass[spec.tones?.[i] ?? 'neutral'];
        const samples = metrics ? spec.sparklines?.[i] : series.values.length > 1 ? series.values : undefined;
        return (
          <div key={`${k}-${i}`} data-mark="stat" className="flex min-w-0 flex-col gap-2 rounded-xl bg-muted/60 p-3 [overflow-wrap:anywhere]">
            <span className="text-xs text-muted-foreground">{spec.series.length > 1 ? `${series.name} · ${name}` : name}</span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 text-2xl font-semibold text-foreground">{format(valueAt(series.values, index), spec.unit)}</span>
              {delta && <Badge className={cn('h-auto min-h-5 max-w-full rounded-full whitespace-normal', tone)}>{delta}</Badge>}
            </div>
            {samples && <Sparkline values={samples} colour={seriesColour(k)} />}
          </div>
        );
      }))}
    </div>
  );
}

const HEAT_STEPS = [12, 32, 52, 72, 92] as const;
const heatColour = (percent: number) => `color-mix(in srgb, var(--primary) ${percent}%, var(--card))`;

function heatScale(spec: ChartSpec) {
  let min = Infinity;
  let max = -Infinity;
  for (const { values } of spec.series) {
    for (const value of values) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  const steps = min === max ? HEAT_STEPS.slice(0, 1) : HEAT_STEPS;
  // Halve opposite extremes before subtraction if the finite endpoints span more than Number.MAX_VALUE.
  const divisor = Number.isFinite(max - min) ? 1 : 2;
  const position = min === max ? () => 0 : linear(min / divisor, max / divisor, 0, steps.length - 1);
  const colour = (value: number) => heatColour(steps[Math.round(position(value / divisor))] ?? HEAT_STEPS[0]);
  return { min, max, steps, colour };
}

function moveHeatmapFocus(event: KeyboardEvent<HTMLTableSectionElement>) {
  const cell = event.target;
  if (!(cell instanceof HTMLTableCellElement) || !(cell.parentElement instanceof HTMLTableRowElement)) return;
  let row = cell.parentElement.sectionRowIndex;
  let col = cell.cellIndex;
  switch (event.key) {
    case 'ArrowLeft': col--; break;
    case 'ArrowRight': col++; break;
    case 'ArrowUp': row--; break;
    case 'ArrowDown': row++; break;
    default: return;
  }
  event.preventDefault();
  // Column zero holds the sticky row headers.
  if (col > 0) event.currentTarget.rows[row]?.cells[col]?.focus();
}

function Heatmap({ spec }: { readonly spec: ChartSpec }) {
  const [tip, setTip] = useState<string | null>(null);
  const tabStop = useRef<HTMLTableCellElement>(null);
  const scale = useMemo(() => heatScale(spec), [spec]);
  // Keep pointer and focus changes independent of the size of the matrix.
  const matrix = useMemo(() => (
    <table key={`${spec.series.length}-${spec.x.length}`} aria-label={spec.title} className="w-full border-separate border-spacing-0.5 whitespace-nowrap">
      <thead><tr><td />{spec.x.map((label, i) => (
        <th key={i} scope="col" className="min-w-11 px-1 pb-1 font-normal md:min-w-8">{label}</th>
      ))}</tr></thead>
      <tbody onKeyDown={moveHeatmapFocus}>{spec.series.map(({ name, values }, row) => (
        <tr key={row}>
          <th scope="row" className="sticky left-0 max-w-32 truncate bg-card pr-2 text-right font-normal">{name}</th>
          {values.map((value, col) => {
            const label = `${name} · ${spec.x[col]}: ${format(value, spec.unit)}`;
            const first = row === 0 && col === 0;
            return (
              <td key={col} data-mark="heatmap" ref={first ? tabStop : undefined} tabIndex={first ? 0 : -1} aria-label={label} style={{ backgroundColor: scale.colour(value) }}
                className="h-9 rounded-sm hover:ring-1 hover:ring-inset hover:ring-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:h-8"
                onPointerEnter={(event) => event.pointerType !== 'touch' && setTip(label)}
                onPointerLeave={(event) => event.pointerType !== 'touch' && setTip(null)}
                onClick={() => setTip(label)} onBlur={() => setTip(null)}
                onFocus={(event) => {
                  if (tabStop.current) tabStop.current.tabIndex = -1;
                  tabStop.current = event.currentTarget;
                  tabStop.current.tabIndex = 0;
                  setTip(label);
                }} />
            );
          })}
        </tr>
      ))}</tbody>
    </table>
  ), [spec, scale]);
  return (
    <div className="min-w-0 p-3 text-xs text-muted-foreground tabular-nums" onKeyDown={(event) => event.key === 'Escape' && setTip(null)}>
      <div className="overflow-x-auto">{matrix}</div>
      <div className="relative mt-2 flex min-h-6 items-center justify-end gap-2" aria-label="Legend" role="group">
        {NUMBER.format(scale.min)}
        <span className="flex gap-0.5">{scale.steps.map((step) => <span key={step} className="size-3 rounded-xs" style={{ backgroundColor: heatColour(step) }} />)}</span>
        {scale.min !== scale.max && NUMBER.format(scale.max)}
        {tip && <div role="tooltip" className="pointer-events-none absolute inset-x-0 bottom-0 rounded-md bg-popover px-2 py-1 text-center text-popover-foreground wrap-anywhere">{tip}</div>}
      </div>
    </div>
  );
}

const DRAW: Readonly<Record<Exclude<ChartSpec['type'], 'stat' | 'heatmap'>, (frame: Frame) => Drawing>> = { bar: cartesian, 'stacked-bar': cartesian, line: cartesian, area: cartesian, hbar: horizontal, donut };
