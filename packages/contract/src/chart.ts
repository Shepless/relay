import { array, number, object, oneOf, optional, SchemaError, string, type Infer, type Schema } from './schema';

/**
 * A chart spec: the one shape every chart in Relay is drawn from (native charts, Mermaid charts, HTML previews), so
 * they share one validator. Series colours are the web's `--series-1..8` tokens, hence at most 8 series.
 */

export const CHART_TYPES = ['bar', 'hbar', 'line', 'area', 'stacked-bar', 'donut', 'stat'] as const;
type ChartType = (typeof CHART_TYPES)[number];

const MAX_SERIES = 8;
/** Types whose values are parts of a whole, so a negative value has no meaning. */
const NON_NEGATIVE: ReadonlySet<ChartType> = new Set(['donut', 'stacked-bar']);

const chartSeries = object({ name: string(1), values: array(number()) });

const chartShape = object({ type: oneOf(CHART_TYPES), title: string(1), unit: optional(string()), x: array(string()), series: array(chartSeries) });
export type ChartSpec = Infer<typeof chartShape>;

/** What the shape alone cannot say: how many labels and series, matching lengths, and signs. Null when it is sound. */
function crossFieldIssue(spec: ChartSpec, at: string): { readonly path: string; readonly message: string } | null {
  if (spec.x.length === 0) return { path: `${at}.x`, message: 'expected at least 1 label' };
  if (spec.series.length === 0 || spec.series.length > MAX_SERIES) return { path: `${at}.series`, message: `expected 1 to ${MAX_SERIES} series` };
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

/** Reads a chart spec from JSON text: the spec, or why it is not one. */
export function parseChartSpec(raw: string): { readonly ok: true; readonly spec: ChartSpec } | { readonly ok: false; readonly reason: string } {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: `chart spec is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const result = chartSpec.safeParse(input);
  if (result.ok) return { ok: true, spec: result.value };
  return { ok: false, reason: `chart spec is invalid: ${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}` };
}
