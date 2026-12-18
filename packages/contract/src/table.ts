import { anyOf, array, number, object, oneOf, optional, record, refine, string, type Infer } from './schema';

const column = object({
  key: string(1),
  label: string(1),
  align: optional(oneOf(['left', 'center', 'right'])),
  format: optional(oneOf(['text', 'number', 'percent'])),
});
const status = object({ text: string(1), tone: oneOf(['good', 'warn', 'bad', 'neutral']) });
const row = record(anyOf(string(), number(), status));

export const tableSpec = refine(object({ title: optional(string(1)), columns: array(column), rows: array(row) }), ({ columns, rows }) => {
  if (!columns.length) return 'expected at least one column';
  if (new Set(columns.map(({ key }) => key)).size !== columns.length) return 'duplicate column key';
  // Keep the inline DOM bounded even for very compact JSON.
  if (columns.length * (rows.length + 1) > 5000) return 'table exceeds 5000 cells';
  for (const [index, values] of rows.entries()) {
    if (Object.keys(values).length !== columns.length || columns.some(({ key }) => !Object.hasOwn(values, key))) {
      return `row ${index} must match the column keys`;
    }
  }
  return null;
});
export type TableSpec = Infer<typeof tableSpec>;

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
