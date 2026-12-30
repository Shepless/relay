// The owner's sign-off on acceptance checks no test or project check proves: read by the merge (right after its check
// passes, before anything lands) and by the runner (completing a workflow that has no merge step).
import type { SqlConnection } from '@relay-v3/storage';
import type { UnifiedHold } from './fsm';

const UNRULED_CHECKS = "SELECT group_concat(text, '; ' ORDER BY position) AS unruled FROM acceptance_checks WHERE slice_id = ? AND met = 0";
const OPEN_CHECK = 'SELECT 1 AS open FROM acceptance_checks WHERE slice_id = ? AND met = 0 LIMIT 1';

const CHECKS_UNRULED_PREFIX = 'Confirm these checks before merging:';
/** Holds stored before the plain wording still wait on the same sign-off. */
const LEGACY_CHECKS_UNRULED_PREFIX = 'Checks not ruled:';

/** The slice's unruled checks' text in plan order, joined; null when every check is ruled. */
export function unruledChecks(conn: SqlConnection, sliceId: string): string | null {
  return (conn.prepare(UNRULED_CHECKS).get(sliceId) as { unruled: string | null }).unruled;
}

/** Whether any acceptance check is still unruled: such a slice is checked alone, so its checks are ruled before it lands. */
export function hasOpenCheck(conn: SqlConnection, sliceId: string): boolean {
  return conn.prepare(OPEN_CHECK).get(sliceId) !== undefined;
}

/** The hold that waits for the owner's sign-off on `unruled`. */
export const checksSignOffHold = (unruled: string): UnifiedHold => ({ code: 'owner_requested', reason: `${CHECKS_UNRULED_PREFIX} ${unruled}` });

export const isChecksSignOff = (reason: string): boolean => reason.startsWith(CHECKS_UNRULED_PREFIX) || reason.startsWith(LEGACY_CHECKS_UNRULED_PREFIX);
