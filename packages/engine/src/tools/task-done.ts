// `task_done`: a slice's builder ticks off a task of the plan it builds. Offered to the builders of slices only; a
// coordinated run has no plan to tick.
import { RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import type { ToolCaller, ToolHandler } from './server';

/** Task `?2` of the plan of the slice dispatch `?1` builds, through the slice's checklist index. */
const PLAN_TASK = `SELECT c.id, c.slice_id AS sliceId, s.revision FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id
  JOIN slices AS s ON s.id = r.slice_id JOIN slice_checklist AS c ON c.slice_id = s.id WHERE d.id = ?1 AND c.position = ?2`;
/** Whether the dispatch's run builds a slice. */
const SLICE_DISPATCH = 'SELECT 1 AS yes FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ? AND r.slice_id IS NOT NULL';

export function taskDoneTool(conn: SqlConnection, now: () => number): ToolHandler {
  const roadmap = new RoadmapStore(conn, now);
  const buildsSlice = ({ dispatchId }: ToolCaller): boolean => dispatchId !== null && conn.prepare(SLICE_DISPATCH).get(dispatchId) !== undefined;
  return Object.assign((args: Readonly<Record<string, unknown>>, caller: ToolCaller) => {
    if (caller.dispatchId === null || !buildsSlice(caller)) throw new Error('This session builds no slice');
    const task = Number(args.task);
    const row = conn.prepare(PLAN_TASK).get(caller.dispatchId, task) as { id: number; sliceId: string; revision: number } | undefined;
    if (!row) throw new Error(`The slice you build has no task ${task}`);
    roadmap.updateChecklistItem(row.sliceId, row.revision, row.id, { done: true });
    return { ticked: task };
  }, { shownTo: buildsSlice });
}
