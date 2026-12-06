import { ownerDashboard } from '../runtime/requests/sessionRequests';
import type { RuntimeHost } from '../runtime/runtimeHost';
import type { Dashboard, LimitStop } from '../shared/contracts/dashboard';
import type { Plan } from '../shared/contracts/plan';

/**
 * What the count of what needs the owner and its notifications are read from (src/shared/needs.ts takes a Plan and a
 * Dashboard): the same two, made small. The plan has every milestone and slice, with only where each stands (every
 * one, so a slice completed or a milestone released is seen against how it stood before); the Dashboard has only the
 * chats that may ask something, those a usage limit stopped and the project's own chats, read the way 'dashboard.get'
 * reads them (`ownerDashboard`). The rules are applied to it unchanged.
 */
export interface NeedsView {
  plan: Plan;
  dashboard: Dashboard;
}

/** How many chats marked done the Dashboard lists besides those still open (its `recent`): the same chats are read here. */
const RECENT = 12;

/**
 * The chats read: of those the Dashboard lists, each whose tree may ask the owner something (a chat waiting on them,
 * cut off or failed, an open question, an open decision in one of its jobs), a usage limit stopped, or that is the
 * project's own; each with its helpers. A chat that asks nothing is not read.
 */
export function needsChats(rt: Pick<RuntimeHost, 'journal' | 'core' | 'projectChats'>, limits: LimitStop[]): ReadonlySet<string> {
  const shown = rt.journal.shownTops(RECENT);
  const named = [...rt.projectChats.all(), ...limits.flatMap((limit) => limit.sessions)];
  const tops = rt.core
    .all<{ top: string }>(
      `WITH RECURSIVE tree(top, id) AS (SELECT value, value FROM json_each(?) UNION SELECT t.top, s.id FROM sessions s JOIN tree t ON s.parent_session_id = t.id)
       SELECT DISTINCT t.top AS top FROM tree t JOIN sessions s ON s.id = t.id
       WHERE s.state IN ('needs_user', 'interrupted', 'failed')
          OR t.id IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM items i WHERE i.session_id = t.id AND i.kind = 'question' AND json_extract(i.payload_json, '$.state') = 'open')
          OR EXISTS (SELECT 1 FROM runs r JOIN tasks k ON k.run_id = r.id JOIN gates g ON g.task_id = k.id WHERE r.coordinator_session_id = t.top AND g.state = 'open')`,
      JSON.stringify(shown),
      JSON.stringify(named),
    )
    .map((row) => row.top);
  return new Set(rt.core.all<{ id: string }>('WITH RECURSIVE tree(id) AS (SELECT value FROM json_each(?) UNION SELECT s.id FROM sessions s JOIN tree t ON s.parent_session_id = t.id) SELECT id FROM tree', JSON.stringify(tops)).map((row) => row.id));
}

/** The `needs` view: the lean plan (`needsPlan`) and the Dashboard of `needsChats`, with the same settings as the owner's. */
export function readNeeds(rt: RuntimeHost, plan: { needsPlan(): Plan }, doneAfterMs: number | undefined): NeedsView {
  return { plan: plan.needsPlan(), dashboard: ownerDashboard(rt, doneAfterMs, { usage: [], only: (limits) => needsChats(rt, limits) }) };
}
