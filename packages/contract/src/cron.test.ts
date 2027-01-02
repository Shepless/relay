import { expect, expectTypeOf, test } from 'vitest';
import { isId, isValidCron, matchesCron, nextCronRun, parseCron, type CronSchedule, type TriggerId } from './index';

const schedule = (expression: string): CronSchedule => {
  const parsed = parseCron(expression);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.schedule;
};
const at = (iso: string): number => Date.parse(iso);
const next = (expression: string, after: string): string => new Date(nextCronRun(schedule(expression), at(after))).toISOString();

test('parseCron accepts wildcards, steps, ranges, lists and folds 7 into Sunday', () => {
  const parsed = schedule('*/20 8-10,22 1,15 */6 7');
  expect([...parsed.minutes]).toEqual([0, 20, 40]);
  expect([...parsed.hours]).toEqual([8, 9, 10, 22]);
  expect([...parsed.daysOfMonth]).toEqual([1, 15]);
  expect([...parsed.months]).toEqual([1, 7]);
  expect([...parsed.daysOfWeek]).toEqual([0]);
  expect([...schedule('5/25 0 1 1 5-7').minutes]).toEqual([5, 30, 55]);
  expect([...schedule('0 0 * * 5-7').daysOfWeek].sort()).toEqual([0, 5, 6]);
  expect(isValidCron('  0 0 29 2 *  ')).toBe(true);
});

test('parseCron rejects malformed expressions and dates that never occur, naming the problem', () => {
  const cases: readonly [string, string][] = [
    ['', 'got 0'],
    ['* * * *', 'expected 5 fields'],
    ['* * * * * *', 'expected 5 fields'],
    ['60 * * * *', 'minute: "60" is outside 0-59'],
    ['* 24 * * *', 'hour: "24"'],
    ['* * 0 * *', 'day-of-month: "0"'],
    ['* * * 13 *', 'month: "13"'],
    ['* * * * 8', 'day-of-week: "8"'],
    ['*/0 * * * *', 'step must be at least 1'],
    ['*/2/3 * * * *', 'more than one step'],
    ['10-5 * * * *', 'runs backwards'],
    ['1-2-3 * * * *', 'not a valid range'],
    ['a * * * *', '"a" is not a number'],
    ['1,,2 * * * *', 'minute: "" is not a number'],
    ['0 0 31 2 *', 'never fires'],
    ['0 0 31 2,4,6,9,11 *', 'never fires'],
  ];
  for (const [expression, message] of cases) {
    const result = parseCron(expression);
    expect(result.ok, expression).toBe(false);
    expect(result.ok ? '' : result.error, expression).toContain(message);
  }
  expect(isValidCron('0 0 31 2 *')).toBe(false);
  // Feb 31 is unreachable by date, but POSIX ORs a restricted weekday with it, so it still fires.
  expect(isValidCron('0 0 31 2 1')).toBe(true);
});

test('day-of-month and day-of-week are ORed only when both are restricted', () => {
  // 2026-12-01 is a Tuesday.
  const either = schedule('0 0 1 * 1');
  expect(matchesCron(either, at('2026-12-01T00:00:00Z'))).toBe(true);
  expect(matchesCron(either, at('2026-12-07T00:00:00Z'))).toBe(true);
  expect(matchesCron(either, at('2026-12-08T00:00:00Z'))).toBe(false);
  const both = schedule('0 0 */2 * 1');
  expect(matchesCron(both, at('2026-12-07T00:00:00Z'))).toBe(true);
  expect(matchesCron(both, at('2026-12-14T00:00:00Z'))).toBe(false);
});

test('matchesCron checks the UTC minute and ignores seconds', () => {
  const every = schedule('30 14 * * *');
  expect(matchesCron(every, at('2026-12-10T14:30:59.999Z'))).toBe(true);
  expect(matchesCron(every, at('2026-12-10T14:31:00Z'))).toBe(false);
  expect(matchesCron(every, at('2026-12-10T15:30:00Z'))).toBe(false);
});

test('nextCronRun is strictly after the given instant and rolls over minute, hour, month and year', () => {
  expect(next('* * * * *', '2026-12-10T10:00:00.000Z')).toBe('2026-12-10T10:01:00.000Z');
  expect(next('*/15 * * * *', '2026-12-10T10:14:59.999Z')).toBe('2026-12-10T10:15:00.000Z');
  expect(next('0 9 * * *', '2026-12-10T09:00:00Z')).toBe('2026-12-11T09:00:00.000Z');
  expect(next('0 0 1 * *', '2026-12-10T10:00:00Z')).toBe('2027-01-01T00:00:00.000Z');
  expect(next('59 23 31 12 *', '2026-12-31T23:59:00Z')).toBe('2027-12-31T23:59:00.000Z');
  expect(next('0 0 31 * *', '2026-01-31T00:00:00Z')).toBe('2026-03-31T00:00:00.000Z');
  expect(next('0 12 * 6 1', '2026-12-10T00:00:00Z')).toBe('2027-06-07T12:00:00.000Z');
});

test('nextCronRun finds leap days, including across the non-leap 2100 and stepped-wildcard gaps up to 40 years', () => {
  expect(next('0 0 29 2 *', '2026-03-01T00:00:00Z')).toBe('2028-02-29T00:00:00.000Z');
  expect(next('0 0 29 2 *', '2096-03-01T00:00:00Z')).toBe('2104-02-29T00:00:00.000Z');
  expect(next('30 6 28 2 *', '2027-12-01T00:00:00Z')).toBe('2028-02-28T06:30:00.000Z');
  expect(next('0 0 29 2 */2', '2032-03-01T00:00:00Z')).toBe('2048-02-29T00:00:00.000Z');
  expect(next('0 0 29 2 */7', '2088-03-01T00:00:00Z')).toBe('2128-02-29T00:00:00.000Z');
  expect(next('0 0 */30 2 1', '2027-02-02T00:00:00Z')).toBe('2038-02-01T00:00:00.000Z');
  expect(next('0 0 29 2 *', '2028-02-28T23:59:59Z')).toBe('2028-02-29T00:00:00.000Z');
});

test('nextCronRun stays under 1 ms of CPU for the worst-case 40-year search', () => {
  const worst = schedule('0 0 29 2 */7');
  const from = at('2088-03-01T00:00:00Z');
  nextCronRun(worst, from);
  // CPU time, so waiting for a busy host's cores is not counted; the cheapest batch, so a collector pause is not either.
  const batchMs = Array.from({ length: 5 }, () => {
    const started = process.cpuUsage();
    for (let i = 0; i < 20; i++) nextCronRun(worst, from);
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1000;
  });
  expect(Math.min(...batchMs) / 20).toBeLessThan(1);
});

test('isId validates a trigger id as a canonical lowercase UUID and narrows it to TriggerId', () => {
  const raw: string = '3ee14b36-3683-4423-9eec-5da906c85dea';
  expect(isId('trigger', raw)).toBe(true);
  if (isId('trigger', raw)) expectTypeOf(raw).toEqualTypeOf<TriggerId>();
  expect(isId('trigger', '3EE14B36-3683-4423-9EEC-5DA906C85DEA')).toBe(false);
  expect(isId('trigger', 'trg_1')).toBe(false);
});
