// Workflow triggers (`workflow_triggers`): a thinking workflow started on its own, as a playbook, when an internal Relay
// event happens or a 5-field UTC cron schedule comes due. A firing is guarded (enabled, no run of the trigger still open,
// its cooldown passed) and stamped on the trigger in the very transaction that adds its run, so either both commit or
// neither does. The cron cursor is `max(last_fired_at, updated_at)`: a slot missed while the engine was down fires once
// when it is back, never a backlog, and enabling or editing a trigger never fires a slot from before the edit. A trigger
// is unread while its newest ended run ended after the owner last read its output (`last_read_at`); reading moves only
// that watermark, never `updated_at`, so it never moves the cron cursor.
import { TRIGGER_EVENT_KINDS, type TriggerEventKind, isId, nextCronRun, parseCron, type RunId, type TriggerId, type TriggerRunStatus, type Workflow } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { triggerReceiver, type ProjectConnection } from '../events/listeners';
import type { EventFacts } from '../views/triggers-view';
import { OBJECTIVE_MAX_CHARS, type PlaybookRunner } from './playbook-runner';
import { readTriggerRuns, runStatusOf, type TriggerRunItem } from './trigger-runs';

/**
 * A trigger as it is listed: `nextFireAt` only for an enabled schedule, `lastRunStatus` that of the run it last started,
 * `unread` while a run of it ended after `lastReadAt` (staying so while a newer run is still going).
 */
export interface TriggerItem {
  readonly triggerId: TriggerId;
  /** The owner's title for it; empty for none (shown as its workflow's). */
  readonly name: string;
  readonly workflowSlug: string;
  readonly eventKind: TriggerEventKind | null;
  readonly cronExpr: string | null;
  readonly objective: string;
  readonly enabled: boolean;
  readonly cooldownMs: number;
  readonly lastFiredAt: number | null;
  readonly lastRunId: RunId | null;
  readonly lastRunStatus: TriggerRunStatus | null;
  readonly nextFireAt: number | null;
  readonly lastReadAt: number | null;
  readonly unread: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A new trigger (no `triggerId`) or an edit of one; on an edit, `name`, `enabled` and `cooldownMs` left out keep what it had. */
interface TriggerSave {
  readonly triggerId?: TriggerId;
  readonly name?: string;
  readonly workflowSlug: string;
  readonly eventKind?: TriggerEventKind | null;
  readonly cronExpr?: string | null;
  readonly objective: string;
  readonly enabled?: boolean;
  readonly cooldownMs?: number;
}

interface TriggerEngineOptions {
  readonly conn: ProjectConnection;
  readonly playbooks: Pick<PlaybookRunner, 'runTriggered'>;
  /** The host's workflows, as it last sent them: a trigger starts one of kind `thinking`. */
  readonly workflows: () => readonly Workflow[] | undefined;
  /** Where the runs' reports are kept, for their previews in `runs`; none read without it. */
  readonly recordsDir?: string;
  readonly now?: () => number;
  /** Calls `tick` every `ms` until the returned call cancels it; an unref'd `setInterval` by default. */
  readonly every?: (tick: () => void, ms: number) => () => void;
}

interface Row {
  readonly id: TriggerId;
  readonly name: string;
  readonly workflowSlug: string;
  readonly eventKind: TriggerEventKind | null;
  readonly cronExpr: string | null;
  readonly objective: string;
  readonly enabled: number;
  readonly cooldownMs: number;
  readonly lastFiredAt: number | null;
  readonly lastRunId: RunId | null;
  readonly runState: string | null;
  readonly runEndedAt: number | null;
  readonly lastReadAt: number | null;
  /** When its newest ended run ended (through `runs_trigger_created`): at most one of its runs is open, so it seeks one or two entries. */
  readonly latestEndedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const TICK_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 300_000;
const MAX_COOLDOWN_MS = 2_592_000_000;
const MAX_NAME_CHARS = 120;
const DEFAULT_RUNS_LIMIT = 10;

const LATEST_ENDED = 'SELECT r2.ended_at FROM runs r2 WHERE r2.trigger_id = t.id AND r2.ended_at IS NOT NULL ORDER BY r2.created_at DESC LIMIT 1';
const COLUMNS = `t.id, t.name, t.workflow_slug AS workflowSlug, t.event_kind AS eventKind, t.cron_expr AS cronExpr, t.objective, t.enabled,
  t.cooldown_ms AS cooldownMs, t.last_fired_at AS lastFiredAt, t.last_run_id AS lastRunId, r.state AS runState, r.ended_at AS runEndedAt,
  t.last_read_at AS lastReadAt, (${LATEST_ENDED}) AS latestEndedAt, t.created_at AS createdAt, t.updated_at AS updatedAt FROM workflow_triggers t LEFT JOIN runs r ON r.id = t.last_run_id`;
const LIST = `SELECT ${COLUMNS} ORDER BY t.created_at, t.id`;
const ONE = `SELECT ${COLUMNS} WHERE t.id = ?`;
// Spelled as the partial indexes' predicates, so an event or a tick seeks only enabled triggers.
const FOR_EVENT = `SELECT t.id AS destination, t.rowid AS configRevision FROM workflow_triggers t WHERE t.enabled = 1 AND t.event_kind IS NOT NULL AND t.event_kind = ? ORDER BY t.created_at, t.id`;
const SCHEDULED = `SELECT ${COLUMNS} WHERE t.enabled = 1 AND t.cron_expr IS NOT NULL ORDER BY t.created_at, t.id`;
const PREVIEW_WATCHED = "SELECT 1 AS yes FROM workflow_triggers WHERE enabled = 1 AND event_kind IS NOT NULL AND event_kind = 'preview_unhealthy' LIMIT 1";
const INSERT = `INSERT INTO workflow_triggers (id, workflow_slug, event_kind, cron_expr, objective, enabled, cooldown_ms, created_at, updated_at, name)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)`;
// A trigger's stable key is its UUID. Allocate a fresh row number only for a new configuration,
// even when edits share a clock tick or restore an earlier value.
const NEXT_REVISION = '(SELECT max(rowid) + 1 FROM workflow_triggers)';
const UPDATE = `UPDATE workflow_triggers SET workflow_slug = ?2, event_kind = ?3, cron_expr = ?4, objective = ?5, enabled = ?6, cooldown_ms = ?7,
  updated_at = ?8, name = ?9, rowid = CASE WHEN
    (workflow_slug, event_kind, cron_expr, objective, enabled, cooldown_ms, name) IS (?2, ?3, ?4, ?5, ?6, ?7, ?9)
    THEN rowid ELSE ${NEXT_REVISION} END WHERE id = ?1`;
const TOGGLE = `UPDATE workflow_triggers SET enabled = ?2, updated_at = ?3,
  rowid = CASE WHEN enabled = 0 AND ?2 = 1 THEN ${NEXT_REVISION} ELSE rowid END WHERE id = ?1`;
const REMOVE = 'DELETE FROM workflow_triggers WHERE id = ?';
const STAMP = 'UPDATE workflow_triggers SET last_fired_at = ?2, last_run_id = ?3, updated_at = ?2 WHERE id = ?1';
// Read as of now, or as of its newest ended run should that be stamped later (clock skew): it reads clear either way, and
// only a run ending after this turns it unread again.
const MARK_READ = `UPDATE workflow_triggers SET last_read_at = max(?2, coalesce((SELECT r.ended_at FROM runs r WHERE r.trigger_id = ?1
  AND r.ended_at IS NOT NULL ORDER BY r.created_at DESC LIMIT 1), 0)) WHERE id = ?1`;

/** A firing its guards turned away: not an error, the trigger simply does not fire now. */
class Skipped extends Error {}

const isoOf = (at: number): string => new Date(at).toISOString();

/** When an enabled schedule next fires (possibly already past, when it is due); null for anything else. */
function nextFireOf(row: Row): number | null {
  if (row.enabled !== 1 || row.cronExpr === null) return null;
  const parsed = parseCron(row.cronExpr);
  return parsed.ok ? nextCronRun(parsed.schedule, Math.max(row.lastFiredAt ?? 0, row.updatedAt)) : null;
}

/** Why the trigger may not fire at `at`; null when it may. A manual run skips the enabled and cooldown guards, never the open-run one. */
function guardOf(row: Row, at: number, manual: boolean): string | null {
  if (row.lastRunId !== null && row.runState !== null && row.runEndedAt === null) return `Trigger ${row.id} already has run ${row.lastRunId} going`;
  if (manual) return null;
  if (row.enabled !== 1) return `Trigger ${row.id} is disabled`;
  if (row.lastFiredAt !== null && at < row.lastFiredAt + row.cooldownMs) return `Trigger ${row.id} is cooling down until ${isoOf(row.lastFiredAt + row.cooldownMs)}`;
  return null;
}

/** The objective with a `## Trigger Context` footer of `facts`, cut to the playbook objective's limit. */
function withContext(objective: string, facts: EventFacts): string {
  const lines = Object.entries(facts).filter(([, value]) => value !== null).map(([key, value]) => `- ${key}: ${String(value)}`);
  return `${objective}\n\n## Trigger Context\n\n${lines.join('\n')}`.slice(0, OBJECTIVE_MAX_CHARS);
}

/** What a saved trigger fires on: exactly one of a known event or a valid schedule (trimmed). */
function firingOf(input: TriggerSave): { eventKind: TriggerEventKind | null; cronExpr: string | null } {
  const eventKind = input.eventKind ?? null;
  const cronExpr = input.cronExpr?.trim() || null;
  if ((eventKind === null) === (cronExpr === null)) throw new Error('A trigger fires on exactly one of eventKind or cronExpr');
  if (eventKind !== null && !(TRIGGER_EVENT_KINDS as readonly string[]).includes(eventKind)) throw new Error(`Unknown event kind "${eventKind}"`);
  const parsed = cronExpr === null ? null : parseCron(cronExpr);
  if (parsed && !parsed.ok) throw new Error(`Invalid cron expression "${cronExpr ?? ''}": ${parsed.error}`);
  return { eventKind, cronExpr };
}

function objectiveOf(text: string): string {
  const objective = text.trim();
  if (objective === '') throw new Error('objective must not be blank');
  if (objective.length > OBJECTIVE_MAX_CHARS) throw new Error(`objective must be at most ${OBJECTIVE_MAX_CHARS} characters`);
  return objective;
}

function nameOf(text: string): string {
  const name = text.trim();
  if (name.length > MAX_NAME_CHARS) throw new Error(`name must be at most ${MAX_NAME_CHARS} characters`);
  return name;
}

function cooldownOf(ms: number): number {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_COOLDOWN_MS) throw new Error(`cooldownMs must be a whole number from 0 to ${MAX_COOLDOWN_MS}`);
  return ms;
}

function itemOf(row: Row): TriggerItem {
  const lastRunStatus = row.runState === null ? null : runStatusOf(row.runState, row.runEndedAt);
  return {
    triggerId: row.id, name: row.name, workflowSlug: row.workflowSlug, eventKind: row.eventKind, cronExpr: row.cronExpr, objective: row.objective, enabled: row.enabled === 1,
    cooldownMs: row.cooldownMs, lastFiredAt: row.lastFiredAt, lastRunId: row.lastRunId, lastRunStatus, nextFireAt: nextFireOf(row),
    lastReadAt: row.lastReadAt, unread: row.latestEndedAt !== null && row.latestEndedAt > (row.lastReadAt ?? 0), createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

const intervalEvery = (tick: () => void, ms: number): (() => void) => {
  const timer = setInterval(tick, ms);
  timer.unref();
  return () => clearInterval(timer);
};

export class TriggerEngine {
  private readonly conn: ProjectConnection;
  private readonly now: () => number;
  /** The last failure logged per trigger, so one that keeps failing the same way is logged once; bounded by the triggers. */
  private readonly logged = new Map<string, string>();
  private cancel: (() => void) | null = null;
  private closed = false;

  constructor(private readonly options: TriggerEngineOptions) {
    this.conn = options.conn;
    this.now = options.now ?? Date.now;
    this.conn[triggerReceiver] = { receiver: this };
  }

  list(): TriggerItem[] {
    return (this.conn.prepare(LIST).all() as unknown as Row[]).map(itemOf);
  }

  /** Creates a trigger, or edits one (which moves its schedule's cursor to now: no slot from before the edit fires). */
  save(input: TriggerSave): TriggerItem {
    const { eventKind, cronExpr } = firingOf(input);
    const workflowSlug = this.thinkingWorkflow(input.workflowSlug);
    const objective = objectiveOf(input.objective);
    const existing = input.triggerId === undefined ? undefined : this.row(input.triggerId);
    const name = input.name === undefined ? existing?.name ?? '' : nameOf(input.name);
    const cooldownMs = cooldownOf(input.cooldownMs ?? existing?.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    const enabled = input.enabled ?? (existing ? existing.enabled === 1 : true);
    const id = existing?.id ?? this.newId();
    this.conn.transaction(() => {
      this.conn.prepare(existing ? UPDATE : INSERT).run(id, workflowSlug, eventKind, cronExpr, objective, enabled ? 1 : 0, cooldownMs, this.now(), name);
      this.conn.changed('workflow_triggers', id);
    });
    return itemOf(this.row(id));
  }

  remove(triggerId: TriggerId): void {
    this.conn.transaction(() => {
      if (Number(this.conn.prepare(REMOVE).run(triggerId).changes) === 0) throw new Error(`No trigger ${triggerId}`);
      this.conn.changed('workflow_triggers', triggerId);
    });
    this.logged.delete(triggerId);
  }

  /** Enables or disables a trigger; enabling moves its schedule's cursor to now. */
  toggle(triggerId: TriggerId, enabled: boolean): TriggerItem {
    this.conn.transaction(() => {
      if (Number(this.conn.prepare(TOGGLE).run(triggerId, enabled ? 1 : 0, this.now()).changes) === 0) throw new Error(`No trigger ${triggerId}`);
      this.conn.changed('workflow_triggers', triggerId);
    });
    return itemOf(this.row(triggerId));
  }

  /** Marks the trigger's output read as of now, clearing `unread` until a run of it ends after this. */
  markRead(triggerId: TriggerId): void {
    this.conn.transaction(() => {
      if (Number(this.conn.prepare(MARK_READ).run(triggerId, this.now()).changes) === 0) throw new Error(`No trigger ${triggerId}`);
      this.conn.changed('workflow_triggers', triggerId);
    });
  }

  /** The trigger's newest `limit` (1–20) runs, newest first, with their steps, records, cost and report preview. */
  runs(triggerId: TriggerId, limit = DEFAULT_RUNS_LIMIT): Promise<TriggerRunItem[]> {
    return readTriggerRuns(this.conn, triggerId, limit, this.options.recordsDir);
  }

  /** Runs the trigger once now, enabled or not and cooling down or not; throws when a run of it is still open or its workflow cannot run. */
  test(triggerId: TriggerId): { runId: RunId } {
    return this.fire(this.row(triggerId), { trigger: 'manual test (Run now)', firedAt: isoOf(this.now()) }, true);
  }

  targets(kind: TriggerEventKind) {
    const rows = this.conn.prepare(FOR_EVENT).all(kind) as { destination: TriggerId; configRevision: number }[];
    return rows.map(row => ({ ...row, listener: `trigger:${kind}` as const }));
  }

  revision(destination: string, kind: TriggerEventKind): number | null {
    const row = this.conn.prepare('SELECT rowid FROM workflow_triggers WHERE id = ? AND enabled = 1 AND event_kind = ?').get(destination, kind);
    return row ? Number(row.rowid) : null;
  }

  /** The dispatcher checks the revision again inside the same transaction as this start. */
  accept(destination: string, kind: TriggerEventKind, facts: EventFacts): 'skipped' | 'delivered' {
    if (this.closed) throw new Error('Trigger engine is draining');
    const row = this.conn.prepare(ONE).get(destination) as Row | undefined;
    if (!this.conn.db.isTransaction) throw new Error('Trigger acceptance requires a receipt transaction');
    if (!row || row.eventKind !== kind || guardOf(row, this.now(), false)) return 'skipped';
    this.launch(row, { event: kind, ...facts });
    return 'delivered';
  }

  /** Bridge for the remaining callbacks until their producers capture facts in the source transaction. */
  onEvent(kind: TriggerEventKind, facts: EventFacts): void {
    if (this.closed) return;
    const store = this.conn[triggerReceiver]?.store;
    if (store) {
      const source = {
        baseline_failed: { kind: 'baseline.failed', subject: String(facts.commit) },
        preview_unhealthy: { kind: 'preview.unhealthy', subject: 'preview' },
        release_shipped: { kind: 'release.shipped', subject: String(facts.releaseId) },
      } as const;
      const occurredAt = kind === 'preview_unhealthy' && typeof facts.at === 'string' ? Date.parse(facts.at) : this.now();
      const occurrence = randomUUID();
      const fact = { ...source[kind], occurrence, occurredAt, schemaVersion: 1, payload: facts };
      store.withPrepared(fact, { expected: occurrence, current: () => this.closed ? null : fact.occurrence }, record =>
        this.conn.transaction(() => record(this.targets(kind))));
      return;
    }
    for (const { destination: id } of this.targets(kind)) {
      this.attempt(id, () => this.fire(this.row(id), { event: kind, ...facts }, false));
    }
  }

  /** Fires each enabled schedule that has come due since its cursor: at most once, however many slots it missed. */
  tick(): void {
    if (this.closed) return;
    const at = this.now();
    for (const row of this.conn.prepare(SCHEDULED).all() as unknown as Row[]) {
      const dueAt = nextFireOf(row);
      if (dueAt === null || dueAt > at) continue;
      this.attempt(row.id, () => this.fire(row, { schedule: `${row.cronExpr ?? ''} (UTC)`, dueAt: isoOf(dueAt), firedAt: isoOf(at) }, false));
    }
  }

  /** Ticks now (catching up what came due while the engine was down) and then every minute, until `close`. */
  start(): void {
    if (this.closed || this.cancel) return;
    this.tick();
    this.cancel = (this.options.every ?? intervalEvery)(() => this.tick(), TICK_MS);
  }

  /** What the host needs to wake this engine while it hibernates: when a schedule next fires, and whether a preview crash starts anything. */
  scheduleSummary(): { nextScheduleAt: number | null; hasPreviewTrigger: boolean } {
    const next = (this.conn.prepare(SCHEDULED).all() as unknown as Row[]).map(nextFireOf).filter((at): at is number => at !== null);
    return { nextScheduleAt: next.length === 0 ? null : Math.min(...next), hasPreviewTrigger: this.conn.prepare(PREVIEW_WATCHED).get() !== undefined };
  }

  close(): void {
    this.closed = true;
    if (this.conn[triggerReceiver]?.receiver === this) delete this.conn[triggerReceiver];
    this.cancel?.();
    this.cancel = null;
  }

  /**
   * Starts the trigger's run when its guards allow, checked again inside the transaction that adds the run and stamps the
   * trigger with it, so no other firing slips in between. A guard that refuses throws `Skipped`, a workflow that cannot
   * run throws why; either way nothing is written.
   */
  private fire(row: Row, facts: EventFacts, manual: boolean): { runId: RunId } {
    const guard = (current: Row, at: number): void => {
      const why = guardOf(current, at, manual);
      if (why === null) return;
      if (manual) throw new Error(why);
      throw new Skipped(why);
    };
    guard(row, this.now());
    return this.launch(row, facts, at => {
      const current = this.conn.prepare(ONE).get(row.id) as Row | undefined;
      if (!current) throw new Skipped(`Trigger ${row.id} was removed`);
      guard(current, at);
    });
  }

  private launch(row: Row, facts: EventFacts, recheck?: (at: number) => void): { runId: RunId } {
    return this.options.playbooks.runTriggered({
      slug: row.workflowSlug,
      objective: withContext(row.objective, facts),
      triggerId: row.id,
      onInserted: (runId, at) => {
        recheck?.(at);
        this.conn.prepare(STAMP).run(row.id, at, runId);
        this.conn.changed('workflow_triggers', row.id);
      },
    });
  }

  /** Fires an automatic trigger: a guard's refusal is quiet, any other failure is logged once until it fires or fails differently. */
  private attempt(id: TriggerId, fire: () => void): void {
    try {
      fire();
      this.logged.delete(id);
    } catch (error) {
      if (error instanceof Skipped) return;
      const reason = error instanceof Error ? error.message : String(error);
      if (this.logged.get(id) === reason) return;
      this.logged.set(id, reason);
      console.error(`relay-engine: trigger ${id} did not fire: ${reason}`);
    }
  }

  /** `slug`, when the host's workflows hold it as a thinking workflow (the only kind a playbook runs). */
  private thinkingWorkflow(slug: string): string {
    const workflows = this.options.workflows();
    if (!workflows) throw new Error('The host has not sent its workflows yet');
    const workflow = workflows.find((each) => each.slug === slug);
    if (!workflow) throw new Error(`This project has no workflow "${slug}"`);
    if (workflow.kind !== 'thinking') throw new Error(`Workflow "${slug}" is a ${workflow.kind} workflow: a trigger starts only a thinking workflow`);
    return slug;
  }

  private row(triggerId: TriggerId): Row {
    const row = this.conn.prepare(ONE).get(triggerId) as Row | undefined;
    if (!row) throw new Error(`No trigger ${triggerId}`);
    return row;
  }

  private newId(): TriggerId {
    const id = randomUUID();
    if (!isId('trigger', id)) throw new Error(`randomUUID gave a non-canonical id ${id}`);
    return id;
  }
}
