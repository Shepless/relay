import { expect, test } from 'vitest';
import { compareSpec, parseCompareSpec } from './index';

const columns = ['A', 'B', 'C', 'D'].map(id => ({ id, label: id }));
const rows = [{ label: 'Cost', values: ['Free', { text: '$5', tone: 'warn' }, '$10', '$20'] }];
const spec = { title: 'Plans', columns, rows };

test('accepts four options and preserves ordered mixed values', () => {
  expect(parseCompareSpec(JSON.stringify(spec))).toEqual({ ok: true, spec });
});

test.each([
  { columns: columns.slice(0, 1), rows: [{ label: 'Cost', values: ['Free'] }] },
  { columns: [...columns, { id: 'E', label: 'E' }], rows: [{ label: 'Cost', values: Array(5).fill('Free') }] },
  { columns: [...columns.slice(1), columns[1]] },
  { rows: [{ label: 'Cost', values: ['Free'] }] },
  { rows: [{ label: 'Cost', values: ['Free', 'Free', 'Free', { text: '$5', tone: 'green' }] }] },
  { rows: [] },
  { extra: true },
  { title: '' },
])('rejects invalid comparison %#', patch => {
  expect(compareSpec.safeParse({ ...spec, ...patch }).ok).toBe(false);
});
