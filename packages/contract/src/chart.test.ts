import { expect, test } from 'vitest';
import { CHART_TYPES, chartSpec, parseChartSpec, type ChartSpec } from './index';

const valid: ChartSpec = { type: 'bar', title: 'Slices merged', x: ['Mon', 'Tue'], series: [{ name: 'Merged', values: [3, 5] }] };
const spec = (overrides: Record<string, unknown> = {}) => ({ ...valid, ...overrides });
const eightSeries = Array.from({ length: 8 }, (_, index) => ({ name: `s${index + 1}`, values: [1, 2] }));

test('every chart type accepts a well-formed spec, with an optional unit and up to 8 series (a donut only 1)', () => {
  for (const type of CHART_TYPES) {
    const raw = JSON.stringify(spec({ type, unit: 'slices', series: type === 'donut' ? valid.series : eightSeries }));
    expect(parseChartSpec(raw), type).toEqual({ ok: true, spec: JSON.parse(raw) });
  }
  expect(parseChartSpec(JSON.stringify(spec({ type: 'line', series: [{ name: 'Delta', values: [-2, 4.5] }] }))).ok).toBe(true);
});

test('a spec that breaks the contract is refused with the field and the reason', () => {
  const cases: readonly [unknown, string][] = [
    [spec({ type: 'radar' }), '$.type: expected one of'],
    [spec({ title: '' }), '$.title: expected at least 1 characters'],
    [spec({ unit: 3 }), '$.unit: expected string'],
    [spec({ x: [] }), '$.x: expected at least 1 label'],
    [spec({ series: [] }), '$.series: expected 1 to 8 series'],
    [spec({ series: [...eightSeries, { name: 's9', values: [1, 2] }] }), '$.series: expected 1 to 8 series'],
    [spec({ series: [{ name: '', values: [1, 2] }] }), '$.series[0].name: expected at least 1 characters'],
    [spec({ series: [{ name: 'Merged', values: [1] }] }), '$.series[0].values: expected 2 values (one per x label), got 1'],
    [spec({ series: [{ name: 'Merged', values: [1, '2'] }] }), '$.series[0].values[1]: expected finite number'],
    [spec({ type: 'donut', series: [{ name: 'Share', values: [1, -1] }] }), '$.series[0].values: expected no negative values in a donut chart'],
    [spec({ type: 'stacked-bar', series: [{ name: 'Share', values: [-1, 1] }] }), 'expected no negative values in a stacked-bar chart'],
    [spec({ type: 'donut', series: eightSeries.slice(0, 2) }), '$.series: expected exactly 1 series in a donut chart'],
    [spec({ colour: 'red' }), '$.colour: unknown key'],
  ];
  for (const [input, reason] of cases) {
    const result = parseChartSpec(JSON.stringify(input));
    expect(result.ok, reason).toBe(false);
    if (!result.ok) expect(result.reason).toContain(reason);
  }
  // JSON has no NaN or Infinity, so a non-finite number can only reach the schema itself.
  expect(chartSpec.safeParse(spec({ series: [{ name: 'Merged', values: [1, Number.POSITIVE_INFINITY] }] })).ok).toBe(false);
});

test('text that is not JSON is refused as such', () => {
  const result = parseChartSpec('{ type: bar');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toMatch(/^chart spec is not valid JSON: /);
  expect(parseChartSpec('').ok).toBe(false);
});

test('row-based and parallel-array shorthands are read as the canonical spec', () => {
  const hbar = (x: string[], series: { name: string; values: number[] }[], type = 'hbar') => ({ ok: true, spec: { type, title: 'Slices', x, series } });
  const parse = (input: unknown) => parseChartSpec(JSON.stringify(input));
  const one = [{ name: 'Slices', values: [3, 5] }];
  expect(parse({ type: 'hbar', title: 'Slices', subtitle: 'ignored', data: [{ label: 'A', value: 3 }, { label: 'B', value: 5 }] })).toEqual(hbar(['A', 'B'], one));
  expect(parse({ type: 'hbar', title: 'Slices', data: [{ name: 'A', y: 3 }, { name: 'B', y: 5 }] })).toEqual(hbar(['A', 'B'], one));
  expect(parse({ type: 'hbar', title: 'T', label: 'Slices', data: [{ x: 'A', value: 3 }, { x: 'B', value: 5 }] })).toEqual({ ok: true, spec: { type: 'hbar', title: 'T', x: ['A', 'B'], series: one } });
  expect(parse({ type: 'line', title: 'Slices', labels: ['A', 'B'], values: [3, 5] })).toEqual(hbar(['A', 'B'], one, 'line'));
  expect(parse({ type: 'bar', title: 'Slices', data: [{ label: 'A', done: 3, held: 1 }, { label: 'B', done: 5, held: 2 }] })).toEqual(
    hbar(['A', 'B'], [{ name: 'done', values: [3, 5] }, { name: 'held', values: [1, 2] }], 'bar'),
  );
});

test('pie is read as donut, in shorthand and canonical specs alike', () => {
  expect(parseChartSpec(JSON.stringify({ type: 'pie', title: 'Share', data: [{ label: 'A', value: 1 }] }))).toMatchObject({ ok: true, spec: { type: 'donut' } });
  expect(parseChartSpec(JSON.stringify(spec({ type: 'pie' })))).toMatchObject({ ok: true, spec: { type: 'donut' } });
});

test('shorthand that cannot be a chart is still refused', () => {
  const cases: readonly [unknown, string][] = [
    [{ type: 'bar', title: 'T', data: [] }, '$.x: expected at least 1 label'],
    [{ type: 'bar', title: 'T', data: [{ label: 'A', value: 'x' }] }, '$.series[0].values[0]: expected finite number'],
    [{ type: 'bar', title: 'T', data: [{ label: 'A', value: 1 }, { label: 'B' }] }, '$.series[0].values[1]: expected finite number'],
    [{ type: 'bar', title: 'T', data: [{ value: 1 }] }, '$.x[0]: expected string'],
    [{ type: 'bar', title: 'T', data: [3] }, '$.data: unknown key'],
    [{ type: 'donut', title: 'T', data: [{ label: 'A', value: -1 }] }, 'expected no negative values in a donut chart'],
    [{ type: 'pie', title: 'T', data: [{ label: 'A', value: -1 }] }, 'expected no negative values in a donut chart'],
    [{ type: 'stacked-bar', title: 'T', labels: ['A', 'B'], values: [1, -1] }, 'expected no negative values in a stacked-bar chart'],
    [{ type: 'bar', title: 'T', labels: ['A', 'B'], values: [1] }, 'expected 2 values (one per x label), got 1'],
    [{ type: 'bar', title: 'T', labels: ['A'] }, '$.labels: unknown key'],
    [spec({ data: [{ label: 'A', value: 1 }] }), '$.data: unknown key'],
  ];
  for (const [input, reason] of cases) {
    const result = parseChartSpec(JSON.stringify(input));
    expect(result.ok, reason).toBe(false);
    if (!result.ok) expect(result.reason).toContain(reason);
  }
});

test('stat rows align optional metadata without consuming legacy numeric series', () => {
  const base = { type: 'stat', title: 'Latency' };
  const rows = [{ label: 'A', value: 4 }, { label: 'B', value: 2, delta: '-58%', tone: 'good', sparkline: [5, 2] }];
  const expected = { ...base, x: ['A', 'B'], series: [{ name: 'Latency', values: [4, 2] }],
    deltas: ['', '-58%'], tones: ['neutral', 'good'], sparklines: [[], [5, 2]] };
  for (const key of ['items', 'data']) {
    expect(parseChartSpec(JSON.stringify({ ...base, [key]: rows }))).toEqual({ ok: true, spec: expected });
  }
  expect(parseChartSpec(JSON.stringify({ ...base, data: [{ label: 'A', delta: 3 }] }))).toEqual({
    ok: true, spec: { ...base, x: ['A'], series: [{ name: 'delta', values: [3] }] },
  });
});

test('plain stat items default to neutral metrics while plain data remains a timeline', () => {
  const base = { type: 'stat', title: 'Latency' };
  const rows = [{ label: 'A', value: 4 }, { label: 'B', value: 2 }];
  const timeline = { ...base, x: ['A', 'B'], series: [{ name: 'Latency', values: [4, 2] }] };
  expect(parseChartSpec(JSON.stringify({ ...base, data: rows }))).toEqual({ ok: true, spec: timeline });
  expect(parseChartSpec(JSON.stringify({ ...base, items: rows }))).toEqual({
    ok: true, spec: { ...timeline, tones: ['neutral', 'neutral'] },
  });
});

test('stat metadata must match the labels and contain valid tones and finite samples', () => {
  for (const fields of [{ deltas: ['+1'] }, { tones: [] }, { sparklines: [[], [], []] }, { tones: ['good', 'high'] }, { sparklines: [[Infinity], []] }]) {
    expect(chartSpec.safeParse(spec({ type: 'stat', ...fields })).ok).toBe(false);
  }
  expect(chartSpec.safeParse(spec({ tones: ['neutral', 'bad'] })).ok).toBe(false);
});

test('heatmaps accept signed intensity and require every row to span all columns', () => {
  const parse = (values: number[]) => chartSpec.safeParse(spec({ type: 'heatmap', series: [...valid.series, { name: 'Delta', values }] }));
  expect(parse([-2, 0]).ok).toBe(true);
  expect(parse([-2])).toMatchObject({ ok: false, issues: [{ path: '$.series[1].values' }] });
});
