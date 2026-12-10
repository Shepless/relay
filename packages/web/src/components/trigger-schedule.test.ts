import { expect, test } from 'vitest';
import { cronToVisual, describeCron, nextCronRuns, visualToCron } from './trigger-schedule';

test.each([
  ['5 * * * *', 'hourly', 'Every hour at minute 05 UTC'],
  ['30 14 * * *', 'daily', 'Every day at 14:30 UTC'],
  ['0 9 * * 1,3', 'weekly', 'Every Mon, Wed at 09:00 UTC'],
  ['0 9 * * 0,1', 'weekly', 'Every Mon, Sun at 09:00 UTC'],
  ['15 6 20 * *', 'monthly', 'Day 20 of every month at 06:15 UTC'],
  ['*/5 * * * *', 'custom', 'Custom schedule'],
  ['0 9 * 6 1', 'custom', 'Custom schedule'],
  ['0 9 1-5 * *', 'custom', 'Custom schedule'],
  ['60 9 * * *', 'custom', 'Custom schedule'],
  ['', 'custom', 'Custom schedule'],
])('%j reads as %s and round-trips through the builder', (cron, cadence, words) => {
  const visual = cronToVisual(cron);
  expect(visual.cadence).toBe(cadence);
  expect(visualToCron(visual)).toBe(cron);
  expect(describeCron(cron)).toBe(words);
});

test('weekly folds 7 into Sunday, drops repeats and needs a day', () => {
  expect(cronToVisual('0 9 * * 7,1,1')).toMatchObject({ cadence: 'weekly', days: [0, 1] });
  expect(visualToCron(cronToVisual('0 9 * * 7,1,1'))).toBe('0 9 * * 0,1');
  expect(visualToCron({ ...cronToVisual('0 9 * * 1'), days: [] })).toBeNull();
});

test('changing the cadence keeps the time and days already set, and Custom trims its expression', () => {
  const weekly = cronToVisual('45 18 * * 5');
  expect(visualToCron({ ...weekly, cadence: 'daily' })).toBe('45 18 * * *');
  expect(visualToCron({ ...weekly, cadence: 'monthly' })).toBe('45 18 1 * *');
  expect(visualToCron({ ...weekly, cadence: 'custom', custom: '  */10 * * * * ' })).toBe('*/10 * * * *');
});

test('nextCronRuns lists the next firings in UTC, and none for a cron that does not parse', () => {
  const from = Date.UTC(2026, 11, 10, 1, 0); // Thursday
  expect(nextCronRuns('0 9 * * 1', from, 3).map((at) => new Date(at).toISOString())).toEqual(['2026-12-14T09:00:00.000Z', '2026-12-21T09:00:00.000Z', '2026-12-28T09:00:00.000Z']);
  expect(nextCronRuns('61 * * * *', from, 3)).toEqual([]);
});
