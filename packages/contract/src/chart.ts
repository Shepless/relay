import { array, number, object, oneOf, optional, SchemaError, string, type Infer, type Schema } from './schema';

/**
 * A chart spec: the one shape every chart in Relay is drawn from (native charts, Mermaid charts, HTML previews), so
 * they share one validator. Series colours are the web's `--series-1..8` tokens, hence at most 8 series.
 */

export const CHART_TYPES = ['bar', 'hbar', 'line', 'area', 'stacked-bar', 'donut', 'stat', 'heatmap'] as const;
type ChartType = (typeof CHART_TYPES)[number];

const MAX_SERIES = 8;
const STAT_COLUMNS = ['deltas', 'tones', 'sparklines'] as const;
/** Types whose values are parts of a whole, so a negative value has no meaning. */
const NON_NEGATIVE: ReadonlySet<ChartType> = new Set(['donut', 'stacked-bar']);

const chartSeries = object({ name: string(1), values: array(number()) });

const chartShape = object({ type: oneOf(CHART_TYPES), title: string(1), unit: optional(string()), x: array(string()), series: array(chartSeries),
  deltas: optional(array(string())),
  tones: optional(array(oneOf(['good', 'bad', 'neutral'] as const))),
  sparklines: optional(array(array(number()))),
});
export type ChartSpec = Infer<typeof chartShape>;

/** A donut draws one series only; every other type takes up to one per series colour. */
function seriesCountIssue({ type, series }: ChartSpec): string | null {
  if (series.length === 0 || series.length > MAX_SERIES) return `expected 1 to ${MAX_SERIES} series`;
  return type === 'donut' && series.length > 1 ? 'expected exactly 1 series in a donut chart' : null;
}

/** What the shape alone cannot say: how many labels and series, matching lengths, and signs. Null when it is sound. */
function crossFieldIssue(spec: ChartSpec, at: string): { readonly path: string; readonly message: string } | null {
  if (spec.x.length === 0) return { path: `${at}.x`, message: 'expected at least 1 label' };
  const seriesIssue = seriesCountIssue(spec);
  if (seriesIssue !== null) return { path: `${at}.series`, message: seriesIssue };
  for (const key of STAT_COLUMNS) {
    const column = spec[key];
    if (column === undefined) continue;
    if (spec.type !== 'stat') return { path: `${at}.${key}`, message: 'expected a stat chart' };
    if (column.length !== spec.x.length) return { path: `${at}.${key}`, message: `expected ${spec.x.length} entries (one per x label)` };
  }
  for (const [index, series] of spec.series.entries()) {
    const path = `${at}.series[${index}].values`;
    if (series.values.length !== spec.x.length) return { path, message: `expected ${spec.x.length} values (one per x label), got ${series.values.length}` };
    if (NON_NEGATIVE.has(spec.type) && series.values.some((value) => value < 0)) return { path, message: `expected no negative values in a ${spec.type} chart` };
  }
  return null;
}

/** The chart spec schema: the strict shape, then the rules across its fields. */
export const chartSpec: Schema<ChartSpec> = {
  optional: false,
  check(input, path) {
    const result = chartShape.check(input, path);
    if (!result.ok) return result;
    const issue = crossFieldIssue(result.value, path);
    return issue === null ? result : { ok: false, issues: [issue] };
  },
  safeParse: (input) => chartSpec.check(input, '$'),
  parse(input) {
    const result = chartSpec.check(input, '$');
    if (!result.ok) throw new SchemaError(result.issues);
    return result.value;
  },
};

type Row = Record<string, unknown>;
const isRecord = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const isRows = (value: unknown): value is Row[] => Array.isArray(value) && value.every(isRecord);
const LABEL_KEYS = ['label', 'name', 'x'] as const;

/** `data` rows as x labels plus one series per remaining key (`value`/`y` alone is the one series, named `seriesName`). */
function seriesFromRows(rows: readonly Row[], seriesName: string): { readonly x: unknown[]; readonly series: { name: string; values: unknown[] }[] } {
  const labelKey = LABEL_KEYS.find((key) => rows.every((row) => typeof row[key] === 'string'));
  const valueKeys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((key) => key !== labelKey);
  const single = valueKeys.length === 1 && (valueKeys[0] === 'value' || valueKeys[0] === 'y');
  return {
    x: rows.map((row) => (labelKey === undefined ? undefined : row[labelKey])),
    series: valueKeys.map((key) => ({ name: single ? seriesName : key, values: rows.map((row) => row[key]) })),
  };
}

/** The single series' name: an explicit non-empty `label`, else the `title`, else empty. */
function seriesNameOf({ label, title }: Row): string {
  if (typeof label === 'string' && label !== '') return label;
  return typeof title === 'string' ? title : '';
}

function statRows(rows: readonly Row[], name: string) {
  const metrics = rows.map((row) => ({ ...row }));
  const columns: Row = {};
  for (const [key, fallback] of [['delta', ''], ['tone', 'neutral'], ['sparkline', []]] as const) {
    // Numeric columns with these names were valid series before stat metadata existed.
    if (!rows.some((row) => key in row && typeof row[key] !== 'number')) continue;
    columns[`${key}s`] = rows.map((row) => key in row ? row[key] : fallback);
    for (const metric of metrics) delete metric[key];
  }
  return { ...seriesFromRows(metrics, name), ...columns };
}

/** The canonical `x` + `series` a recognised shorthand stands for, or null when there is none. */
function shorthandOf(base: Row): { readonly x: unknown; readonly series: readonly unknown[] } | null {
  const { data, labels, values } = base;
  if (isRows(data)) return base.type === 'stat' ? statRows(data, seriesNameOf(base)) : seriesFromRows(data, seriesNameOf(base));
  if (Array.isArray(labels) && Array.isArray(values)) return { x: labels, series: [{ name: seriesNameOf(base), values }] };
  return null;
}

/**
 * Maps the shorthands models commonly write (`data` rows, `labels` + `values`, `pie`) onto the canonical shape, leaving
 * anything else untouched so `chartSpec` still judges every field. `subtitle` and `label` are only ever hints.
 */
function normalizeChartInput(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const base: Row = { ...input };
  delete base.subtitle;
  if (base.type === 'pie') base.type = 'donut';
  // A canonical spec, or shorthand that is not recognised, goes on as it came, so the strict schema judges every key.
  if (base.x !== undefined || base.series !== undefined) return base;
  if (base.type === 'stat' && base.data === undefined && isRows(base.items)) {
    base.data = base.items;
    delete base.items;
  }
  const shorthand = shorthandOf(base);
  if (shorthand === null) return base;
  for (const key of ['data', 'labels', 'values', 'label']) delete base[key];
  const normalized = { ...base, ...shorthand };
  // Plain items are distinct metrics. Only legacy data rows can imply a timeline.
  if (Array.isArray(input.items) && STAT_COLUMNS.every((key) => !(key in normalized))) {
    return { ...normalized, tones: input.items.map(() => 'neutral') };
  }
  return normalized;
}

/** Reads a chart spec from JSON text: the spec, or why it is not one. */
export function parseChartSpec(raw: string): { readonly ok: true; readonly spec: ChartSpec } | { readonly ok: false; readonly reason: string } {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: `chart spec is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const result = chartSpec.safeParse(normalizeChartInput(input));
  if (result.ok) return { ok: true, spec: result.value };
  return { ok: false, reason: `chart spec is invalid: ${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}` };
}
