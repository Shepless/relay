import { anyOf, array, number, object, oneOf, optional, record, refine, SchemaError, string, type Infer, type Schema } from './schema';

const MAX_CELLS = 5000;
const column = object({
  key: string(1),
  label: string(1),
  align: optional(oneOf(['left', 'center', 'right'])),
  format: optional(oneOf(['text', 'number', 'percent'])),
});
const status = object({ text: string(1), tone: oneOf(['good', 'warn', 'bad', 'neutral']) });
const row = record(anyOf(string(), number(), status));

const tableShape = refine(object({ title: optional(string(1)), columns: array(column), rows: array(row) }), ({ columns, rows }) => {
  if (new Set(columns.map(({ key }) => key)).size !== columns.length) return 'duplicate column key';
  for (const [index, values] of rows.entries()) {
    if (Object.keys(values).length !== columns.length || columns.some(({ key }) => !Object.hasOwn(values, key))) {
      return `row ${index} must match the column keys`;
    }
  }
  return null;
});
export type TableSpec = Infer<typeof tableShape>;

export const tableSpec: Schema<TableSpec> = {
  optional: false,
  check(input, path) {
    // Include the header and bound both arrays before collecting per-element validation errors.
    if (typeof input === 'object' && input !== null) {
      const width = 'columns' in input && Array.isArray(input.columns) ? input.columns.length : 0;
      const rows = 'rows' in input && Array.isArray(input.rows) ? input.rows.length : 0;
      if (!width) return { ok: false, issues: [{ path, message: 'expected at least one column' }] };
      if (width * (rows + 1) > MAX_CELLS) return { ok: false, issues: [{ path, message: `table exceeds ${MAX_CELLS} cells` }] };
    }
    return tableShape.check(input, path);
  },
  safeParse: (input) => tableSpec.check(input, '$'),
  parse(input) {
    const result = tableSpec.safeParse(input);
    if (!result.ok) throw new SchemaError(result.issues);
    return result.value;
  },
};

export function parseTableSpec(raw: string): { ok: true; spec: TableSpec } | { ok: false; reason: string } {
  if (raw.length > 256_000) return { ok: false, reason: 'table spec too large' };
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'table spec is not valid JSON' };
  }
  const result = tableSpec.safeParse(input);
  return result.ok ? { ok: true, spec: result.value } : { ok: false, reason: result.issues[0]?.message ?? 'invalid table' };
}
