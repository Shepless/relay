import { normalizeTint, type RpcOutput } from '@relay-v3/contract';
import type { SQLOutputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';
import { slotOf } from './workflows';
import { flag } from './write';

/** Relay's own settings, the one typed object `global.settings.get` answers and `global.settings.set` changes. */
type Settings = RpcOutput<'global.settings.get'>['settings'];
type NotifyEvent = keyof NonNullable<Settings['notifyEvents']>;
type Theme = NonNullable<Settings['theme']>;
type Accent = NonNullable<Settings['accent']>;
type Slot = NonNullable<Settings['leadDefault']>;

/** Each notify event's column: a `Record`, so an event the contract adds does not compile until it has a column. */
const EVENT_COLUMN: Record<NotifyEvent, string> = {
  questions: 'notify_questions',
  failures: 'notify_failures',
  usageLimit: 'notify_usage_limit',
  releaseReady: 'notify_release_ready',
  milestoneReleased: 'notify_milestone_released',
  sliceCompleted: 'notify_slice_completed',
  updateAvailable: 'notify_update_available',
  previewFailed: 'notify_preview_failed',
  leadReplied: 'notify_lead_replied',
  highLoad: 'notify_high_load',
};

/** The settings row as its columns hold it. */
interface Stored {
  theme: Theme;
  accent: Accent;
  notify: boolean;
  notifyEvents: Record<NotifyEvent, boolean>;
  leadDefault: Slot | null;
  spillWatermarkPercent: number;
  governorReservedCores: number | null;
  governorTestSlots: number | null;
  governorCoresPerTest: number | null;
  updateConnectionId: string | null;
}

/** Each governor override's column: null in both lets the governor size it from the host. */
const GOVERNOR_COLUMN = {
  governorReservedCores: 'governor_reserved_cores',
  governorTestSlots: 'governor_test_slots',
  governorCoresPerTest: 'governor_cores_per_test',
} as const satisfies Partial<Record<keyof Settings, string>>;
type GovernorField = keyof typeof GOVERNOR_COLUMN;
const GOVERNOR_COLUMNS = Object.entries(GOVERNOR_COLUMN) as [GovernorField, string][];

const EVENT_COLUMNS = Object.entries(EVENT_COLUMN) as [NotifyEvent, string][];
const LEAD_COLUMNS = ['lead_default_runner', 'lead_default_model', 'lead_default_effort', 'lead_default_speed'];
const COLUMNS = ['theme', 'accent', 'notify', ...EVENT_COLUMNS.map(([, column]) => column), ...LEAD_COLUMNS, 'spill_watermark_percent', ...GOVERNOR_COLUMNS.map(([, column]) => column), 'update_connection_id'];
const SELECT_ROW = `SELECT ${COLUMNS.join(', ')} FROM settings WHERE id = 1`;
const UPDATE_ROW = `UPDATE settings SET ${COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = 1`;

/** The singleton `settings` row, read and changed as one typed object. */
export class SettingsStore {
  constructor(private readonly conn: SqlConnection) {}

  get(): Settings {
    return this.stored();
  }

  /**
   * Applies `changes`; a field left out is left as it is, and a `leadDefault`, governor override or update connection
   * of null clears it. An update connection that is not stored is refused by its foreign key.
   */
  set(changes: Settings): void {
    this.conn.transaction(() => {
      const next = merge(this.stored(), changes);
      const lead = next.leadDefault;
      this.conn.prepare(UPDATE_ROW).run(
        next.theme,
        next.accent,
        flag(next.notify),
        ...EVENT_COLUMNS.map(([event]) => flag(next.notifyEvents[event])),
        lead?.runner ?? null,
        lead?.model ?? null,
        lead?.effort ?? null,
        lead?.speed ?? null,
        next.spillWatermarkPercent,
        ...GOVERNOR_COLUMNS.map(([field]) => next[field]),
        next.updateConnectionId,
      );
      this.conn.changed('settings', 1);
    });
  }

  private stored(): Stored {
    const row = this.conn.prepare(SELECT_ROW).get();
    if (!row) throw new Error('global.db has no settings row: it was not migrated');
    return {
      theme: normalizeTint(row['theme']),
      accent: row['accent'] as Accent,
      notify: row['notify'] === 1,
      notifyEvents: mapValues(EVENT_COLUMN, (column) => row[column] === 1),
      leadDefault: leadDefault(row),
      spillWatermarkPercent: row['spill_watermark_percent'] as number,
      ...mapValues(GOVERNOR_COLUMN, (column) => row[column] as number | null),
      updateConnectionId: row['update_connection_id'] as string | null,
    };
  }
}

/** The Lead default the row holds; null when it holds none. */
function leadDefault(row: Record<string, SQLOutputValue>): Slot | null {
  const runner = row['lead_default_runner'] as Slot['runner'] | null;
  const model = row['lead_default_model'] as string | null;
  if (runner === null || model === null) return null;
  return slotOf(runner, model, row['lead_default_effort'] as NonNullable<Slot['effort']> | null, row['lead_default_speed'] as NonNullable<Slot['speed']> | null);
}

/** `record` with each value replaced by `map(value)`, keeping every key its type names. */
function mapValues<K extends string, V, W>(record: Record<K, V>, map: (value: V, key: K) => W): Record<K, W> {
  const mapped = {} as Record<K, W>;
  for (const key in record) mapped[key] = map(record[key], key);
  return mapped;
}

function merge(current: Stored, changes: Settings): Stored {
  return {
    theme: changes.theme ?? current.theme,
    accent: changes.accent ?? current.accent,
    notify: changes.notify ?? current.notify,
    notifyEvents: { ...current.notifyEvents, ...definedOnly(changes.notifyEvents) },
    leadDefault: changes.leadDefault === undefined ? current.leadDefault : changes.leadDefault,
    spillWatermarkPercent: changes.spillWatermarkPercent ?? current.spillWatermarkPercent,
    ...mapValues(GOVERNOR_COLUMN, (_, field) => (changes[field] === undefined ? current[field] : changes[field])),
    updateConnectionId: changes.updateConnectionId === undefined ? current.updateConnectionId : changes.updateConnectionId,
  };
}

/** The fields of `value` that are set, so a field given as `undefined` never overwrites a stored one. */
function definedOnly<K extends string, V>(value: Partial<Record<K, V | undefined>> | undefined): Partial<Record<K, V>> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, field]) => field !== undefined)) as Partial<Record<K, V>>;
}
