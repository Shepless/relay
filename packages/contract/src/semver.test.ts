import { expect, test } from 'vitest';
import { compareSemver, formatSemver, isNewerVersion, parseSemver } from './semver';

test('parseSemver reads v-prefixed and bare versions and rejects anything else', () => {
  expect(parseSemver('v3.20.1')).toEqual([3, 20, 1]);
  expect(parseSemver(' 3.20.1 ')).toEqual([3, 20, 1]);
  expect(parseSemver('3.20.1-rc.1')).toBeNull();
  expect(parseSemver('sha256:0123')).toBeNull();
  expect(parseSemver('3.20')).toBeNull();
});

test('compareSemver orders numerically and formatSemver round-trips', () => {
  expect(compareSemver([3, 9, 0], [3, 20, 0])).toBeLessThan(0);
  expect(compareSemver([3, 20, 1], [3, 20, 0])).toBeGreaterThan(0);
  expect(compareSemver([3, 20, 0], [3, 20, 0])).toBe(0);
  expect(formatSemver([3, 20, 0])).toBe('v3.20.0');
});

test('isNewerVersion is true only for a strictly newer semver, and defers to the digest otherwise', () => {
  expect(isNewerVersion('v3.21.0', '3.20.0', false)).toBe(true);
  expect(isNewerVersion('v3.19.0', '3.20.0', true)).toBe(false);
  expect(isNewerVersion('3.20.0', '3.20.0', true)).toBe(false);
  expect(isNewerVersion(null, '3.20.0', true)).toBe(true);
  expect(isNewerVersion('3.21.0', null, false)).toBe(false);
  expect(isNewerVersion('latest', '3.20.0', true)).toBe(true);
  expect(isNewerVersion('3.21.0', 'dev', false)).toBe(false);
});
