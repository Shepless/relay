/** A parsed 5-field UTC cron expression (`minute hour day-of-month month day-of-week`). Build one only through `parseCron`. */
export interface CronSchedule {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  /** 1–12. */
  readonly months: ReadonlySet<number>;
  /** 0–6, Sunday = 0 (`7` is folded into `0`). */
  readonly daysOfWeek: ReadonlySet<number>;
  /** The field started with `*`: POSIX only ORs day-of-month with day-of-week when both are restricted. */
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

const MINUTE_MS = 60_000;
/** Longest Gregorian gap between matching Feb 29 + weekday firings across a non-leap century is 40 years (e.g. 2088 → 2128). */
const SEARCH_HORIZON_YEARS = 41;
const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

class CronSyntaxError extends Error {}

function parseNumber(text: string, field: string): number {
  if (!/^\d+$/.test(text)) throw new CronSyntaxError(`${field}: "${text}" is not a number`);
  return Number(text);
}

/** One comma-separated item (`*`, `n`, `a-b`, any of them with `/step`) as an inclusive range and stride. */
function parseItem(item: string, field: string, min: number, max: number): { from: number; to: number; stride: number } {
  const [base = '', step, extra] = item.split('/');
  if (extra !== undefined) throw new CronSyntaxError(`${field}: "${item}" has more than one step`);
  const stride = step === undefined ? 1 : parseNumber(step, field);
  if (stride < 1) throw new CronSyntaxError(`${field}: step must be at least 1`);
  if (base === '*') return { from: min, to: max, stride };
  const [low = '', high, more] = base.split('-');
  if (more !== undefined) throw new CronSyntaxError(`${field}: "${base}" is not a valid range`);
  const from = parseNumber(low, field);
  // `n/step` runs from n to the field maximum; a bare `n` is just n.
  const to = high !== undefined ? parseNumber(high, field) : step !== undefined ? max : from;
  return { from, to, stride };
}

function parseField(text: string, field: string, min: number, max: number): ReadonlySet<number> {
  const values = new Set<number>();
  for (const item of text.split(',')) {
    const { from, to, stride } = parseItem(item, field, min, max);
    if (from < min || to > max) throw new CronSyntaxError(`${field}: "${item}" is outside ${min}-${max}`);
    if (from > to) throw new CronSyntaxError(`${field}: range "${item}" runs backwards`);
    for (let value = from; value <= to; value += stride) values.add(value);
  }
  return values;
}

/** Parses a 5-field UTC cron expression; the error text names the offending field. Rejects expressions that can never fire (e.g. `0 0 31 2 *`). */
export function parseCron(expression: string): { readonly ok: true; readonly schedule: CronSchedule } | { readonly ok: false; readonly error: string } {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return { ok: false, error: `expected 5 fields (minute hour day-of-month month day-of-week), got ${expression.trim() === '' ? 0 : fields.length}` };
  const [minute = '', hour = '', dom = '', month = '', dow = ''] = fields;
  try {
    const schedule: CronSchedule = {
      minutes: parseField(minute, 'minute', 0, 59),
      hours: parseField(hour, 'hour', 0, 23),
      daysOfMonth: parseField(dom, 'day-of-month', 1, 31),
      months: parseField(month, 'month', 1, 12),
      daysOfWeek: new Set([...parseField(dow, 'day-of-week', 0, 7)].map((day) => day % 7)),
      domWildcard: dom.startsWith('*'),
      dowWildcard: dow.startsWith('*'),
    };
    // With a wildcard day-of-week the day-of-month alone decides; with both restricted POSIX ORs them, so the weekday always fires.
    if (schedule.dowWildcard && ![...schedule.months].some((m) => [...schedule.daysOfMonth].some((d) => d <= (MAX_DAYS_IN_MONTH[m - 1] ?? 0)))) {
      return { ok: false, error: 'never fires: no selected month has a selected day-of-month' };
    }
    return { ok: true, schedule };
  } catch (error) {
    if (error instanceof CronSyntaxError) return { ok: false, error: error.message };
    throw error;
  }
}

export function isValidCron(expression: string): boolean {
  return parseCron(expression).ok;
}

function dayMatches(schedule: CronSchedule, dayOfMonth: number, dayOfWeek: number): boolean {
  const domHit = schedule.daysOfMonth.has(dayOfMonth);
  const dowHit = schedule.daysOfWeek.has(dayOfWeek);
  return !schedule.domWildcard && !schedule.dowWildcard ? domHit || dowHit : domHit && dowHit;
}

/** True when the UTC minute containing `epochMs` is one the schedule fires in. */
export function matchesCron(schedule: CronSchedule, epochMs: number): boolean {
  const at = new Date(epochMs);
  return (
    schedule.minutes.has(at.getUTCMinutes()) &&
    schedule.hours.has(at.getUTCHours()) &&
    schedule.months.has(at.getUTCMonth() + 1) &&
    dayMatches(schedule, at.getUTCDate(), at.getUTCDay())
  );
}

/** Minute-of-day of the first firing at or after `fromMinuteOfDay`, or null when the day has none left. */
function firstFiringFrom(schedule: CronSchedule, fromMinuteOfDay: number): number | null {
  const fromHour = Math.floor(fromMinuteOfDay / 60);
  for (let hour = fromHour; hour < 24; hour++) {
    if (!schedule.hours.has(hour)) continue;
    for (let minute = hour === fromHour ? fromMinuteOfDay % 60 : 0; minute < 60; minute++) {
      if (schedule.minutes.has(minute)) return hour * 60 + minute;
    }
  }
  return null;
}

/** Epoch ms of the first firing strictly after `afterMs` (UTC, whole minutes). Walks days, never minutes, so it stays well under 1 ms. */
export function nextCronRun(schedule: CronSchedule, afterMs: number): number {
  const start = new Date(Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  let day = start.getUTCDate();
  let fromMinuteOfDay = start.getUTCHours() * 60 + start.getUTCMinutes();
  const lastYear = year + SEARCH_HORIZON_YEARS;
  while (year <= lastYear) {
    if (schedule.months.has(month + 1)) {
      const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      for (; day <= daysInMonth; day++, fromMinuteOfDay = 0) {
        if (!dayMatches(schedule, day, new Date(Date.UTC(year, month, day)).getUTCDay())) continue;
        const firing = firstFiringFrom(schedule, fromMinuteOfDay);
        if (firing !== null) return Date.UTC(year, month, day, Math.floor(firing / 60), firing % 60);
      }
    }
    year += month === 11 ? 1 : 0;
    month = (month + 1) % 12;
    day = 1;
    fromMinuteOfDay = 0;
  }
  throw new Error('cron schedule has no firing within the search horizon');
}
