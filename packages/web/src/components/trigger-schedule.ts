import { nextCronRun, parseCron } from '@relay-v3/contract';

type Cadence = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

/**
 * A schedule as the builder edits it. Every field survives a change of cadence, so flipping between cadences never
 * loses a time or day the owner already set; `cadence` decides which of them the cron uses.
 */
export interface VisualSchedule {
  readonly cadence: Cadence;
  /** 0–59. */
  readonly minute: number;
  /** 0–23. */
  readonly hour: number;
  /** Weekly: 0–6, Sunday = 0. */
  readonly days: readonly number[];
  /** Monthly: 1–31. */
  readonly dayOfMonth: number;
  /** Custom: the raw 5-field expression. */
  readonly custom: string;
}

export const CADENCES: readonly { readonly value: Cadence; readonly label: string }[] = [
  { value: 'hourly', label: 'Hourly' }, { value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly' }, { value: 'monthly', label: 'Monthly' }, { value: 'custom', label: 'Custom' },
];

/** Monday first, as a week reads; `value` is the cron day-of-week (Sunday = 0). */
export const WEEKDAYS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' }, { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' }, { value: 0, label: 'Sun' },
];

const DEFAULTS = { minute: 0, hour: 9, days: [1], dayOfMonth: 1 } as const;

const two = (value: number): string => String(value).padStart(2, '0');

/** `text` as an integer in `min`–`max`, or null (so a pattern that does not fit falls back to Custom). */
function inRange(text: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

/** The weekdays of a `1,3,7` list (7 folded into Sunday, repeats dropped, ascending), or null when any is not a day. */
function parseDays(text: string): number[] | null {
  const days = text.split(',').map((day) => inRange(day, 0, 7));
  return days.every((day) => day !== null) ? [...new Set((days as number[]).map((day) => day % 7))].sort((a, b) => a - b) : null;
}

/** The day-of-month and day-of-week fields of a plain daily, weekly or monthly cron, as the schedule they mean. */
function parseDayFields(dom: string, dow: string): Pick<VisualSchedule, 'cadence' | 'days' | 'dayOfMonth'> | null {
  if (dom === '*' && dow === '*') return { cadence: 'daily', days: DEFAULTS.days, dayOfMonth: DEFAULTS.dayOfMonth };
  if (dom === '*') {
    const days = parseDays(dow);
    return days === null ? null : { cadence: 'weekly', days, dayOfMonth: DEFAULTS.dayOfMonth };
  }
  const dayOfMonth = inRange(dom, 1, 31);
  return dayOfMonth !== null && dow === '*' ? { cadence: 'monthly', days: DEFAULTS.days, dayOfMonth } : null;
}

type Pattern = Pick<VisualSchedule, 'cadence' | 'minute' | 'hour' | 'days' | 'dayOfMonth'>;

/** The schedule a plain hourly, daily, weekly or monthly cron means, or null for any other. */
function parsePattern(fields: readonly string[]): Pattern | null {
  const at = (index: number): string => fields[index] ?? '';
  const minute = inRange(at(0), 0, 59);
  if (minute === null || at(3) !== '*' || fields.length !== 5) return null;
  if (at(1) === '*') return at(2) === '*' && at(4) === '*' ? { ...DEFAULTS, cadence: 'hourly', minute } : null;
  const hour = inRange(at(1), 0, 23);
  const day = hour === null ? null : parseDayFields(at(2), at(4));
  return hour === null || day === null ? null : { ...DEFAULTS, ...day, minute, hour };
}

/** A cron as the builder shows it: a plain hourly, daily, weekly or monthly pattern, else `custom` holding it verbatim. */
export function cronToVisual(cron: string): VisualSchedule {
  return { ...DEFAULTS, cadence: 'custom', custom: cron, ...parsePattern(cron.trim().split(/\s+/)) };
}

/** The 5-field UTC cron of a schedule, or null while a weekly one has no day picked. */
export function visualToCron(schedule: VisualSchedule): string | null {
  const { minute, hour } = schedule;
  switch (schedule.cadence) {
    case 'hourly': return `${minute} * * * *`;
    case 'daily': return `${minute} ${hour} * * *`;
    case 'weekly': return schedule.days.length === 0 ? null : `${minute} ${hour} * * ${[...new Set(schedule.days)].sort((a, b) => a - b).join(',')}`;
    case 'monthly': return `${minute} ${hour} ${schedule.dayOfMonth} * *`;
    case 'custom': return schedule.custom.trim();
  }
}

/** A cron in words (`Every Mon, Wed at 09:00 UTC`); `Custom schedule` when it is no plain pattern. */
export function describeCron(cron: string): string {
  const schedule = cronToVisual(cron);
  const time = `${two(schedule.hour)}:${two(schedule.minute)} UTC`;
  switch (schedule.cadence) {
    case 'hourly': return `Every hour at minute ${two(schedule.minute)} UTC`;
    case 'daily': return `Every day at ${time}`;
    case 'weekly': return `Every ${WEEKDAYS.filter((day) => schedule.days.includes(day.value)).map((day) => day.label).join(', ')} at ${time}`;
    case 'monthly': return `Day ${schedule.dayOfMonth} of every month at ${time}`;
    case 'custom': return 'Custom schedule';
  }
}

/** `2026-12-11 09:00 UTC`: a cron's run time is always read in UTC, as the schedule is. */
export const utcText = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The next `count` UTC firings strictly after `afterMs`; none while the cron does not parse. */
export function nextCronRuns(cron: string, afterMs: number, count: number): number[] {
  const parsed = parseCron(cron);
  if (!parsed.ok) return [];
  const runs: number[] = [];
  for (let at = afterMs; runs.length < count; ) {
    at = nextCronRun(parsed.schedule, at);
    runs.push(at);
  }
  return runs;
}
