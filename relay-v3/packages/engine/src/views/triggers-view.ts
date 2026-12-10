// The project's workflow triggers as the owner's window and Lead see them: the live `triggers` view, the `triggers.*`
// procedures, and the facts a failed baseline commit carries into the runs it starts. Each goes through the engine's one
// `TriggerEngine`; this file only shapes its items to the contract.
import type { RpcHandlerMap, RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { TriggerEngine, TriggerItem } from '../pipeline/triggers';
import type { Changes, ViewSource } from './hub';

/** What the session asks of the engine's triggers. */
export type Triggers = Pick<TriggerEngine, 'list' | 'save' | 'remove' | 'toggle' | 'test' | 'onEvent' | 'scheduleSummary' | 'close'>;
type TriggersValue = RpcOutput<'triggers.list'>;
type TriggerHandlers = Pick<RpcHandlerMap, 'triggers.list' | 'triggers.save' | 'triggers.remove' | 'triggers.toggle' | 'triggers.test'>;
type EventFacts = Parameters<Triggers['onEvent']>[1];

const BASELINE = `SELECT b.outcome, b.commit_id AS commitId, c.command, c.exit_code AS exitCode
  FROM baselines b LEFT JOIN check_runs c ON c.id = b.check_run_id WHERE b.id = ?`;

const shown = (item: TriggerItem): TriggersValue['triggers'][number] => ({
  triggerId: item.triggerId, workflowSlug: item.workflowSlug, objective: item.objective, eventKind: item.eventKind, cron: item.cronExpr,
  enabled: item.enabled, cooldownMs: item.cooldownMs, lastFiredAt: item.lastFiredAt, lastRunId: item.lastRunId, createdAt: item.createdAt,
  updatedAt: item.updatedAt,
});

const listed = (triggers: Pick<Triggers, 'list'>): TriggersValue => ({ triggers: triggers.list().map(shown) });

/** `work`'s result, or its throw as a rejection, so a refused save reaches the caller as a failed call. */
const settled = <T>(work: () => T): Promise<T> => new Promise((resolve) => resolve(work()));

/**
 * The `triggers` view: read again when a trigger is written, or when a run one of them last started changes. Any other
 * run's commit (a slice's, a chat's coordinated work) leaves the value as it is without a query.
 */
export function triggersSource(triggers: Pick<Triggers, 'list'>): ViewSource<TriggersValue> {
  return {
    tables: new Set(['workflow_triggers', 'runs']),
    load: () => listed(triggers),
    update(current: TriggersValue, changes: Changes): TriggersValue {
      if (!changes.has('workflow_triggers')) {
        const runs = changes.get('runs');
        if (!runs || !current.triggers.some(({ lastRunId }) => lastRunId !== null && runs.has(lastRunId))) return current;
      }
      return listed(triggers);
    },
  };
}

export function triggerHandlers(triggers: Triggers): TriggerHandlers {
  return {
    'triggers.list': () => settled(() => listed(triggers)),
    'triggers.save': ({ triggerId, workflowSlug, objective, enabled, cooldownMs, ...firing }) => settled(() => ({
      triggerId: triggers.save({
        workflowSlug, objective,
        ...(triggerId === undefined ? {} : { triggerId }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(cooldownMs === undefined ? {} : { cooldownMs }),
        ...(firing.on === 'event' ? { eventKind: firing.eventKind } : { cronExpr: firing.cron }),
      }).triggerId,
    })),
    'triggers.remove': ({ triggerId }) => settled(() => (triggers.remove(triggerId), { ok: true as const })),
    'triggers.toggle': ({ triggerId, enabled }) => settled(() => (triggers.toggle(triggerId, enabled), { ok: true as const })),
    'triggers.test': ({ triggerId }) => settled(() => triggers.test(triggerId)),
  };
}

/** What baseline `baselineId` tells the `baseline_failed` triggers: its commit, command and exit code; null when it did not fail. */
export function baselineFailure(conn: SqlConnection, baselineId: string | number): EventFacts | null {
  const row = conn.prepare(BASELINE).get(baselineId) as { outcome: string; commitId: string; command: string | null; exitCode: number | null } | undefined;
  if (row?.outcome !== 'failed') return null;
  return { commit: row.commitId, command: row.command, exitCode: row.exitCode };
}
