import { nextCronRun, parseCron } from './cron';
import { discriminated, literal, number, object, oneOf, type Infer } from './schema';

export const AUDIT_EVENTS = ['release_shipped', 'milestone_completed', 'after_merge'] as const;

const hour = number({ integer: true, min: 0, max: 23 });
const minute = number({ integer: true, min: 0, max: 59 });
/** 0–6, Sunday = 0, as in cron. */
const dayOfWeek = number({ integer: true, min: 0, max: 6 });

/** When a project's Deep Architecture audit runs on its own. Time-based modes are UTC, like every Relay cron. */
export const architectureAuditScheduleSchema = discriminated(
  'mode',
  object({ mode: literal('manual') }),
  object({ mode: literal('daily'), hour, minute }),
  object({ mode: literal('weekly'), dayOfWeek, hour, minute }),
  object({ mode: literal('event'), event: oneOf(AUDIT_EVENTS) }),
);
export type ArchitectureAuditSchedule = Infer<typeof architectureAuditScheduleSchema>;

/** The cron expression of a time-based schedule, or null for manual and event schedules. */
export function scheduleToCron(schedule: ArchitectureAuditSchedule): string | null {
  if (schedule.mode === 'daily') return `${schedule.minute} ${schedule.hour} * * *`;
  if (schedule.mode === 'weekly') return `${schedule.minute} ${schedule.hour} * * ${schedule.dayOfWeek}`;
  return null;
}

/** Epoch ms of the first scheduled run strictly after `cursorMs`, or null when the schedule is not time-based. */
export function nextAuditRunAt(schedule: ArchitectureAuditSchedule, cursorMs: number): number | null {
  const expression = scheduleToCron(schedule);
  if (expression === null) return null;
  const parsed = parseCron(expression);
  return parsed.ok ? nextCronRun(parsed.schedule, cursorMs) : null;
}

/** The schedule a project that never chose one behaves as: the old daily refresh toggle (03:00 UTC) or manual. */
export function defaultScheduleForAutoRefresh(autoRefresh: boolean): ArchitectureAuditSchedule {
  return autoRefresh ? { mode: 'daily', hour: 3, minute: 0 } : { mode: 'manual' };
}
