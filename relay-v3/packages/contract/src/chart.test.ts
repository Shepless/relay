import { expect, test } from 'vitest';
import { CHART_TYPES, chartSpec, parseChartSpec, type ChartSpec } from './index';

const valid: ChartSpec = { type: 'bar', title: 'Slices merged', x: ['Mon', 'Tue'], series: [{ name: 'Merged', values: [3, 5] }] };
const spec = (overrides: Record<string, unknown> = {}) => ({ ...valid, ...overrides });
const eightSeries = Array.from({ length: 8 }, (_, index) => ({ name: `s${index + 1}`, values: [1, 2] }));

test('every chart type accepts a well-formed spec, with an optional unit and up to 8 series', () => {
  for (const type of CHART_TYPES) {
    const raw = JSON.stringify(spec({ type, unit: 'slices', series: eightSeries }));
    expect(parseChartSpec(raw), type).toEqual({ ok: true, spec: JSON.parse(raw) });
  }
  expect(parseChartSpec(JSON.stringify(spec({ type: 'line', series: [{ name: 'Delta', values: [-2, 4.5] }] }))).ok).toBe(true);
});

test('a spec that breaks the contract is refused with the field and the reason', () => {
  const cases: readonly [unknown, string][] = [
    [spec({ type: 'pie' }), '$.type: expected one of'],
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
});
