// The `verdict` tool: a reviewer's one verdict on the review step it was dispatched for. All four contract verdicts
// are accepted, `needs_decision` included (the FSM then holds the slice for the owner); anything else is refused.
import { REVIEW_VERDICTS, type ReviewVerdict } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { ToolHandler } from './server';

const SET_VERDICT = `UPDATE step_dispatches SET verdict = ?, updated_at = ?
  WHERE id = ? AND step_type = 'review' AND ended_at IS NULL`;

function isVerdict(value: unknown): value is ReviewVerdict {
  return (REVIEW_VERDICTS as readonly unknown[]).includes(value);
}

/** The handler, recording the verdict on the caller's running review dispatch. */
export function verdictTool(conn: SqlConnection, now: () => number = Date.now): ToolHandler {
  return ({ verdict }, caller) => {
    if (!isVerdict(verdict)) throw new Error(`verdict must be one of ${REVIEW_VERDICTS.join(', ')}`);
    const { dispatchId } = caller;
    const written = dispatchId !== null && conn.transaction(() => {
      const changed = Number(conn.prepare(SET_VERDICT).run(verdict, now(), dispatchId).changes) > 0;
      if (changed) conn.changed('step_dispatches', dispatchId);
      return changed;
    });
    if (!written) throw new Error('this session has no review step running to give a verdict on');
    return { verdict };
  };
}
