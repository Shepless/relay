// The `verdict` tool: a reviewer's one verdict on the review step it was dispatched for, with its summary, its findings
// and its rulings on the slice's acceptance checks the tests do not prove. All four contract verdicts are accepted,
// `needs_decision` included (the FSM then holds the slice for the owner); anything else is refused. Everything is
// written in one transaction: a ruling on a check the slice does not have refuses the whole verdict.
import { REVIEW_VERDICTS, type ReviewVerdict } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import type { ToolCaller, ToolHandler } from './server';

export interface Finding { readonly text: string; readonly file?: string; readonly line?: number; readonly severity?: string }
interface Ruling { readonly checkId: string; readonly met: boolean; readonly reason?: string }

/** Whether a dispatch is a review step's, through its primary key. */
const IS_REVIEW = "SELECT 1 AS yes FROM step_dispatches WHERE id = ? AND step_type = 'review'";
const SET_VERDICT = `UPDATE step_dispatches SET verdict = ?, summary = ?, findings_json = ?, updated_at = ?
  WHERE id = ? AND step_type = 'review' AND ended_at IS NULL`;
/** A non-test check of the dispatch's slice, ruled met or not, by its key (`acceptance_checks` unique on slice and key). */
const RULE_CHECK = `UPDATE acceptance_checks SET met = ? WHERE check_key = ? AND proof <> 'tests'
  AND slice_id = (SELECT r.slice_id FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?) RETURNING id, slice_id AS sliceId`;

function isVerdict(value: unknown): value is ReviewVerdict {
  return (REVIEW_VERDICTS as readonly unknown[]).includes(value);
}

/** A finding as the repair step reads it (`findings_json` holds plain lines): its severity and place, then what is wrong. */
export const findingLine = ({ text, file, line: at, severity }: Finding): string =>
  [severity ? `[${severity}]` : '', file ? `${file}${at === undefined ? '' : `:${at}`}` : '', text].filter(Boolean).join(' ');
/** A check ruled not met is a finding too, so the repair sees why. */
const unmet = ({ checkId, met, reason }: Ruling): string[] => (met ? [] : [`Acceptance check ${checkId} is not met${reason ? `: ${reason}` : ''}`]);

/** The handler, recording the verdict on the caller's running review dispatch: shown only to a review step's session. */
export function verdictTool(conn: SqlConnection, now: () => number = Date.now): ToolHandler {
  const shownTo = ({ dispatchId }: ToolCaller): boolean => dispatchId !== null && conn.prepare(IS_REVIEW).get(dispatchId) !== undefined;
  return Object.assign((args: Readonly<Record<string, unknown>>, caller: ToolCaller) => {
    const { verdict } = args;
    if (!isVerdict(verdict)) throw new Error(`verdict must be one of ${REVIEW_VERDICTS.join(', ')}`);
    const summary = typeof args.summary === 'string' ? args.summary : null;
    const rulings = (args.checks ?? []) as readonly Ruling[];
    const findings = [...((args.findings ?? []) as readonly Finding[]).map(findingLine), ...rulings.flatMap(unmet)];
    const { dispatchId } = caller;
    const written = dispatchId !== null && conn.transaction(() => {
      const changed = Number(conn.prepare(SET_VERDICT).run(verdict, summary, findings.length > 0 ? JSON.stringify(findings) : null, now(), dispatchId).changes) > 0;
      if (!changed) return false;
      for (const { checkId, met } of rulings) {
        const ruled = conn.prepare(RULE_CHECK).get(met ? 1 : 0, checkId, dispatchId) as { id: number; sliceId: string } | undefined;
        if (!ruled) throw new Error(`This slice has no acceptance check ${checkId} that the tests do not prove`);
        conn.changed('acceptance_checks', ruled.id);
        conn.changed('slices', ruled.sliceId); // the plan view reads a slice's checks through it
      }
      conn.changed('step_dispatches', dispatchId);
      return true;
    });
    if (!written) throw new Error('this session has no review step running to give a verdict on');
    return { verdict };
  }, { shownTo });
}
