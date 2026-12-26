import { INBOX_ALERT_KEYS, normalizeTint, type InboxAlertKey, type RpcOutput } from '@relay-v3/contract';
import type { SQLOutputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';
import { slotOf } from './workflows';
import { flag } from './write';

/** Relay's own settings, the one typed object `global.settings.get` answers and `global.settings.set` changes. */
type Settings = RpcOutput<'global.settings.get'>['settings'];
/** The switches with a column each; the Inbox's per-type ones share `notify_inbox_json`. */
type NotifyEvent = Exclude<keyof NonNullable<Settings['notifyEvents']>, InboxAlertKey>;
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
  notifyEvents: Record<NotifyEvent | InboxAlertKey, boolean>;
  leadDefault: Slot | null;
  architectureModel: Slot | null;
  architectureDeepModel: Slot | null;
  architectureReaderModel: Slot | null;
  spillWatermarkPercent: number;
  governorReservedCores: number | null;
  governorTestSlots: number | null;
  governorCoresPerTest: number | null;
  governorMaxParallelSlices: number | null;
  updateConnectionId: string | null;
}

/** Each governor override's column: null in both lets the governor size it from the host. */
const GOVERNOR_COLUMN = {
  governorReservedCores: 'governor_reserved_cores',
  governorTestSlots: 'governor_test_slots',
  governorCoresPerTest: 'governor_cores_per_test',
  governorMaxParallelSlices: 'governor_max_parallel_slices',
} as const satisfies Partial<Record<keyof Settings, string>>;
type GovernorField = keyof typeof GOVERNOR_COLUMN;
const GOVERNOR_COLUMNS = Object.entries(GOVERNOR_COLUMN) as [GovernorField, string][];

const EVENT_COLUMNS = Object.entries(EVENT_COLUMN) as [NotifyEvent, string][];
/** Each model setting's column prefix: it is held as `<prefix>_runner`, `_model`, `_effort` and `_speed`. */
const SLOT_PREFIX = {
  leadDefault: 'lead_default',
  architectureModel: 'architecture_model',
  architectureDeepModel: 'architecture_deep_model',
  architectureReaderModel: 'architecture_reader_model',
} as const satisfies Partial<Record<keyof Settings, string>>;
type SlotField = keyof typeof SLOT_PREFIX;
const SLOT_FIELDS = Object.keys(SLOT_PREFIX) as SlotField[];
const SLOT_COLUMNS = SLOT_FIELDS.flatMap((field) => ['runner', 'model', 'effort', 'speed'].map((part) => `${SLOT_PREFIX[field]}_${part}`));
const COLUMNS = ['theme', 'accent', 'notify', ...EVENT_COLUMNS.map(([, column]) => column), ...SLOT_COLUMNS, 'spill_watermark_percent', ...GOVERNOR_COLUMNS.map(([, column]) => column), 'update_connection_id', 'notify_inbox_json'];
const SELECT_ROW = `SELECT ${COLUMNS.join(', ')} FROM settings WHERE id = 1`;
const UPDATE_ROW = `UPDATE settings SET ${COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = 1`;

/** An Inbox switch the owner never touched is on for a High type and off for a Normal or Low one. */
const INBOX_DEFAULTS = Object.fromEntries(INBOX_ALERT_KEYS.map((key) => [key, key.startsWith('high')])) as Record<InboxAlertKey, boolean>;

/** The singleton `settings` row, read and changed as one typed object. */
export class SettingsStore {
  constructor(private readonly conn: SqlConnection) {}

  get(): Settings {
    return this.stored();
  }

  /**
   * Applies `changes`; a field left out is left as it is, and a model, governor override or update connection
   * of null clears it. An update connection that is not stored is refused by its foreign key.
   */
  set(changes: Settings): void {
    this.conn.transaction(() => {
      const next = merge(this.stored(), changes);
      // only what the owner has set is kept, so the rest keep following the defaults
      const inbox = { ...this.inboxChoices(), ...definedOnly(pickInbox(changes.notifyEvents)) };
      this.conn.prepare(UPDATE_ROW).run(
        next.theme,
        next.accent,
        flag(next.notify),
        ...EVENT_COLUMNS.map(([event]) => flag(next.notifyEvents[event])),
        ...SLOT_FIELDS.flatMap((field) => {
          const slot = next[field];
          return [slot?.runner ?? null, slot?.model ?? null, slot?.effort ?? null, slot?.speed ?? null];
        }),
        next.spillWatermarkPercent,
        ...GOVERNOR_COLUMNS.map(([field]) => next[field]),
        next.updateConnectionId,
        JSON.stringify(inbox),
      );
      this.conn.changed('settings', 1);
    });
  }

  private inboxChoices(): Partial<Record<InboxAlertKey, boolean>> {
    const row = this.conn.prepare('SELECT notify_inbox_json AS json FROM settings WHERE id = 1').get() as { json: string };
    return JSON.parse(row.json) as Partial<Record<InboxAlertKey, boolean>>;
  }

  private stored(): Stored {
    const row = this.conn.prepare(SELECT_ROW).get();
    if (!row) throw new Error('global.db has no settings row: it was not migrated');
    return {
      theme: normalizeTint(row['theme']),
      accent: row['accent'] as Accent,
      notify: row['notify'] === 1,
      notifyEvents: {
        ...mapValues(EVENT_COLUMN, (column) => row[column] === 1),
        ...INBOX_DEFAULTS,
        ...(JSON.parse(row['notify_inbox_json'] as string) as Partial<Record<InboxAlertKey, boolean>>),
      },
      ...mapValues(SLOT_PREFIX, (prefix) => storedSlot(row, prefix)),
      spillWatermarkPercent: row['spill_watermark_percent'] as number,
      ...mapValues(GOVERNOR_COLUMN, (column) => row[column] as number | null),
      updateConnectionId: row['update_connection_id'] as string | null,
    };
  }
}

/** The Inbox switches among `events`. */
function pickInbox(events: Settings['notifyEvents']): Partial<Record<InboxAlertKey, boolean | undefined>> {
  return Object.fromEntries(INBOX_ALERT_KEYS.map((key) => [key, events?.[key]]));
}

/** The model the row holds under `prefix`; null when it holds none. */
function storedSlot(row: Record<string, SQLOutputValue>, prefix: string): Slot | null {
  const runner = row[`${prefix}_runner`] as Slot['runner'] | null;
  const model = row[`${prefix}_model`] as string | null;
  if (runner === null || model === null) return null;
  return slotOf(runner, model, row[`${prefix}_effort`] as NonNullable<Slot['effort']> | null, row[`${prefix}_speed`] as NonNullable<Slot['speed']> | null);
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
    ...mapValues(SLOT_PREFIX, (_, field) => (changes[field] === undefined ? current[field] : changes[field])),
    spillWatermarkPercent: changes.spillWatermarkPercent ?? current.spillWatermarkPercent,
    ...mapValues(GOVERNOR_COLUMN, (_, field) => (changes[field] === undefined ? current[field] : changes[field])),
    updateConnectionId: changes.updateConnectionId === undefined ? current.updateConnectionId : changes.updateConnectionId,
  };
}

/** The fields of `value` that are set, so a field given as `undefined` never overwrites a stored one. */
function definedOnly<K extends string, V>(value: Partial<Record<K, V | undefined>> | undefined): Partial<Record<K, V>> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, field]) => field !== undefined)) as Partial<Record<K, V>>;
}
