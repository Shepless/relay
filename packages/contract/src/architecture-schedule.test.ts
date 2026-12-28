import { expect, test } from 'vitest';
import {
  AUDIT_EVENTS, architectureAuditScheduleSchema, defaultScheduleForAutoRefresh, nextAuditRunAt, scheduleToCron,
} from './index';

const parse = (value: unknown) => architectureAuditScheduleSchema.safeParse(value).ok;

test('the schedule accepts each mode and rejects out-of-range days, hours and minutes', () => {
  expect(parse({ mode: 'manual' })).toBe(true);
  expect(parse({ mode: 'daily', hour: 23, minute: 59 })).toBe(true);
  expect(parse({ mode: 'weekly', dayOfWeek: 6, hour: 0, minute: 0 })).toBe(true);
  for (const event of AUDIT_EVENTS) expect(parse({ mode: 'event', event })).toBe(true);
  for (const bad of [
    { mode: 'daily', hour: 24, minute: 0 }, { mode: 'daily', hour: 1, minute: 60 }, { mode: 'daily', hour: -1, minute: 0 },
    { mode: 'daily', hour: 1.5, minute: 0 }, { mode: 'weekly', dayOfWeek: 7, hour: 1, minute: 0 },
    { mode: 'event', event: 'nightly' }, { mode: 'hourly' },
  ]) expect(parse(bad)).toBe(false);
});

test('time-based schedules become cron and compute the exact next run; manual and event ones have none', () => {
  const daily = { mode: 'daily', hour: 9, minute: 30 } as const;
  const weekly = { mode: 'weekly', dayOfWeek: 1, hour: 6, minute: 5 } as const;
  expect(scheduleToCron(daily)).toBe('30 9 * * *');
  expect(scheduleToCron(weekly)).toBe('5 6 * * 1');
  const wed = Date.UTC(2026, 11, 30, 9, 30);
  expect(nextAuditRunAt(daily, Date.UTC(2026, 11, 30, 9, 0))).toBe(wed);
  expect(nextAuditRunAt(daily, wed)).toBe(Date.UTC(2026, 11, 31, 9, 30));
  expect(nextAuditRunAt(weekly, wed)).toBe(Date.UTC(2027, 0, 4, 6, 5));
  for (const none of [{ mode: 'manual' }, { mode: 'event', event: 'release_shipped' }] as const) {
    expect(scheduleToCron(none)).toBeNull();
    expect(nextAuditRunAt(none, wed)).toBeNull();
  }
});

test('the old auto-refresh toggle keeps its merge-triggered behaviour, or stays manual', () => {
  expect(defaultScheduleForAutoRefresh(true)).toEqual({ mode: 'event', event: 'after_merge' });
  expect(defaultScheduleForAutoRefresh(false)).toEqual({ mode: 'manual' });
});
