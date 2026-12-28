// Check Health: right after a slice's check, the check runs recorded since the last look are folded into small per-suite
// and per-test-file histories, and the project's one active alert is raised or cleared for the Inbox to read.
// `efficiency.report` reads the same histories. All of it is kept in `standing_consents`. No model call, no polling.
import type { RpcOutput } from '@relay-v3/contract';
import { EfficiencyStore, sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import {
  addRun, checkFindingsOf, checkHealthOf, failingTestFiles, FLAKY_SLICES, HEALTH_WEEK_MS, listedFindings, unclearedSuites,
  type CheckFindings, type FlakeHistory, type Kept, type MachineHistory, type OpenName, type SuiteHistory,
} from './advisor';

type CheckHealth = RpcOutput<'efficiency.report'>['checkHealth'];
type Outputs = Pick<BlobStore, 'read' | 'put'>;

/** A dismissed slowdown is raised again once it takes this much longer than when dismissed: the share, or the time. */
const WORSE_BY = 1.25;
const WORSE_MS = 30_000;

/** Most bytes the alert is kept whole in, leaving room for its key and label within 4 KiB. */
const INLINE_BYTES = 3_800;
/** A longer folder and command, or file path, goes to a blob; under it, a full history stays within 4 KiB. */
const INLINE_NAME_BYTES = 512;
/** The raised alert, without the dismissed findings. An oversized one names the report instead, which lists those too. */
const CHECK_ALERT_KEY = 'health:checks';
/** The last check run folded into the histories. */
const CURSOR_KEY = 'health:checksCursor';
/** One history each: a command in one folder on one processor grant, and a test file seen to flake this week. */
const SUITE_PREFIX = 'health:suite:';
const FLAKE_PREFIX = 'health:flake:';
/** One history for each worker machine whose failed checks this computer overruled. */
const MACHINE_PREFIX = 'health:machine:';
/** One row for each finding the owner dismissed, under its signal. */
const DISMISSED_PREFIX = 'health:dismissed:';
/** Where older versions kept the seven-day mute; nothing reads it, so a saved one is removed. */
const OLD_SNOOZE_KEY = 'health:checksSnoozedAt';
/** Most rows of each kind; the suites run longest ago, and the files seen on fewest slices, go first. */
const MAX_SUITES = 200;
const MAX_FLAKES = 500;
const MAX_MACHINES = 100;
/** Most slices counted against one file. */
const MAX_FLAKE_SLICES = 50;

const READ = 'SELECT value FROM standing_consents WHERE key = ?';
const READ_RANGE = 'SELECT key, value, blob_hash AS blob FROM standing_consents WHERE key >= ? AND key < ?';
const WRITE = `INSERT INTO standing_consents (key, label, value, created_at, blob_hash) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, blob_hash = excluded.blob_hash`;
const CLEAR = 'DELETE FROM standing_consents WHERE key = ?';

const read = (conn: SqlConnection, key: string): string | undefined => (conn.prepare(READ).get(key) as { value: string } | undefined)?.value;
const keyOf = (prefix: string, ...parts: readonly (string | number | null)[]): string =>
  `${prefix}${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;

type History = SuiteHistory | FlakeHistory | MachineHistory;

/** What the owner saw of a finding when dismissing it; only a slowdown keeps its times. */
interface Dismissal {
  readonly dismissedAt: number;
  readonly baselineMs?: number;
  readonly recentMs?: number;
}

/** A finding and the history it came from have one identity, so either names its dismissal. */
const dismissalKey = (signal: keyof CheckFindings, { identity }: { readonly identity: object }): string =>
  keyOf(`${DISMISSED_PREFIX}${signal}:`, JSON.stringify(identity));
/** A slowdown is dismissed on its own processor grant: times on different grants never compare. */
const slowdownKey = ({ identity, cpuBudget }: Pick<SuiteHistory, 'identity' | 'cpuBudget'>): string =>
  dismissalKey('slowdowns', { identity: { identity, cpuBudget } });

/** The rows under `prefix`, which ends in `:` (`;` is the character after it). */
const rangeOf = (conn: Pick<SqlConnection, 'prepare'>, prefix: string) =>
  conn.prepare(READ_RANGE).all(prefix, `${prefix.slice(0, -1)};`) as { key: string; value: string; blob: string | null }[];

const readDismissals = (conn: Pick<SqlConnection, 'prepare'>): Map<string, Dismissal> =>
  new Map(rangeOf(conn, DISMISSED_PREFIX).map(({ key, value }) => [key, JSON.parse(value) as Dismissal]));

/** Every history under `prefix`, its long name left in its blob. */
function readRows<T extends History>(conn: Pick<SqlConnection, 'prepare'>, prefix: string): Map<string, T> {
  return new Map(rangeOf(conn, prefix).map(({ key, value, blob }) => {
    const history = JSON.parse(value) as T;
    return [key, blob === null ? history : { ...history, identity: { blob } }];
  }));
}

/** Moves each long name still held whole into a blob, which the row's `blob_hash` then keeps from the sweep. */
function withKeptNames<T extends History>(blobs: Outputs, histories: ReadonlyMap<string, T>): Map<string, T> {
  return new Map([...histories].map(([key, history]) => {
    const name = JSON.stringify(history.identity);
    if ('blob' in history.identity || Buffer.byteLength(name) <= INLINE_NAME_BYTES) return [key, history];
    return [key, { ...history, identity: { blob: blobs.put(name).hash } }];
  }));
}

const blobOf = ({ identity }: History): string | null => ('blob' in identity ? identity.blob : null);

const nameIn = (blobs: Pick<BlobStore, 'read'> | undefined): OpenName => <T extends object>(identity: Kept<T>): T | null => {
  if (!('blob' in identity)) return identity;
  if (!blobs) throw new Error('this engine keeps no blobs');
  const name = keptOutput(blobs, identity.blob);
  return name === null ? null : JSON.parse(name) as T;
};

/** One kind's histories as they are kept and as the new runs leave them. */
interface Folded<T extends History> {
  readonly label: string;
  readonly before: ReadonlyMap<string, T>;
  readonly after: ReadonlyMap<string, T>;
}

function saveRows(conn: SqlConnection, { label, before, after }: Folded<History>, now: number): void {
  const write = conn.prepare(WRITE);
  for (const [key, history] of after) {
    if (before.get(key) === history) continue;
    const blob = blobOf(history);
    // The column alone names the blob.
    write.run(key, label, JSON.stringify(blob === null ? history : { ...history, identity: undefined }), now, blob);
  }
  const clear = conn.prepare(CLEAR);
  for (const key of before.keys()) if (!after.has(key)) clear.run(key);
}

/** The blobs named on only one side of the fold: dropped if it commits, and never referenced if it does not. */
function changedBlobs({ before, after }: Folded<History>): string[] {
  const names = (from: ReadonlyMap<string, History>, other: ReadonlyMap<string, History>) =>
    [...from].flatMap(([key, history]) => (other.has(key) ? [] : blobOf(history) ?? []));
  return [...names(before, after), ...names(after, before)];
}

export const hasCheckAlert = (conn: Pick<SqlConnection, 'prepare'>): boolean => conn.prepare(READ).get(CHECK_ALERT_KEY) !== undefined;

/**
 * The findings the owner has not dismissed. A wait stays quiet while it lasts, a slowdown until it gets materially
 * worse, and a flaky file until it flakes on `FLAKY_SLICES` slices after the dismissal.
 */
function undismissed(
  suites: Iterable<SuiteHistory>, flakes: Iterable<FlakeHistory>, machines: Iterable<MachineHistory>,
  dismissals: ReadonlyMap<string, Dismissal>, now: number,
): CheckFindings {
  const struckAnew = <T extends FlakeHistory | MachineHistory>(signal: 'flakes' | 'machines', histories: Iterable<T>) =>
    [...histories].filter((history) => {
      const since = dismissals.get(dismissalKey(signal, history))?.dismissedAt;
      return since === undefined || Object.values(history.slices).filter((at) => at > since).length >= FLAKY_SLICES;
    });
  const found = checkFindingsOf(suites, struckAnew('flakes', flakes), now, struckAnew('machines', machines));
  return {
    waits: found.waits.filter((wait) => !dismissals.has(dismissalKey('waits', wait))),
    slowdowns: found.slowdowns.filter((slow) => {
      const seen = dismissals.get(slowdownKey(slow))?.recentMs;
      return seen === undefined || slow.recentMs >= seen * WORSE_BY || slow.recentMs - seen >= WORSE_MS;
    }),
    flakes: found.flakes,
    machines: found.machines,
  };
}

const keptFindings = (conn: Pick<SqlConnection, 'prepare'>, now: number): CheckFindings =>
  undismissed(
    readRows<SuiteHistory>(conn, SUITE_PREFIX).values(), readRows<FlakeHistory>(conn, FLAKE_PREFIX).values(),
    readRows<MachineHistory>(conn, MACHINE_PREFIX).values(), readDismissals(conn), now,
  );

/**
 * "Not now": remembers exactly the findings the alert shows and takes it down. A command shown as slower is remembered
 * on each grant that would alert, not only the worst one listed. Call inside a transaction.
 */
export function dismissCheckAlert(conn: Pick<SqlConnection, 'prepare' | 'changed'>, now: number): void {
  const findings = keptFindings(conn, now);
  const { waits, slowdowns, flakes, machines } = listedFindings(findings);
  const slower = new Set(slowdowns.map(({ identity }) => JSON.stringify(identity)));
  const write = conn.prepare(WRITE);
  const remember = (key: string, seen: Omit<Dismissal, 'dismissedAt'> = {}) =>
    write.run(key, 'Check health finding dismissed', JSON.stringify({ dismissedAt: now, ...seen }), now, null);
  for (const wait of waits) remember(dismissalKey('waits', wait));
  for (const slow of findings.slowdowns) {
    if (slower.has(JSON.stringify(slow.identity))) remember(slowdownKey(slow), { baselineMs: slow.baselineMs, recentMs: slow.recentMs });
  }
  for (const flake of flakes) remember(dismissalKey('flakes', flake));
  for (const machine of machines) remember(dismissalKey('machines', machine));
  conn.prepare(CLEAR).run(CHECK_ALERT_KEY);
  conn.changed('standing_consents', CHECK_ALERT_KEY);
}

/**
 * Forgets a wait or slowdown once its runs show it has cleared, so its return is new, or its history is gone; one with
 * too few runs to tell stays dismissed. A flaky file's or machine's dismissal goes once every strike from before it is over a week old.
 */
function forgetDismissals(conn: SqlConnection, suites: Iterable<SuiteHistory>, now: number): void {
  const { waits, slowdowns } = unclearedSuites(suites, now);
  const lasting = new Set([
    ...waits.map((wait) => dismissalKey('waits', wait)), ...slowdowns.map(slowdownKey),
  ]);
  const clear = conn.prepare(CLEAR);
  for (const [key, { dismissedAt }] of readDismissals(conn)) {
    const struck = key.startsWith(`${DISMISSED_PREFIX}flakes:`) || key.startsWith(`${DISMISSED_PREFIX}machines:`);
    const over = struck ? dismissedAt < now - HEALTH_WEEK_MS : !lasting.has(key);
    if (over) clear.run(key);
  }
}

/** What the alert is about: Check Health without the findings the owner dismissed. */
export function readAlertHealth(conn: SqlConnection, blobs: Pick<BlobStore, 'read'> | undefined, now: number): CheckHealth {
  return checkHealthOf(keptFindings(conn, now), nameIn(blobs));
}

/** Check Health as of the last check a slice finished. */
export function readCheckHealth(conn: SqlConnection, blobs: Pick<BlobStore, 'read'> | undefined, now: number): CheckHealth {
  const findings = checkFindingsOf(
    readRows<SuiteHistory>(conn, SUITE_PREFIX).values(), readRows<FlakeHistory>(conn, FLAKE_PREFIX).values(), now,
    readRows<MachineHistory>(conn, MACHINE_PREFIX).values(),
  );
  return checkHealthOf(findings, nameIn(blobs));
}

/**
 * Folds in the new check runs, then raises, refreshes or clears the alert. Everything is read, and every blob written,
 * before the transaction, which only writes rows: the call is synchronous, so nothing on this one writer comes between.
 * It never throws: a health read must not fail the check it follows.
 */
export function evaluateCheckHealth(conn: SqlConnection, blobs: BlobStore, now: number): void {
  try {
    const { suites, flakes, machines, last } = foldNewRuns(conn, blobs, now);
    try {
      const findings = undismissed(suites.after.values(), flakes.after.values(), machines.after.values(), readDismissals(conn), now);
      const health = checkHealthOf(findings, nameIn(blobs));
      conn.transaction(() => {
        saveRows(conn, suites, now);
        saveRows(conn, flakes, now);
        saveRows(conn, machines, now);
        conn.prepare(WRITE).run(CURSOR_KEY, 'Check health read up to', String(last), now, null);
        conn.prepare(CLEAR).run(OLD_SNOOZE_KEY);
        forgetDismissals(conn, suites.after.values(), now);
        keepAlert(conn, health, now);
      });
    } finally {
      sweepOrphanBlobs(conn, blobs, [...changedBlobs(suites), ...changedBlobs(flakes), ...changedBlobs(machines)]);
    }
  } catch (error) {
    console.error('relay-engine: could not evaluate check health:', error);
  }
}

function foldNewRuns(conn: SqlConnection, blobs: Outputs, now: number): { suites: Folded<SuiteHistory>; flakes: Folded<FlakeHistory>; machines: Folded<MachineHistory>; last: number } {
  const store = new EfficiencyStore(conn);
  const cursor = read(conn, CURSOR_KEY);
  const span = store.checkRunsSince(cursor === undefined ? null : Number(cursor));

  const suites = readRows<SuiteHistory>(conn, SUITE_PREFIX);
  const folded = new Map(suites);
  for (const run of store.healthRuns(span)) {
    const key = keyOf(SUITE_PREFIX, run.cwd, run.command, run.cpuBudget);
    folded.set(key, addRun(folded.get(key), run));
  }
  const newest = new Map([...folded].sort(([, a], [, b]) => b.lastAt - a.lastAt).slice(0, MAX_SUITES));

  const flakes = readRows<FlakeHistory>(conn, FLAKE_PREFIX);
  const struck = withStrikes(flakes, store.unchangedRepairs(span, now - HEALTH_WEEK_MS), blobs, now);
  const machines = readRows<MachineHistory>(conn, MACHINE_PREFIX);
  return {
    suites: { label: 'Check timing history', before: suites, after: withKeptNames(blobs, newest) },
    flakes: { label: 'Flaky test history', before: flakes, after: withKeptNames(blobs, struck) },
    machines: { label: 'Unreliable machine history', before: machines, after: withMachineStrikes(machines, store.overruledRuns(span), now) },
    last: span.last,
  };
}

/** This week's `flakes` with each unchanged repair counted once per slice against every test file its failure names. */
function withStrikes(
  flakes: ReadonlyMap<string, FlakeHistory>, repairs: ReturnType<EfficiencyStore['unchangedRepairs']>, blobs: Outputs, now: number,
): Map<string, FlakeHistory> {
  const next = new Map(flakes);
  for (const { cwd, workId, outputHash, createdAt } of repairs) {
    const strike = sliceKey(workId);
    for (const file of failingTestFiles(cwd, keptOutput(blobs, outputHash) ?? '')) {
      const key = keyOf(FLAKE_PREFIX, file);
      const { identity, slices } = next.get(key) ?? { identity: { file }, slices: {} as FlakeHistory['slices'] };
      next.set(key, { identity, slices: { ...slices, [strike]: Math.max(slices[strike] ?? 0, createdAt) } });
    }
  }
  return strongest(next, now, MAX_FLAKES);
}

/** A slice's key in a strike history; bounds the size of all 50 keys even when a work ID is unusually long. */
const sliceKey = (workId: string): string =>
  /^[a-zA-Z0-9_-]{1,43}$/.test(workId) ? workId : '#' + createHash('sha256').update(workId).digest('base64url');

/** This week's strikes, the histories with none left dropped, and the most struck `max` kept. */
function strongest<T extends FlakeHistory | MachineHistory>(histories: ReadonlyMap<string, T>, now: number, max: number): Map<string, T> {
  const strikes = ({ slices }: T): number => Object.keys(slices).length;
  const lastSeen = ({ slices }: T): number => Math.max(...Object.values(slices));
  return new Map([...histories]
    .map(([key, history]) => [key, thisWeek(history, now)] as const)
    .filter(([, history]) => strikes(history) > 0)
    .sort(([, a], [, b]) => strikes(b) - strikes(a) || lastSeen(b) - lastSeen(a))
    .slice(0, max));
}

/** This week's `machines` with each overruled slice counted once against the worker whose failure it overruled. */
function withMachineStrikes(
  machines: ReadonlyMap<string, MachineHistory>, runs: ReturnType<EfficiencyStore['overruledRuns']>, now: number,
): Map<string, MachineHistory> {
  const next = new Map(machines);
  for (const { workerId, workId, createdAt } of runs) {
    const key = keyOf(MACHINE_PREFIX, workerId);
    const { identity, slices } = next.get(key) ?? { identity: { workerId }, slices: {} as MachineHistory['slices'] };
    const strike = sliceKey(workId);
    next.set(key, { identity, slices: { ...slices, [strike]: Math.max(slices[strike] ?? 0, createdAt) } });
  }
  return strongest(next, now, MAX_MACHINES);
}

/** `flake` without the slices that last saw it over a week ago, the newest `MAX_FLAKE_SLICES` kept; itself when none goes. */
function thisWeek<T extends FlakeHistory | MachineHistory>(flake: T, now: number): T {
  const seen = Object.entries(flake.slices);
  const kept = seen.filter(([, at]) => at >= now - HEALTH_WEEK_MS).sort(([, a], [, b]) => b - a).slice(0, MAX_FLAKE_SLICES);
  return kept.length === seen.length ? flake : { ...flake, slices: Object.fromEntries(kept) };
}

/** A check run's kept output; null when its blob is gone. */
export function keptOutput(blobs: Pick<BlobStore, 'read'>, hash: string): string | null {
  try {
    return blobs.read(hash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function keepAlert(conn: SqlConnection, health: CheckHealth, now: number): void {
  const kept = read(conn, CHECK_ALERT_KEY);
  const found = health.waits.length + health.slowdowns.length + health.flakes.length + (health.machines?.length ?? 0) > 0;
  if (!found) {
    if (kept === undefined) return;
    conn.prepare(CLEAR).run(CHECK_ALERT_KEY);
  } else {
    const raisedAt = kept === undefined ? now : (JSON.parse(kept) as { raisedAt: number }).raisedAt;
    const inline = JSON.stringify({ raisedAt, health });
    const value = Buffer.byteLength(inline) <= INLINE_BYTES ? inline
      : JSON.stringify({ raisedAt, healthRef: 'efficiency.report.checkHealth', digest: keyOf('', inline) });
    if (value === kept) return;
    conn.prepare(WRITE).run(CHECK_ALERT_KEY, 'Check health alert', value, now, null);
  }
  conn.changed('standing_consents', CHECK_ALERT_KEY);
}
