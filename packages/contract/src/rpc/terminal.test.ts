import { expect, test } from 'vitest';
import { LEAD_PARITY_EXCEPTIONS, RPC_CATALOG } from '../index';

test('terminal controls stay owner-only and reject invalid sizes and oversized writes', () => {
  expect(LEAD_PARITY_EXCEPTIONS.map(entry => entry.rpc)).toEqual(expect.arrayContaining(
    ['terminal.open', 'terminal.input', 'terminal.resize', 'terminal.restart', 'terminal.close'],
  ));
  const resize = RPC_CATALOG['terminal.resize'].input;
  expect(resize.safeParse({ rows: 24, cols: 65536 }).ok).toBe(false);
  expect(RPC_CATALOG['terminal.input'].input.safeParse({ data: 'x'.repeat(65537) }).ok).toBe(false);
});
