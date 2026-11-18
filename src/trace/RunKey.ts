import type { TraceEvent } from './Trace';

/**
 * Which run a journal event belongs to: its ledger run id, else its chat's run, else (for an
 * `@relay` turn without those) its caller's, parent's or hand-off's run before its own session's.
 * Shared by the Run Theater (`buildTheaterModel`) and the session review (`reviewSession`), so a
 * run has the same id in both. Pure: type imports only.
 */

/** The event types that are grouped into runs; any other type has no run and teaches nothing. */
const KEYED = new Set(['turn.start', 'turn.end', 'turn.cancel', 'handoff.request', 'handoff.session', 'handoff.result', 'handoff.refused', 'handoff.nudge',
  'consult.request', 'consult.result', 'loop.round', 'wf.start', 'wf.stage.start', 'wf.stage.end', 'wf.end', 'perm.ask', 'perm.decided', 'steer', 'steer.delivered', 'spec.signoff']);

/** The types that may start a run; the others only join one already known. */
const CREATES = new Set(['turn.start', 'handoff.request', 'wf.start', 'steer', 'consult.request', 'loop.round']);

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export interface RunKeyResolver {
  (ev: TraceEvent): string | undefined;
  /** The run key a session worked in, if any (for focusing the Run Theater by a session id). */
  runOfSession(sessionId: string): string | undefined;
}

/**
 * A run-key resolver with state. Call it on every event, oldest first: the key of an event
 * depends on earlier ones (which run a chat, session or hand-off belongs to is learnt from them),
 * so skipping or reordering events changes the keys. Without a ledger run or chat, a delegated
 * event joins its caller's run (caller, parent, hand-off) before its own session's: the child's
 * session may be new, or may have worked in another run earlier. Returns undefined for an event
 * of a type that is not grouped, or one that names no known run and may not start one. Never
 * throws on a malformed entry.
 */
export function createRunKeyResolver(): RunKeyResolver {
  const known = new Set<string>();
  const chatRun = new Map<string, string>();
  const sessionRun = new Map<string, string>();
  /** Hand-off id -> run key, so a hand-off's later events find the run its request opened. */
  const handoffRun = new Map<string, string>();
  const resolve = (ev: TraceEvent): string | undefined => {
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string' || !KEYED.has(ev.type)) { return undefined; }
    const f = ev as Record<string, unknown>;
    const create = CREATES.has(ev.type);
    const runId = str(f.runId);
    const chatId = str(f.chatId);
    const own = str(f.sessionId);
    const caller = str(f.callerSession);
    const parent = str(f.parentSession);
    const handoff = str(f.handoff);
    let key = runId ?? (chatId ? chatRun.get(chatId) ?? chatId : undefined)
      ?? (caller ? sessionRun.get(caller) : undefined)
      ?? (parent && parent !== own ? sessionRun.get(parent) : undefined)
      ?? (handoff ? handoffRun.get(handoff) : undefined)
      ?? (own ? sessionRun.get(own) : undefined);
    const sessionId = own ?? caller ?? parent;
    if (!key && sessionId && create) { key = `session:${sessionId}`; }
    if (!key) { return undefined; }
    if (!known.has(key) && !create) { return undefined; }
    known.add(key);
    if (chatId) { chatRun.set(chatId, key); }
    if (sessionId) { sessionRun.set(sessionId, key); }
    for (const s of [caller, parent]) { if (s && !sessionRun.has(s)) { sessionRun.set(s, key); } }
    if (handoff && ev.type === 'handoff.request') { handoffRun.set(handoff, key); }
    return key;
  };
  return Object.assign(resolve, { runOfSession: (id: string) => sessionRun.get(id) });
}
