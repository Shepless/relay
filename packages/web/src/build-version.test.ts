import { expect, test } from 'vitest';
import { bundleIsBehind } from './build-version';

test.each([
  ['3.61.0', 'v3.61.0', false],
  ['3.60.0', 'v3.61.0', true],
  ['3.61.0', '3.61.0', false],
  [null, 'v3.61.0', false],
  ['dev', 'v3.61.0', false],
  ['3.61.0', 'latest', false],
  ['3.62.0', 'v3.61.0', true],
])('bundle %s against host %s is behind: %s', (bundle, host, behind) => {
  expect(bundleIsBehind(bundle, host)).toBe(behind);
});
