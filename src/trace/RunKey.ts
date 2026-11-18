import type { TraceEvent } from './Trace';

/**
 * Which run a journal event belongs to: its ledger run id, else its chat's run, else its
 * session's run. Shared by the Run Theater (`buildTheaterModel`) and the session review
 * (`reviewSession`), so a run has the same id in both. Pure: type imports only.
 */

/** The event types that are grouped into runs; any other type has no run and teaches nothing. */
const KEYED = new Set(['turn.start', 'turn.end', 'turn.cancel', 'handoff.request', 'handoff.session', 'handoff.result', 'handoff.refused', 'handoff.nudge',
  'consult.request', 'consult.result', 'loop.round', 'wf.start', 'wf.stage.start', 'wf.stage.end', 'wf.end', 'perm.ask', 'perm.decided', 'steer', 'steer.delivered', 'spec.signoff']);

/** The types that may start a run; the others only join one already known. */
const CREATES = new Set(['turn.start', 'handoff.request', 'wf.start', 'steer', 'consult.request', 'loop.round']);

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/**
 * A run-key resolver with state. Call it on every event, oldest first: the key of an event
 * depends on earlier ones (which run a chat or a session belongs to is learnt from them), so
 * skipping or reordering events changes the keys. Returns undefined for an event of a type
 * that is not grouped, or one that names no known run and may not start one. Never throws on
 * a malformed entry.
 */
export function createRunKeyResolver(): (ev: TraceEvent) => string | undefined {
  const known = new Set<string>();
  const chatRun = new Map<string, string>();
  const sessionRun = new Map<string, string>();
  return (ev: TraceEvent): string | undefined => {
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || !KEYED.has(ev.type)) { return undefined; }
    const f = ev as Record<string, unknown>;
    const create = CREATES.has(ev.type);
    const runId = str(f.runId);
    const chatId = str(f.chatId);
    const sessionId = str(f.sessionId) ?? str(f.callerSession) ?? str(f.parentSession);
    let key = runId ?? (chatId ? chatRun.get(chatId) ?? chatId : undefined) ?? (sessionId ? sessionRun.get(sessionId) : undefined);
    if (!key && sessionId && create) { key = `session:${sessionId}`; }
    if (!key) { return undefined; }
    if (!known.has(key) && !create) { return undefined; }
    known.add(key);
    if (chatId) { chatRun.set(chatId, key); }
    if (sessionId) { sessionRun.set(sessionId, key); }
    return key;
  };
}
