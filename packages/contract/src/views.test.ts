import { expect, test } from 'vitest';
import { RPC_CATALOG } from './rpc/catalog';
import { viewPatch } from './views';

test('baseline view keeps legacy payloads valid and accepts optional structured failure fields', () => {
  const minimal = {
    type: 'view.patch',
    subId: 'b1',
    rev: 1,
    view: { name: 'baseline', value: { standing: 'passing', checkedAt: 10 } },
  };
  expect(viewPatch.parse(minimal)).toEqual(minimal);

  const unknown = {
    type: 'view.patch',
    subId: 'b1',
    rev: 2,
    view: { name: 'baseline', value: { standing: 'unknown', checkedAt: null } },
  };
  expect(viewPatch.parse(unknown)).toEqual(unknown);

  const failing = {
    type: 'view.patch',
    subId: 'b1',
    rev: 3,
    view: {
      name: 'baseline',
      value: {
        standing: 'failing',
        checkedAt: 20,
        checkLabel: 'Unit tests',
        highlights: ['FAIL packages/contract/src/views.test.ts', 'Expected 1 to equal 2'],
        detail: 'vitest run exited with status 1',
      },
    },
  };
  expect(viewPatch.parse(failing)).toEqual(failing);

  const cleared = {
    type: 'view.patch',
    subId: 'b1',
    rev: 4,
    view: {
      name: 'baseline',
      value: { standing: 'passing', checkedAt: 30, checkLabel: null, highlights: [], detail: null },
    },
  };
  expect(viewPatch.parse(cleared)).toEqual(cleared);

  expect(RPC_CATALOG['pipeline.baseline'].output.safeParse({
    standing: 'failing',
    checkedAt: 20,
    highlights: [123],
  }).ok).toBe(false);

  expect(RPC_CATALOG['pipeline.baseline'].output.safeParse({
    standing: 'failing',
    checkedAt: 20,
    unknownField: true,
  }).ok).toBe(false);

  expect(Object.keys(RPC_CATALOG).length).toBe(120);
});
