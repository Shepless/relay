// Check Health: right after a slice's check, the check runs recorded since the last look are folded into small per-suite
// and per-test-file histories, and the project's one active alert is raised or cleared for the Inbox to read.
// `efficiency.report` reads the same histories. All of it is kept in `standing_consents`. No model call, no polling.
import type { RpcOutput } from '@relay-v3/contract';
import { EfficiencyStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { addRun, checkHealthOf, failingTestFiles, HEALTH_WEEK_MS, type FlakeHistory, type SuiteHistory } from './advisor';

type CheckHealth = RpcOutput<'efficiency.report'>['checkHealth'];
type Outputs = Pick<BlobStore, 'read'>;

const SNOOZE_MS = 7 * 86_400_000;

// Leave room for the key and label within 4 KiB.
const INLINE_BYTES = 3_800;
/** Oversized alerts point to the same histories read by readCheckHealth. */
const ALERT_KEY = 'health:checks';
/** When the owner last put the alert off, epoch ms. */
const SNOOZED_KEY = 'health:checksSnoozedAt';
/** The last check run folded into the histories. */
const CURSOR_KEY = 'health:checksCursor';
/** One history each: a command in one folder on one processor grant, and a test file seen to flake this week. */
const SUITE_PREFIX = 'health:suite:';
const FLAKE_PREFIX = 'health:flake:';
/** Most rows of each kind; the suites run longest ago, and the files seen on fewest slices, go first. */
const MAX_SUITES = 200;
const MAX_FLAKES = 500;
/** Most slices counted against one file. */
const MAX_FLAKE_SLICES = 50;

const READ = 'SELECT value FROM standing_consents WHERE key = ?';
const READ_RANGE = 'SELECT key, value FROM standing_consents WHERE key >= ? AND key < ?';
const WRITE = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const CLEAR = 'DELETE FROM standing_consents WHERE key = ?';

const read = (conn: SqlConnection, key: string): string | undefined => (conn.prepare(READ).get(key) as { value: string } | undefined)?.value;
const keyOf = (prefix: string, ...parts: readonly (string | number | null)[]): string =>
  `${prefix}${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;

/** Every row under `prefix`, which ends in `:` (`;` is the character after it). */
function readRows<T>(conn: SqlConnection, prefix: string, separated?: Set<string>): Map<string, T> {
  const rows = conn.prepare(READ_RANGE).all(prefix, `${prefix.slice(0, -1)};`) as { key: string; value: string }[];
  const records = new Map(rows.map(({ key, value }) => [key, value]));
  const values = new Map<string, T>();
  for (const [key, value] of records) {
    if (key.includes(':part:')) continue;
    const record = JSON.parse(value) as T & { identityParts?: number };
    if (!record.identityParts) {
      values.set(key, record);
      continue;
    }
    separated?.add(key);
    const { identityParts, ...history } = record;
    const identity = Array.from({ length: identityParts }, (_, i) => {
      const part = records.get(partKey(key, i));
      if (part === undefined) throw new Error('Missing check history identity');
      return part;
    }).join('');
    values.set(key, { ...history, ...JSON.parse(identity) } as T);
  }
  return values;
}

const partKey = (key: string, i: number) => `${key}:part:${i}`;
type History = SuiteHistory | FlakeHistory;

/** A check run can be deleted with its slice. Keep oversized identities under the stable history
 * key so the anchor survives deletion and later samples need only update the small history. */
function encodeHistory(value: History) {
  const inline = JSON.stringify(value);
  if (Buffer.byteLength(inline) <= INLINE_BYTES) return { payload: inline, parts: [] };
  const { file, cwd, command, ...history } = value as Partial<FlakeHistory & SuiteHistory>;
  // A Unicode code point occupies at most four UTF-8 bytes.
  const parts = JSON.stringify({ file, cwd, command }).match(/.{1,950}/gsu)!;
  const payload = JSON.stringify({ ...history, identityParts: parts.length });
  if (Buffer.byteLength(payload) > INLINE_BYTES) throw new Error('Check history exceeds its byte budget');
  return { payload, parts };
}

function saveRows<T extends History>(conn: SqlConnection, label: string, before: ReadonlyMap<string, T>, after: ReadonlyMap<string, T>, now: number, separated: ReadonlySet<string>): void {
  const write = conn.prepare(WRITE);
  const clear = conn.prepare('DELETE FROM standing_consents WHERE key >= ? AND key < ?');
  for (const [key, value] of after) {
    const previous = before.get(key);
    if (previous === value) continue;
    const { payload, parts } = encodeHistory(value);
    const wasLarge = separated.has(key);
    if (wasLarge && !parts.length) clear.run(key, key + ';');
    if (!wasLarge) parts.forEach((part, i) => write.run(partKey(key, i), label, part, now));
    write.run(key, label, payload, now);
  }
  for (const key of before.keys()) if (!after.has(key)) clear.run(key, key + ';');
}

/** Check Health as of the last check a slice finished. */
export function readCheckHealth(conn: SqlConnection, now: number): CheckHealth {
  return checkHealthOf(readRows<SuiteHistory>(conn, SUITE_PREFIX).values(), readRows<FlakeHistory>(conn, FLAKE_PREFIX).values(), now);
}

/** Folds in the new check runs, then raises, refreshes or clears the alert. It never throws: a health read must not fail the check it follows. */
export function evaluateCheckHealth(conn: SqlConnection, blobs: Outputs, now: number): void {
  try {
    conn.transaction(() => {
      foldNewRuns(conn, blobs, now);
      keepAlert(conn, readCheckHealth(conn, now), now);
    });
  } catch (error) {
    console.error('relay-engine: could not evaluate check health:', error);
  }
}

function foldNewRuns(conn: SqlConnection, blobs: Outputs, now: number): void {
  const store = new EfficiencyStore(conn);
  const cursor = read(conn, CURSOR_KEY);
  const span = store.checkRunsSince(cursor === undefined ? null : Number(cursor));

  const separated = new Set<string>();
  const suites = readRows<SuiteHistory>(conn, SUITE_PREFIX, separated);
  const folded = new Map(suites);
  for (const run of store.healthRuns(span)) {
    const key = keyOf(SUITE_PREFIX, run.cwd, run.command, run.cpuBudget);
    folded.set(key, addRun(folded.get(key), run));
  }
  saveRows(conn, 'Check timing history', suites, new Map([...folded].sort(([, a], [, b]) => b.lastAt - a.lastAt).slice(0, MAX_SUITES)), now, separated);

  const flakes = readRows<FlakeHistory>(conn, FLAKE_PREFIX, separated);
  saveRows(conn, 'Flaky test history', flakes, withStrikes(flakes, store.unchangedRepairs(span, now - HEALTH_WEEK_MS), blobs, now), now, separated);
  conn.prepare(WRITE).run(CURSOR_KEY, 'Check health read up to', String(span.last), now);
}

/** This week's `flakes` with each unchanged repair counted once per slice against every test file its failure names. */
function withStrikes(
  flakes: ReadonlyMap<string, FlakeHistory>, repairs: ReturnType<EfficiencyStore['unchangedRepairs']>, blobs: Outputs, now: number,
): Map<string, FlakeHistory> {
  const next = new Map(flakes);
  for (const { cwd, workId, outputHash, createdAt } of repairs) {
    // Bound the size of all 50 slice keys even when a work ID is unusually long.
    const strike = /^[a-zA-Z0-9_-]{1,43}$/.test(workId) ? workId : '#' + createHash('sha256').update(workId).digest('base64url');
    for (const file of failingTestFiles(cwd, keptOutput(blobs, outputHash) ?? '')) {
      const key = keyOf(FLAKE_PREFIX, file);
      const slices = next.get(key)?.slices ?? {};
      next.set(key, { file, slices: { ...slices, [strike]: Math.max(slices[strike] ?? 0, createdAt) } });
    }
  }
  const strikes = ({ slices }: FlakeHistory): number => Object.keys(slices).length;
  const lastSeen = ({ slices }: FlakeHistory): number => Math.max(...Object.values(slices));
  return new Map([...next]
    .map(([key, flake]) => [key, thisWeek(flake, now)] as const)
    .filter(([, flake]) => strikes(flake) > 0)
    .sort(([, a], [, b]) => strikes(b) - strikes(a) || lastSeen(b) - lastSeen(a))
    .slice(0, MAX_FLAKES));
}

/** `flake` without the slices that last saw it over a week ago, the newest `MAX_FLAKE_SLICES` kept; itself when none goes. */
function thisWeek(flake: FlakeHistory, now: number): FlakeHistory {
  const seen = Object.entries(flake.slices);
  const kept = seen.filter(([, at]) => at >= now - HEALTH_WEEK_MS).sort(([, a], [, b]) => b - a).slice(0, MAX_FLAKE_SLICES);
  return kept.length === seen.length ? flake : { ...flake, slices: Object.fromEntries(kept) };
}

/** A check run's kept output; null when its blob is gone. */
export function keptOutput(blobs: Outputs, hash: string): string | null {
  try {
    return blobs.read(hash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function keepAlert(conn: SqlConnection, health: CheckHealth, now: number): void {
  const kept = read(conn, ALERT_KEY);
  const snoozedAt = read(conn, SNOOZED_KEY);
  const snoozed = snoozedAt !== undefined && now - Number(snoozedAt) < SNOOZE_MS;
  const found = health.waits.length + health.slowdowns.length + health.flakes.length > 0;
  if (!found || snoozed) {
    if (kept === undefined) return;
    conn.prepare(CLEAR).run(ALERT_KEY);
  } else {
    const raisedAt = kept === undefined ? now : (JSON.parse(kept) as { raisedAt: number }).raisedAt;
    const inline = JSON.stringify({ raisedAt, health });
    const value = Buffer.byteLength(inline) <= INLINE_BYTES ? inline
      : JSON.stringify({ raisedAt, healthRef: 'efficiency.report.checkHealth', digest: keyOf('', inline) });
    if (value === kept) return;
    conn.prepare(WRITE).run(ALERT_KEY, 'Check health alert', value, now);
  }
  conn.changed('standing_consents', ALERT_KEY);
}
