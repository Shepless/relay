// The `verdict` tool: a reviewer's one verdict on the review step it was dispatched for, with its summary, its findings
// and its rulings on any of the slice's acceptance checks (a test-proved one included), each kept with its reason, its
// review step and when. All four contract verdicts are accepted, `needs_decision` included (the FSM then holds the slice
// for the owner); anything else is refused, as is an approval that contradicts a `must` finding or a check ruled not met. Everything is written in one transaction: a ruling on a check the slice does not have refuses the whole verdict, and a review of a run with no slice rules none.
import { REVIEW_VERDICTS, type ReviewVerdict } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { MOST_LOOK_CLOSELY, type CheckRuling, type LookClosely } from '../pipeline/dual-review';
import type { ToolCaller, ToolHandler } from './server';

interface Finding { readonly text: string; readonly file?: string; readonly line?: number; readonly severity?: string; readonly defectClass?: string }

/** Whether a dispatch is a review step's, through its primary key. */
const IS_REVIEW = "SELECT 1 AS yes FROM step_dispatches WHERE id = ? AND step_type = 'review'";
const SET_VERDICT = `UPDATE step_dispatches SET verdict = ?1, summary = ?2, findings_json = ?3,
    config_json = CASE
      WHEN ?4 IS NULL AND ?7 IS NULL AND ?8 IS NULL AND config_json IS NULL THEN NULL
      ELSE json_patch(coalesce(config_json, '{}'), json_object('checkRulings', json(?4), 'lookClosely', json(?7), 'defectKeys', json(?8))) -- a null clears the key (RFC 7396)
    END,
    updated_at = ?5
  WHERE id = ?6 AND step_type = 'review' AND ended_at IS NULL
  RETURNING json_extract(config_json, '$.round') IS NOT NULL AS parallel`;
/** Whether the dispatch's run builds a slice: a run Lead coordinates itself has none, so there is no check to rule. */
const HAS_SLICE = 'SELECT r.slice_id IS NOT NULL AS yes FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?';
/** Validates a check key exists on the dispatch's slice without mutating it (parallel reviewers merge rulings in `settleDual`). */
const FIND_CHECK = `SELECT id FROM acceptance_checks
  WHERE check_key = ?1 AND slice_id = (SELECT r.slice_id FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?2)`;
/** A check of the dispatch's slice, ruled met or not by the dispatch's review step, by its key (`acceptance_checks` unique on slice and key). */
const RULE_CHECK = `UPDATE acceptance_checks SET met = ?1, ruled_reason = ?2, ruled_at = ?3,
    ruled_by = (SELECT step_name FROM step_dispatches WHERE id = ?4)
  WHERE check_key = ?5 AND slice_id = (SELECT r.slice_id FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?4)
  RETURNING id, slice_id AS sliceId`;

/** The callouts as given: at most MOST_LOOK_CLOSELY, each naming a file and why, and its line when it has one. */
function lookClosely(raw: unknown): readonly LookClosely[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MOST_LOOK_CLOSELY) throw new Error(`lookClosely is at most ${MOST_LOOK_CLOSELY} hunks`);
  return raw.map((item: Partial<LookClosely> | null, at) => {
    const { file, note, line } = item ?? {};
    if (typeof file !== 'string' || file === '' || typeof note !== 'string' || note === '') throw new Error(`lookClosely[${at}] needs a file and a note`);
    if (line !== undefined && !(Number.isInteger(line) && line >= 1)) throw new Error(`lookClosely[${at}].line must be a positive integer`);
    return { file, note, ...(line === undefined ? {} : { line }) };
  });
}

function isVerdict(value: unknown): value is ReviewVerdict {
  return (REVIEW_VERDICTS as readonly unknown[]).includes(value);
}

/** A finding as the repair step reads it (`findings_json` holds plain lines): its severity and place, then what is wrong. */
const findingLine = ({ text, file, line: at, severity }: Finding): string =>
  [severity ? `[${severity}]` : '', file ? `${file}${at === undefined ? '' : `:${at}`}` : '', text].filter(Boolean).join(' ');
/** A check ruled not met is a finding too, so the repair sees why. */
const unmet = ({ checkId, met, reason }: CheckRuling): string[] => (met ? [] : [`Acceptance check ${checkId} is not met${reason ? `: ${reason}` : ''}`]);

// Keep each reviewer's evidence separate until settlement chooses the primary. Historical findings stay plain lines.
function defectKeys(findings: readonly Finding[], rulings: readonly CheckRuling[]): string[] {
  const keys = new Set<string>();
  for (const { checkId, met } of rulings) {
    if (met) continue;
    if (checkId.length > 128) throw new Error('Unmet check IDs must fit in 128 characters');
    keys.add(`check:${checkId}`);
  }
  if (!keys.size) {
    for (const { severity, defectClass } of findings) {
      if (severity !== 'must') continue;
      if (!defectClass || defectClass.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(defectClass)) {
        throw new Error('Each must finding without an unmet check needs a lowercase defectClass such as stale-cache-read (up to 64 characters)');
      }
      keys.add(`class:${defectClass}`);
    }
  }
  if (keys.size > 32) throw new Error('A verdict can identify at most 32 distinct blockers');
  return [...keys].sort();
}

/** Why an approval is refused: it names a blocking finding or an unmet check, so `changes_needed` is the verdict that fits. Null when the verdict is consistent. */
function contradiction(verdict: ReviewVerdict, findings: readonly Finding[], rulings: readonly CheckRuling[]): string | null {
  if (verdict !== 'approve' && verdict !== 'approve_with_fixes') return null;
  const unmetCheck = rulings.find((ruling) => !ruling.met);
  if (unmetCheck) return `Cannot give "${verdict}" while acceptance check ${unmetCheck.checkId} is ruled not met; use "changes_needed" or "needs_decision".`;
  if (findings.some((finding) => finding.severity === 'must')) return `Cannot give "${verdict}" with a "must" finding; use "changes_needed", or mark non-blocking polish "small".`;
  return null;
}

/** Applies check rulings immediately for a single review; for a parallel lane, validates keys so `settleDual` applies their deterministic merge. */
function recordChecks(conn: SqlConnection, dispatchId: string, parallel: boolean, rulings: readonly CheckRuling[], at: number): void {
  if (parallel) {
    const find = conn.prepare(FIND_CHECK);
    for (const { checkId } of rulings) if (!find.get(checkId, dispatchId)) throw new Error(`This slice has no acceptance check ${checkId}`);
    return;
  }
  const rule = conn.prepare(RULE_CHECK);
  for (const { checkId, met, reason } of rulings) {
    const ruled = rule.get(met ? 1 : 0, reason ?? null, at, dispatchId, checkId) as { id: number; sliceId: string } | undefined;
    if (!ruled) throw new Error(`This slice has no acceptance check ${checkId}`);
    conn.changed('acceptance_checks', ruled.id);
    conn.changed('slices', ruled.sliceId); // the plan view reads a slice's checks through it
  }
}

/** The handler, recording the verdict on the caller's running review dispatch: shown only to a review step's session. */
export function verdictTool(conn: SqlConnection, now: () => number = Date.now): ToolHandler {
  const shownTo = ({ dispatchId }: ToolCaller): boolean => dispatchId !== null && conn.prepare(IS_REVIEW).get(dispatchId) !== undefined;
  return Object.assign((args: Readonly<Record<string, unknown>>, caller: ToolCaller) => {
    const { verdict } = args;
    if (!isVerdict(verdict)) throw new Error(`verdict must be one of ${REVIEW_VERDICTS.join(', ')}`);
    const summary = typeof args.summary === 'string' ? args.summary : null;
    const rulings = (args.checks ?? []) as readonly CheckRuling[];
    const raw = (args.findings ?? []) as readonly Finding[];
    const looks = lookClosely(args.lookClosely);
    const refused = contradiction(verdict, raw, rulings);
    if (refused) throw new Error(refused);
    const { dispatchId } = caller;
    const written = dispatchId !== null && conn.transaction(() => {
      const hasSlice = (conn.prepare(HAS_SLICE).get(dispatchId) as { yes: number } | undefined)?.yes === 1;
      const keys = hasSlice ? defectKeys(raw, rulings) : [];
      const findings = [...raw.map(findingLine), ...rulings.flatMap(unmet)];
      const at = now();
      const row = conn.prepare(SET_VERDICT).get(
        verdict, summary, findings.length > 0 ? JSON.stringify(findings) : null, rulings.length > 0 ? JSON.stringify(rulings) : null, at, dispatchId,
        looks.length > 0 ? JSON.stringify(looks) : null, keys.length > 0 ? JSON.stringify(keys) : null,
      ) as { parallel: number } | undefined;
      if (!row) return false;
      if (hasSlice) recordChecks(conn, dispatchId, row.parallel === 1, rulings, at);
      conn.changed('step_dispatches', dispatchId);
      return true;
    });
    if (!written) throw new Error('this session has no review step running to give a verdict on');
    return { verdict };
  }, { shownTo });
}
