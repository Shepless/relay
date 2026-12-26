// Check Health: read from records the engine already keeps, both for `efficiency.report` and right after a check, when
// the project's one active alert is kept in `standing_consents` for the Inbox to read. No model call, no polling.
import type { RpcOutput } from '@relay-v3/contract';
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';
import { checkHealthOf } from './advisor';

type CheckHealth = RpcOutput<'efficiency.report'>['checkHealth'];

const DAY_MS = 86_400_000;
const RUNS_WINDOW_MS = 30 * DAY_MS;
const REPAIRS_WINDOW_MS = 7 * DAY_MS;
const SNOOZE_MS = 7 * DAY_MS;

/** The active alert: `{ raisedAt, health }`, at most one row. */
const ALERT_KEY = 'health:checks';
/** When the owner last put the alert off, epoch ms. */
const SNOOZED_KEY = 'health:checksSnoozedAt';
const READ = 'SELECT value FROM standing_consents WHERE key = ?';
const WRITE = `INSERT INTO standing_consents (key, label, value, created_at) VALUES ('${ALERT_KEY}', 'Check health alert', ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const CLEAR = `DELETE FROM standing_consents WHERE key = '${ALERT_KEY}'`;

export function readCheckHealth(conn: SqlConnection, now: number): CheckHealth {
  const store = new EfficiencyStore(conn);
  const until = now + 1;
  return checkHealthOf(store.healthRuns({ since: now - RUNS_WINDOW_MS, until }), store.unchangedRepairs({ since: now - REPAIRS_WINDOW_MS, until }), now);
}

/** Raises, refreshes or clears the alert. It never throws: a health read must not fail the check it follows. */
export function evaluateCheckHealth(conn: SqlConnection, now: number): void {
  try {
    const health = readCheckHealth(conn, now);
    conn.transaction(() => keepAlert(conn, health, now));
  } catch (error) {
    console.error('relay-engine: could not evaluate check health:', error);
  }
}

function keepAlert(conn: SqlConnection, health: CheckHealth, now: number): void {
  const read = (key: string): string | undefined => (conn.prepare(READ).get(key) as { value: string } | undefined)?.value;
  const kept = read(ALERT_KEY);
  const snoozedAt = read(SNOOZED_KEY);
  const snoozed = snoozedAt !== undefined && now - Number(snoozedAt) < SNOOZE_MS;
  const found = health.waits.length + health.slowdowns.length + health.flakes.length > 0;
  if (!found || snoozed) {
    if (kept === undefined) return;
    conn.prepare(CLEAR).run();
  } else {
    const raisedAt = kept === undefined ? now : (JSON.parse(kept) as { raisedAt: number }).raisedAt;
    const value = JSON.stringify({ raisedAt, health });
    if (value === kept) return;
    conn.prepare(WRITE).run(value, now);
  }
  conn.changed('standing_consents', ALERT_KEY);
}
