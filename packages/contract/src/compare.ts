import { anyOf, array, boolean, object, oneOf, optional, refine, SchemaError, string, type Infer, type Schema } from './schema';

const column = object({
  id: string(1),
  label: string(1),
  badge: optional(string(1)),
  recommended: optional(boolean()),
});
const value = anyOf(string(), object({
  text: string(1),
  tone: optional(oneOf(['good', 'warn', 'bad', 'neutral'])),
  delta: optional(string(1)),
}));
const row = object({ label: string(1), values: array(value) });

const compareShape = refine(object({
  title: string(1),
  columns: array(column),
  rows: array(row),
}), ({ columns }) => new Set(columns.map(column => column.id)).size !== columns.length ? 'duplicate option id' : null);

export type CompareSpec = Infer<typeof compareShape>;

// Bound every array before the schema collects issues for each malformed element.
function dimensionProblem(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const width = 'columns' in input && Array.isArray(input.columns) ? input.columns.length : 0;
  if (width < 2 || width > 4) return 'expected 2–4 options';
  const rows: readonly unknown[] = 'rows' in input && Array.isArray(input.rows) ? input.rows : [];
  if (!rows.length || rows.length > 1000) return 'expected 1–1000 rows';
  const wrongWidth = rows.some(row => {
    if (typeof row !== 'object' || row === null || !('values' in row)) return false;
    return Array.isArray(row.values) && row.values.length !== width;
  });
  return wrongWidth ? 'expected one value per option' : null;
}

export const compareSpec: Schema<CompareSpec> = {
  optional: false,
  check(input, path) {
    const message = dimensionProblem(input);
    return message ? { ok: false, issues: [{ path, message }] } : compareShape.check(input, path);
  },
  safeParse: (input) => compareSpec.check(input, '$'),
  parse(input) {
    const result = compareSpec.safeParse(input);
    if (!result.ok) throw new SchemaError(result.issues);
    return result.value;
  },
};

export function parseCompareSpec(raw: string): { ok: true; spec: CompareSpec } | { ok: false; reason: string } {
  if (raw.length > 256_000) return { ok: false, reason: 'comparison too large' };
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'comparison is not valid JSON' };
  }
  const result = compareSpec.safeParse(input);
  return result.ok ? { ok: true, spec: result.value } : { ok: false, reason: result.issues[0]?.message ?? 'invalid comparison' };
}
