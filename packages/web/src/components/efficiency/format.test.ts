import { expect, test } from 'vitest';
import { clockSpan, compactHours, costText, dollars, percent, routeOf, span } from './format';

test('dollars keeps a tenth of a cent under $1 and whole cents above', () => {
  expect([0, 0.0123, 0.9996, 1, 12.345].map(dollars)).toEqual(['$0.000', '$0.012', '$1.000', '$1.00', '$12.35']);
});

test('costText prices a known figure and reads No price, never $0.00, for an unpriced one', () => {
  expect([costText(0.25, 'estimated'), costText(0, 'unknown'), costText(null, 'estimated')]).toEqual(['$0.250', 'No price', 'No price']);
});

test('span picks ms, s or min, and a dash when unknown', () => {
  expect([null, 850, 12_345, 270_000].map(span)).toEqual(['—', '850 ms', '12.3 s', '4.5 min']);
});

test('percent rounds a rate to a whole percent, and a dash when unknown', () => {
  expect([null, 0, 0.666, 1].map(percent)).toEqual(['—', '0%', '67%', '100%']);
});

test('routeOf adds effort and speed only when set', () => {
  expect(routeOf({ runner: 'claude', model: 'opus', effort: null, speed: null })).toBe('claude/opus');
  expect(routeOf({ runner: 'codex', model: 'gpt', effort: 'high', speed: 'fast' })).toBe('codex/gpt@high:fast');
});

test('clockSpan and compactHours render editorial durations', () => {
  expect([null, 45_000, 220_000, 2_280_000, 8_040_000].map(clockSpan)).toEqual(['—', '45s', '3m 40s', '38m', '2h 14m']);
  expect([null, 45_000, 2_280_000, 33_840_000].map(compactHours)).toEqual(['—', '45s', '38m', '9.4h']);
});
