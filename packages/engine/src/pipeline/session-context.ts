// The one answer to "which folder does a chat's work run in, and who hears how it ended". Read at each use and never held
// across an await, so it follows a handover, a discard or a lost workspace.
import { existsSync } from 'node:fs';
import { pairedSessionSql, type SqlConnection } from '@relay-v3/storage';
import { pairingFolder } from '../acp/pairing-place';
import type { Worktrees } from '../git/worktrees';

const CHAT = `SELECT is_primary_lead AS lead, ${pairedSessionSql('sessions.id')} AS paired FROM sessions WHERE id = ?`;
const OWN_PLAYBOOK = `SELECT 1 FROM runs WHERE id = ? AND lead_session_id = ?
  AND slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'thinking'`;

interface SessionExecutionContext {
  /** `lead` also when there is no owning chat. */
  readonly kind: 'lead' | 'conversation';
  readonly sessionId: string | null;
  /** The chat's workspace folder, else the repository. Not to be used when `missingWorkspace`. */
  readonly workingDir: string;
  readonly isPaired: boolean;
  /** The chat has a workspace that is discarded or gone: its work must not move to the repository. */
  readonly missingWorkspace: boolean;
}

export function resolveSessionExecutionContext(
  conn: Pick<SqlConnection, 'prepare'>, worktrees: { readonly project: Pick<Worktrees['project'], 'repoDir'> }, sessionId: string | null,
): SessionExecutionContext {
  const chat = sessionId === null ? undefined : conn.prepare(CHAT).get(sessionId) as { lead: number; paired: number } | undefined;
  const isPaired = chat?.paired === 1;
  const folder = isPaired ? pairingFolder(conn, sessionId!) : null;
  const live = folder !== null && existsSync(folder) ? folder : null;
  return {
    kind: chat && chat.lead !== 1 ? 'conversation' : 'lead',
    sessionId,
    workingDir: live ?? worktrees.project.repoDir,
    isPaired,
    missingWorkspace: isPaired && live === null,
  };
}

/** Whether chat `sessionId` owns playbook run `runId`: what a chat other than Lead may read and stop. */
export function ownsPlaybookRun(conn: Pick<SqlConnection, 'prepare'>, runId: string, sessionId: string): boolean {
  return conn.prepare(OWN_PLAYBOOK).get(runId, sessionId) !== undefined;
}
