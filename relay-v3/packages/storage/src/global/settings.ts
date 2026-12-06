import type { RpcOutput } from '@relay-v3/contract';
import type { SQLOutputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';
import { flag } from './write';

/** Relay's own settings, the one typed object `global.settings.get` answers and `global.settings.set` changes. */
type Settings = RpcOutput<'global.settings.get'>['settings'];
type NotifyEvent = keyof NonNullable<Settings['notifyEvents']>;
type Theme = NonNullable<Settings['theme']>;
type Effort = NonNullable<NonNullable<NonNullable<Settings['modelTiers']>['effort']>['fast']>;

const TIERS = ['fast', 'standard', 'deep'] as const;
type Tier = (typeof TIERS)[number];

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
};

/** The settings row as columns hold it; the model pools live in `model_pools`. */
interface Stored {
  theme: Theme;
  notify: boolean;
  notifyEvents: Record<NotifyEvent, boolean>;
  effort: Partial<Record<Tier, Effort>>;
}

const EVENT_COLUMNS = Object.entries(EVENT_COLUMN) as [NotifyEvent, string][];
const EFFORT_COLUMNS = TIERS.map((tier) => [tier, `effort_${tier}`] as const);
const COLUMNS = ['theme', 'notify', ...EVENT_COLUMNS.map(([, column]) => column), ...EFFORT_COLUMNS.map(([, column]) => column)];
const SELECT_ROW = `SELECT ${COLUMNS.join(', ')} FROM settings WHERE id = 1`;
const UPDATE_ROW = `UPDATE settings SET ${COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = 1`;

/** The singleton `settings` row with the `model_pools` it names, read and changed as one typed object. */
export class SettingsStore {
  constructor(private readonly conn: SqlConnection) {}

  get(): Settings {
    const { theme, notify, notifyEvents, effort } = this.stored();
    return { theme, notify, notifyEvents, modelTiers: { ...this.pools(), effort } };
  }

  /** Applies `changes`; a field left out is left as it is, and a tier pool given replaces that tier's pool. */
  set(changes: Settings): void {
    this.conn.transaction(() => {
      const next = merge(this.stored(), changes);
      this.conn.prepare(UPDATE_ROW).run(
        next.theme,
        flag(next.notify),
        ...EVENT_COLUMNS.map(([event]) => flag(next.notifyEvents[event])),
        ...EFFORT_COLUMNS.map(([tier]) => next.effort[tier] ?? null),
      );
      this.conn.changed('settings', 1);
      for (const tier of TIERS) {
        const pool = changes.modelTiers?.[tier];
        if (pool) this.replacePool(tier, pool);
      }
    });
  }

  private stored(): Stored {
    const row = this.conn.prepare(SELECT_ROW).get();
    if (!row) throw new Error('global.db has no settings row: it was not migrated');
    return {
      theme: row['theme'] as Theme,
      notify: row['notify'] === 1,
      notifyEvents: mapValues(EVENT_COLUMN, (column) => row[column] === 1),
      effort: Object.fromEntries(EFFORT_COLUMNS.flatMap(([tier, column]) => present(tier, row[column]))),
    };
  }

  private pools(): Record<Tier, string[]> {
    const pools: Record<Tier, string[]> = { fast: [], standard: [], deep: [] };
    const rows = this.conn.prepare('SELECT tier, entry FROM model_pools ORDER BY tier, position').all() as { tier: Tier; entry: string }[];
    for (const { tier, entry } of rows) pools[tier].push(entry);
    return pools;
  }

  private replacePool(tier: Tier, entries: readonly string[]): void {
    this.conn.prepare('DELETE FROM model_pools WHERE tier = ?').run(tier);
    const insert = this.conn.prepare('INSERT INTO model_pools (tier, position, entry) VALUES (?, ?, ?)');
    entries.forEach((entry, position) => insert.run(tier, position, entry));
    this.conn.changed('model_pools', tier);
  }
}

/** `record` with each value replaced by `map(value)`, keeping every key its type names. */
function mapValues<K extends string, V, W>(record: Record<K, V>, map: (value: V) => W): Record<K, W> {
  const mapped = {} as Record<K, W>;
  for (const key in record) mapped[key] = map(record[key]);
  return mapped;
}

/** `[[tier, effort]]` when the column holds an effort, else nothing. */
const present = (tier: Tier, value: SQLOutputValue | undefined): [Tier, Effort][] =>
  value === null || value === undefined ? [] : [[tier, value as Effort]];

function merge(current: Stored, changes: Settings): Stored {
  return {
    theme: changes.theme ?? current.theme,
    notify: changes.notify ?? current.notify,
    notifyEvents: { ...current.notifyEvents, ...definedOnly(changes.notifyEvents) },
    effort: { ...current.effort, ...definedOnly(changes.modelTiers?.effort) },
  };
}

/** The fields of `value` that are set, so a field given as `undefined` never overwrites a stored one. */
function definedOnly<K extends string, V>(value: Partial<Record<K, V | undefined>> | undefined): Partial<Record<K, V>> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, field]) => field !== undefined)) as Partial<Record<K, V>>;
}
