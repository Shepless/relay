// node --test: heavy suites start first so worker cores finish together.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderTestSpecs } from './vitest-sequencer.mjs';

const spec = (path) => ({ moduleId: `/repo/${path}` });
const ids = (specs) => specs.map((s) => s.moduleId.replace('/repo/', ''));

test('known heavy files rank first in priority order, then the rest largest-first, with unknown sizes safe', () => {
  const sizes = { 'a.test.ts': 10, 'b.test.ts': 500, 'c.test.ts': 500 };
  const input = [
    spec('a.test.ts'),
    spec('packages/engine/src/pipeline/coordinator.test.ts'),
    spec('b.test.ts'),
    spec('packages/engine/src/architecture/service.test.ts'),
    spec('missing.test.ts'),
    spec('c.test.ts'),
  ];
  const ordered = orderTestSpecs(input, (path) => sizes[path.replace('/repo/', '')] ?? 0);
  assert.deepEqual(ids(ordered), [
    'packages/engine/src/architecture/service.test.ts',
    'packages/engine/src/pipeline/coordinator.test.ts',
    'b.test.ts',
    'c.test.ts',
    'a.test.ts',
    'missing.test.ts',
  ]);
  assert.deepEqual(ids(orderTestSpecs([spec('does/not/exist.test.ts')])), ['does/not/exist.test.ts']);
});
