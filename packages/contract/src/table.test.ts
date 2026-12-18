import { expect, test } from 'vitest';
import { parseTableSpec, tableSpec } from './index';

const column = { key: 'state', label: 'State' };
const columns = [column];

test('rejects oversized dimensions before collecting errors for malformed columns', () => {
  const result = tableSpec.safeParse({ columns: Array(80_000).fill({}), rows: [] });
  expect(result).toMatchObject({ ok: false, issues: [{ message: 'table exceeds 5000 cells' }] });
});

test('accepts empty tables and each status tone', () => {
  expect(tableSpec.parse({ columns, rows: [] }).rows).toEqual([]);
  const rows = ['good', 'warn', 'bad', 'neutral'].map(tone => ({ state: { text: 'Ready', tone } }));
  expect(parseTableSpec(JSON.stringify({ columns, rows }))).toEqual({ ok: true, spec: { columns, rows } });
});

test.each([
  { columns: [] },
  { columns: [column, column] },
  { columns: [{ ...column, format: 'unknown' }] },
  { columns: [{ ...column, align: 'bottom' }] },
  { rows: [{ state: { text: 'Ready', tone: 'green' } }] },
  { rows: [{ state: true }] },
  { rows: [{ other: 2 }] },
  { rows: [{ state: 'ok', extra: 2 }] },
  { extra: true },
  { rows: Array.from({ length: 5000 }, () => ({ state: 1 })) },
])('rejects invalid table %#', patch => {
  expect(tableSpec.safeParse({ columns, rows: [], ...patch }).ok).toBe(false);
});
