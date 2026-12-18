import { anyOf, array, boolean, object, oneOf, optional, refine, string, type Infer } from './schema';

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

export const compareSpec = refine(object({
  title: string(1),
  columns: array(column),
  rows: array(row),
}), ({ columns, rows }) => {
  if (columns.length < 2 || columns.length > 4) return 'expected 2–4 options';
  if (new Set(columns.map(column => column.id)).size !== columns.length) return 'duplicate option id';
  if (!rows.length || rows.length > 1000) return 'expected 1–1000 rows';
  if (rows.some(row => row.values.length !== columns.length)) return 'expected one value per option';
  return null;
});

export type CompareSpec = Infer<typeof compareSpec>;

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
