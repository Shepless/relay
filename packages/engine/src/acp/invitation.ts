import { readOnboarding, writeOnboarding, type SqlConnection } from '@relay-v3/storage';
import { OPEN_QUESTION } from '../views/chat-queue';

const ELIGIBLE = `SELECT 1 FROM turns t JOIN sessions s ON s.id = t.session_id
  JOIN project_settings p ON p.id = 1
  WHERE t.id = ? AND s.id = ? AND s.is_primary_lead = 1 AND p.owners_configured = 0
    AND t.state = 'running' AND (t.source IN ('owner', 'steer', 'retry', 'user') OR (? AND t.source = 'answer'))
    AND NOT EXISTS (SELECT 1 FROM items i WHERE i.session_id = s.id AND i.hidden = 0 AND ${OPEN_QUESTION})`;

const QUESTION = {
  sessionUpdate: 'question', questionKind: 'choice', state: 'open', answer: null,
  title: 'Should I draft a list of this project’s modules for your review? It shows which part of the code handles each job.',
  options: [{ id: '1', label: 'Draft modules' }, { id: '2', label: 'No thanks' }],
} as const;

/** The caller checks onboarding and repository readiness before entering this short write. */
export function inviteOwners(conn: SqlConnection, sessionId: string, turnId: number, insert: (question: typeof QUESTION) => number, explicitProposal = false): boolean {
  return conn.transaction(() => {
    const { state } = readOnboarding(conn);
    if ('ownersInvitedItemId' in state || !conn.prepare(ELIGIBLE).get(turnId, sessionId, Number(explicitProposal))) return false;

    // Keep the receipt across handovers and skipped cards, independently of approval.
    const next = { ...state, ownersInvitedItemId: insert(QUESTION) };
    writeOnboarding(conn, { state: next });
    return true;
  });
}
