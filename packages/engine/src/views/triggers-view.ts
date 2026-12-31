// The project's triggers and schedules as the owner's window and Lead see them: the live `triggers` view, the `triggers.*`
// procedures, and the facts a failed baseline commit carries into the runs it starts. Each goes through the engine's one
// `TriggerEngine`; this file only shapes its items to the contract.
import { formatCheckLabel, type RpcHandlerMap, type RpcOutput, type RunId, type SessionId, type TriggerEventKind, type TriggerId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { readAuditSchedule } from '../architecture/store';
import type { ReminderEngine } from '../pipeline/reminders';
import type { Changes, ViewSource } from './hub';

type TriggersValue = RpcOutput<'triggers.list'>;
type Listed = TriggersValue['triggers'][number];
type TriggerHandlers = Pick<RpcHandlerMap, 'triggers.list' | 'triggers.save' | 'triggers.remove' | 'triggers.toggle' | 'triggers.test' | 'triggers.runs' | 'triggers.markRead' | 'triggers.cancelReminder' | 'triggers.clearSentReminders'>;
type Reminders = Pick<ReminderEngine, 'scheduled' | 'cancel' | 'clearSent'>;
/** What is listed beside the triggers: the Architecture audit schedule and the chats' reminders. */
interface Scheduled {
  architecture(): TriggersValue['architectureSchedule'];
  reminders(): TriggersValue['reminders'];
}
export type EventFacts = Readonly<Record<string, string | number | null>>;
export interface TriggerReceiver {
  revision(destination: string, kind: TriggerEventKind): number | null;
  accept(destination: string, kind: TriggerEventKind, facts: EventFacts): 'skipped' | 'delivered';
}

/** A trigger as the engine lists it: the contract's item, its schedule named `cronExpr`. */
type TriggerItem = Omit<Listed, 'cron'> & { readonly cronExpr: string | null };

/**
 * What the session asks of the engine's triggers (`TriggerEngine` fits it). Declared here, not taken from
 * `pipeline/triggers`, because that module reaches back into `views/session` through the playbook runner.
 */
export interface Triggers {
  list(): readonly TriggerItem[];
  save(input: {
    readonly triggerId?: TriggerId; readonly name?: string; readonly workflowSlug: string; readonly objective: string; readonly enabled?: boolean;
    readonly cooldownMs?: number; readonly eventKind?: TriggerEventKind | null; readonly cronExpr?: string | null;
  }): { readonly triggerId: TriggerId };
  remove(triggerId: TriggerId): void;
  toggle(triggerId: TriggerId, enabled: boolean): void;
  test(triggerId: TriggerId): { runId: RunId };
  markRead(triggerId: TriggerId): void;
  runs(triggerId: TriggerId, limit?: number): Promise<RpcOutput<'triggers.runs'>['runs']>;
  onEvent(kind: TriggerEventKind, facts: EventFacts): void;
  scheduleSummary(): { nextScheduleAt: number | null; hasPreviewTrigger: boolean };
  close(): void;
}

const BASELINE = `SELECT b.outcome, b.commit_id AS commitId, c.command, c.cwd, c.exit_code AS exitCode
  FROM baselines b LEFT JOIN check_runs c ON c.id = b.check_run_id WHERE b.id = ?`;

const shown = (item: TriggerItem): Listed => ({
  triggerId: item.triggerId, name: item.name, workflowSlug: item.workflowSlug, objective: item.objective, eventKind: item.eventKind, cron: item.cronExpr,
  enabled: item.enabled, cooldownMs: item.cooldownMs, lastFiredAt: item.lastFiredAt, lastRunId: item.lastRunId, lastRunStatus: item.lastRunStatus,
  nextFireAt: item.nextFireAt, lastReadAt: item.lastReadAt, unread: item.unread, createdAt: item.createdAt, updatedAt: item.updatedAt,
});

export const scheduledWork = (conn: SqlConnection, reminders?: Reminders): Scheduled => ({
  architecture: () => readAuditSchedule(conn),
  reminders: () => (reminders?.scheduled() ?? []).map((item) => ({
    reminderId: item.reminderId, sessionId: item.sessionId as SessionId, sessionTitle: item.sessionTitle, note: item.note, cron: item.cron,
    dueAt: item.dueAt, enabled: item.enabled, fireCount: item.fireCount, lastFiredAt: item.lastFiredAt,
  })),
});

const listedTriggers = (triggers: Pick<Triggers, 'list'>): Pick<TriggersValue, 'triggers' | 'unreadCount'> => {
  const items = triggers.list().map(shown);
  return { triggers: items, unreadCount: items.filter(({ unread }) => unread).length };
};

const listed = (triggers: Pick<Triggers, 'list'>, scheduled: Scheduled): TriggersValue => ({
  ...listedTriggers(triggers), architectureSchedule: scheduled.architecture(), reminders: scheduled.reminders(),
});

/** `work`'s result, or its throw as a rejection, so a refused save reaches the caller as a failed call. */
const settled = <T>(work: () => T): Promise<T> => new Promise((resolve) => resolve(work()));

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The `triggers` view. Each part is read again only for what alters it: triggers when one is written (a read mark
 * included) or a run it last started changes, reminders on `chat_reminders` or a change to a chat that owns a listed one
 * (a rename, or a delete, whose cascade reports no `chat_reminders` change), and the audit schedule on the project's
 * settings or a saved snapshot. Reminders and a schedule that read the same keep their value, so nothing is sent.
 */
export function triggersSource(triggers: Pick<Triggers, 'list'>, scheduled: Scheduled): ViewSource<TriggersValue> {
  return {
    tables: new Set(['workflow_triggers', 'runs', 'chat_reminders', 'sessions', 'project_settings', 'architecture_snapshots']),
    load: () => listed(triggers, scheduled),
    update(current: TriggersValue, changes: Changes): TriggersValue {
      let next = current;
      const runs = changes.get('runs');
      if (changes.has('workflow_triggers') || (runs && current.triggers.some(({ lastRunId }) => lastRunId !== null && runs.has(lastRunId)))) {
        next = { ...next, ...listedTriggers(triggers) };
      }
      const chats = changes.get('sessions');
      if (changes.has('chat_reminders') || (chats && current.reminders.some(({ sessionId }) => chats.has(sessionId)))) {
        const reminders = scheduled.reminders();
        if (!same(reminders, current.reminders)) next = { ...next, reminders };
      }
      if (changes.has('project_settings') || changes.has('architecture_snapshots')) {
        const architectureSchedule = scheduled.architecture();
        if (!same(architectureSchedule, current.architectureSchedule)) next = { ...next, architectureSchedule };
      }
      return next;
    },
  };
}

export function triggerHandlers(triggers: Triggers, scheduled: Scheduled, reminders?: Reminders): TriggerHandlers {
  return {
    'triggers.list': () => settled(() => listed(triggers, scheduled)),
    'triggers.cancelReminder': ({ reminderId }) => settled(() => {
      if (!reminders) throw new Error(`No reminder ${reminderId}`);
      reminders.cancel(reminderId, null);
      return { ok: true as const };
    }),
    'triggers.clearSentReminders': () => settled(() => (reminders?.clearSent(null), { ok: true as const })),
    'triggers.save': ({ triggerId, name, workflowSlug, objective, enabled, cooldownMs, ...firing }) => settled(() => ({
      triggerId: triggers.save({
        workflowSlug, objective,
        ...(triggerId === undefined ? {} : { triggerId }),
        ...(name === undefined ? {} : { name }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(cooldownMs === undefined ? {} : { cooldownMs }),
        ...(firing.on === 'event' ? { eventKind: firing.eventKind } : { cronExpr: firing.cron }),
      }).triggerId,
    })),
    'triggers.remove': ({ triggerId }) => settled(() => (triggers.remove(triggerId), { ok: true as const })),
    'triggers.toggle': ({ triggerId, enabled }) => settled(() => (triggers.toggle(triggerId, enabled), { ok: true as const })),
    'triggers.test': ({ triggerId }) => settled(() => triggers.test(triggerId)),
    'triggers.runs': async ({ triggerId, limit }) => ({ runs: await triggers.runs(triggerId, limit) }),
    'triggers.markRead': ({ triggerId }) => settled(() => (triggers.markRead(triggerId), { ok: true as const })),
  };
}

/** What baseline `baselineId` tells the `baseline_failed` triggers: its commit, command and exit code; null when it did not fail. */
export function baselineFailure(conn: SqlConnection, baselineId: string | number): EventFacts | null {
  const row = conn.prepare(BASELINE).get(baselineId) as { outcome: string; commitId: string; command: string | null; cwd: string | null; exitCode: number | null } | undefined;
  if (row?.outcome !== 'failed') return null;
  return { commit: row.commitId, command: row.command === null ? null : formatCheckLabel({ cwd: row.cwd ?? '.', command: row.command }), exitCode: row.exitCode };
}
