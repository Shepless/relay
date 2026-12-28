import { expect, test } from 'vitest';
import { bestCheckMachine, checkScore, expectedMs, MachineSpeedTracker, NEUTRAL_MS } from './machine-speed.js';

test('EWMA smooths, ignores short runs and caps outliers', () => {
  const t = new MachineSpeedTracker();
  t.record('p', 'local', 1_999);
  t.record('p', 'local', Number.NaN);
  expect(t.measured('p', 'local')).toBeUndefined();
  t.record('p', 'local', 10_000);
  expect(t.measured('p', 'local')).toBe(10_000);
  t.record('p', 'local', 20_000);
  expect(t.measured('p', 'local')).toBeCloseTo(13_000);
  t.record('p', 'local', 10_000_000); // capped to 3x EWMA = 39_000
  expect(t.measured('p', 'local')).toBeCloseTo(13_000 + 0.3 * 26_000);
  expect(t.measured('other', 'local')).toBeUndefined();
});

test('unmeasured machines use the project median, then a neutral value', () => {
  const t = new MachineSpeedTracker();
  const peers = ['local', 'a', 'b', 'new'];
  expect(expectedMs(t, 'p', 'new', peers)).toBe(NEUTRAL_MS);
  t.record('p', 'local', 10_000);
  t.record('p', 'a', 30_000);
  t.record('p', 'b', 20_000);
  expect(expectedMs(t, 'p', 'new', peers)).toBe(20_000);
  expect(bestCheckMachine(t, 'p', [{ machineKey: 'a', load: 0 }, { machineKey: 'b', load: 1 }, { machineKey: 'new', load: 0 }])).toBe('new');
  expect(bestCheckMachine(t, 'p', [{ machineKey: 'local', load: 0 }, { machineKey: 'new', load: 0 }])).toBe('local');
});

test('ranking prefers the faster idle machine and balances as it gets busy', () => {
  const t = new MachineSpeedTracker();
  t.record('p', 'fast', 10_000);
  t.record('p', 'slow', 20_000);
  const pick = (fast: number, slow: number) => bestCheckMachine(t, 'p', [{ machineKey: 'slow', load: slow }, { machineKey: 'fast', load: fast }]);
  expect(pick(0, 0)).toBe('fast');
  expect(pick(1, 0)).toBe('fast'); // 15_000 < 20_000
  expect(pick(3, 0)).toBe('slow'); // 25_000 > 20_000
  expect(checkScore(10_000, 1)).toBe(15_000);
  expect(bestCheckMachine(t, 'p', [])).toBeUndefined();
});

test('memory stays bounded, evicting the least recently updated entry', () => {
  const t = new MachineSpeedTracker(2);
  t.record('p', 'a', 5_000);
  t.record('p', 'b', 5_000);
  t.record('p', 'a', 5_000);
  t.record('p', 'c', 5_000);
  expect(t.size()).toBe(2);
  expect(t.measured('p', 'b')).toBeUndefined();
  expect(t.measured('p', 'a')).toBeDefined();
});
