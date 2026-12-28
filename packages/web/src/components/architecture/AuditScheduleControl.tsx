// Picks when a project's Deep audit runs on its own; running one by hand is always possible.
import type { ArchitectureAuditSchedule } from '@relay-v3/contract';
import { Input, Select } from '../relay/Form';
import { utcText } from '../trigger-schedule';

type Event = Extract<ArchitectureAuditSchedule, { mode: 'event' }>['event'];
type Mode = ArchitectureAuditSchedule['mode'];

const MODES: readonly { readonly value: Mode; readonly label: string }[] = [
  { value: 'manual', label: 'Manual only' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'event', label: 'After an event' },
];
const EVENTS: readonly { readonly value: Event; readonly label: string; readonly summary: string }[] = [
  { value: 'release_shipped', label: 'After a release ships', summary: 'After each release' },
  { value: 'milestone_completed', label: 'After a milestone finishes', summary: 'After each milestone' },
  { value: 'after_merge', label: 'After a merge', summary: 'After merges' },
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const pad = (value: number): string => String(value).padStart(2, '0');
const clock = ({ hour, minute }: { readonly hour: number; readonly minute: number }): string => `${pad(hour)}:${pad(minute)}`;

/** The schedule in plain words, with the next run for a time-based one. */
export function scheduleText(schedule: ArchitectureAuditSchedule, nextRunAt: number | null): string {
  const next = nextRunAt === null ? '' : ` · next ${utcText(nextRunAt)}`;
  if (schedule.mode === 'manual') return 'Manual only';
  if (schedule.mode === 'daily') return `Daily at ${clock(schedule)} UTC${next}`;
  if (schedule.mode === 'weekly') return `Weekly on ${DAYS[schedule.dayOfWeek]} at ${clock(schedule)} UTC${next}`;
  return EVENTS.find((event) => event.value === schedule.event)?.summary ?? 'After an event';
}

const DEFAULTS: Record<Mode, ArchitectureAuditSchedule> = {
  manual: { mode: 'manual' },
  daily: { mode: 'daily', hour: 2, minute: 0 },
  weekly: { mode: 'weekly', dayOfWeek: 0, hour: 3, minute: 0 },
  event: { mode: 'event', event: 'after_merge' },
};

interface Props {
  readonly schedule: ArchitectureAuditSchedule;
  readonly onSave: (schedule: ArchitectureAuditSchedule) => void;
  readonly disabled: boolean;
}

function TimeInput({ schedule, disabled, onSave }: Props & { readonly schedule: Extract<ArchitectureAuditSchedule, { mode: 'daily' | 'weekly' }> }) {
  return (
    <Input
      // Uncontrolled so typing is not undone while the save is in flight; a saved change remounts it.
      key={clock(schedule)}
      type="time"
      size="sm"
      aria-label="Audit time (UTC)"
      defaultValue={clock(schedule)}
      disabled={disabled}
      className="w-28 tabular-nums"
      onChange={(event) => {
        const [hour, minute] = event.target.value.split(':').map(Number);
        if (hour !== undefined && minute !== undefined && !Number.isNaN(hour) && !Number.isNaN(minute)) onSave({ ...schedule, hour, minute });
      }}
    />
  );
}

export function AuditScheduleControl({ schedule, onSave, disabled }: Props) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Select
        aria-label="Deep audit schedule"
        size="sm"
        value={schedule.mode}
        options={MODES}
        disabled={disabled}
        onValueChange={(mode) => mode !== schedule.mode && onSave(DEFAULTS[mode as Mode])}
      />
      {schedule.mode === 'weekly' && (
        <Select
          aria-label="Audit day"
          size="sm"
          value={String(schedule.dayOfWeek)}
          options={DAYS.map((label, index) => ({ value: String(index), label }))}
          disabled={disabled}
          onValueChange={(day) => onSave({ ...schedule, dayOfWeek: Number(day) })}
        />
      )}
      {(schedule.mode === 'daily' || schedule.mode === 'weekly') && <TimeInput schedule={schedule} onSave={onSave} disabled={disabled} />}
      {schedule.mode === 'event' && (
        <Select
          aria-label="Audit event"
          size="sm"
          value={schedule.event}
          options={EVENTS}
          disabled={disabled}
          onValueChange={(event) => onSave({ mode: 'event', event: event as Event })}
        />
      )}
    </div>
  );
}
