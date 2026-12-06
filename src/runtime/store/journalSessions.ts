import type { Session, SessionState, Turn, TurnSource, TurnState } from '../../shared/contracts/journal';
import { ok, refuse, type Outcome } from './StoreCore';
import { SESSION_TRANSITIONS, TURN_TRANSITIONS, isTerminal } from './transitions';
import { upsertItem } from './journalItems';
import type { JournalStoreHost, RecoveryCounts } from './journalTypes';

export function createSession(
  host: JournalStoreHost,
  input: {
    id?: string;
    agentName: string;
    runnerKind: string;
    cwd?: string | null;
    worktreeId?: string | null;
    parentSessionId?: string | null;
    dispatchId?: string | null;
    /** A chat of Relay's own (reading usage): left out of every list. */
    internal?: boolean;
  },
): Session {
  return host.core.transaction(() => {
    const id = input.id ?? host.core.ids.next();
    const now = host.core.clock.now();
    host.core.run(
      `INSERT INTO sessions (id, agent_name, runner_kind, cwd, worktree_id, parent_session_id, dispatch_id, internal, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
      id,
      input.agentName,
      input.runnerKind,
      input.cwd ?? null,
      input.worktreeId ?? null,
      input.parentSessionId ?? null,
      input.dispatchId ?? null,
      input.internal ? 1 : 0,
      now,
      now,
    );
    host.core.emit({ table: 'sessions', op: 'insert', id, sessionId: id });
    return host.getSession(id) as Session;
  });
}

/**
 * Marks a chat as done (`at`), or opens it again (null). This is the user's own flag: it stops
 * nothing, removes nothing and does not count as activity in the chat.
 */
export function setDone(host: JournalStoreHost, id: string, at: number | null): Outcome<Session> {
  return host.core.transaction(() => {
    const changed = host.core.run('UPDATE sessions SET done_at = ? WHERE id = ?', at, id);
    if (changed.changes === 0) {
      return refuse('not_found', `sessions ${id} does not exist`);
    }
    host.core.emit({ table: 'sessions', op: 'update', id, sessionId: id });
    return ok(host.getSession(id) as Session);
  });
}

export function setSessionState(host: JournalStoreHost, id: string, to: SessionState): Outcome<Session> {
  return host.core.move({
    table: 'sessions',
    id,
    to,
    map: SESSION_TRANSITIONS,
    read: (key) => host.getSession(key),
    set: { updated_at: host.core.clock.now() },
    event: (session) => ({ id: session.id, sessionId: session.id }),
  });
}

/** Records the runner's own id for the session (which a later resume needs) and what the runner reported about itself. */
/** `quiet`: facts kept about a chat (its name, who began it) that are not news: when it last changed stays as it was. */
/**
 * `kind: 'context'`: only how full the agent's memory is (`runner.context`), which comes with every reading of its use,
 * many times a turn. Said in the change so the views that do not show it are not made again (`contextOnly`,
 * src/plan/views.ts). It still moves when the chat last changed: that is how a working agent is known not to be silent.
 */
export function setRunnerInfo(host: JournalStoreHost, id: string, info: { runnerSessionId?: string; runner?: Record<string, unknown> }, quiet = false, kind?: 'context'): Outcome<Session> {
  return host.core.transaction(() => {
    const changed = host.core.run(
      'UPDATE sessions SET runner_session_id = COALESCE(?, runner_session_id), runner_json = COALESCE(?, runner_json), updated_at = COALESCE(?, updated_at) WHERE id = ?',
      info.runnerSessionId ?? null,
      info.runner ? JSON.stringify(info.runner) : null,
      quiet ? null : host.core.clock.now(),
      id,
    );
    if (changed.changes === 0) {
      return refuse('not_found', `sessions ${id} does not exist`);
    }
    host.core.emit({ table: 'sessions', op: 'update', id, sessionId: id, ...(kind ? { kind } : {}) });
    return ok(host.getSession(id) as Session);
  });
}

/** The chats (not Relay's own) whose last turn is the one a usage limit stopped, as `runner.limited` says (`limited_turn_id`, which the store keeps from it): by its index `sessions_limited` (`+` keeps SQLite from walking every chat by `sessions_internal_created`). */
export function limitedSessionIds(host: Pick<JournalStoreHost, 'core'>): string[] {
  return host.core
    .all<{ id: string }>(
      `SELECT s.id FROM sessions s WHERE s.limited_turn_id IS NOT NULL AND +s.internal = 0
         AND s.limited_turn_id = (SELECT t.id FROM turns t WHERE t.session_id = s.id ORDER BY t.ordinal DESC LIMIT 1)
       ORDER BY s.created_at, s.rowid`,
    )
    .map((row) => row.id);
}

/**
 * Records a turn, whatever started it. It starts `queued`; `setTurnState(id, 'running')` starts it,
 * which is refused while another turn of the session is running.
 */
export function createTurn(host: JournalStoreHost, input: { id?: string; sessionId: string; source: TurnSource }): Outcome<Turn> {
  return host.core.transaction(() => {
    if (!host.getSession(input.sessionId)) {
      return refuse('not_found', `sessions ${input.sessionId} does not exist`);
    }
    const id = input.id ?? host.core.ids.next();
    const next = host.core.get<{ n: number }>('SELECT COALESCE(MAX(ordinal), 0) + 1 AS n FROM turns WHERE session_id = ?', input.sessionId) as { n: number };
    host.core.run(
      `INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)`,
      id,
      input.sessionId,
      next.n,
      input.source,
      host.core.clock.now(),
    );
    host.core.emit({ table: 'turns', op: 'insert', id, sessionId: input.sessionId });
    return ok(host.getTurn(id) as Turn);
  });
}

/** A turn ends in exactly one terminal state, written once. A user stop is `stopped`, not a failure. */
export function setTurnState(host: JournalStoreHost, id: string, to: TurnState, detail: { stopReason?: string } = {}): Outcome<Turn> {
  const now = host.core.clock.now();
  // (the end state and the steps it finishes are one write: a turn is never left ended with its steps still going)
  return host.core.transaction(() => {
    const moved = host.core.move({
      table: 'turns',
      id,
      to,
      map: TURN_TRANSITIONS,
      read: (key) => host.getTurn(key),
      guard: (turn) => {
        if (to !== 'running') {
          return undefined;
        }
        const running = host.core.get<{ id: string }>(`SELECT id FROM turns WHERE session_id = ? AND state = 'running'`, turn.sessionId);
        return running ? `turn ${running.id} of session ${turn.sessionId} is still running` : undefined;
      },
      set: to === 'running' ? { started_at: now } : isTerminal(TURN_TRANSITIONS, to) ? { ended_at: now, stop_reason: detail.stopReason ?? null } : {},
      event: (turn) => ({ id: turn.id, sessionId: turn.sessionId }),
    });
    // (a turn that ended other than normally leaves no step still going: what it had under way is finished as stopped)
    if (moved.ok && (to === 'stopped' || to === 'failed' || to === 'interrupted')) {
      finishSteps(host, moved.value.sessionId, id);
    }
    return moved;
  });
}

/** The steps (`tool_call`) of a turn still pending or running are finished as stopped. Returns how many. */
export function finishSteps(host: JournalStoreHost, sessionId: string, turnId: string): number {
  const open = host.core.all<{ itemId: string }>(
    `SELECT item_id AS itemId FROM items WHERE session_id = ? AND turn_id = ? AND kind = 'tool_call' AND COALESCE(json_extract(payload_json, '$.state'), 'pending') IN ('pending', 'running', 'in_progress')`,
    sessionId,
    turnId,
  );
  for (const { itemId } of open) {
    upsertItem(host, { sessionId, itemId, kind: 'tool_call', mode: 'merge', payload: { state: 'stopped' } });
  }
  return open.length;
}

/**
 * Takes back a message that is still waiting to be sent (its turn `queued`): the turn and what it holds go, and the
 * message's text is given back. Undefined when it is no longer waiting (it was sent the moment before).
 */
export function dropQueued(host: JournalStoreHost, sessionId: string, turnId: string): string | undefined {
  return host.core.transaction(() => {
    const turn = host.getTurn(turnId);
    if (!turn || turn.sessionId !== sessionId || turn.state !== 'queued') {
      return undefined;
    }
    const message = host.listTurnItems(turnId).find((item) => item.kind === 'user_message');
    host.core.run('DELETE FROM items WHERE turn_id = ?', turnId);
    host.core.run('DELETE FROM turns WHERE id = ?', turnId);
    host.core.emit({ table: 'turns', op: 'update', id: turnId, sessionId });
    host.core.emit({ table: 'items', op: 'update', id: message?.itemId ?? turnId, sessionId, kind: 'user_message' });
    return typeof message?.payload.text === 'string' ? message.payload.text : '';
  });
}

/** Saves the composer's text. No change event: only the view that typed it shows it. */
export function setDraft(host: JournalStoreHost, sessionId: string, text: string): void {
  if (text) {
    host.core.run(
      'INSERT INTO drafts (session_id, text, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
      sessionId,
      text,
      host.core.clock.now(),
    );
  } else {
    host.core.run('DELETE FROM drafts WHERE session_id = ?', sessionId);
  }
}

/**
 * Run once when the store opens after a restart: nothing that was in flight is known to have
 * finished, so running turns and live sessions become `interrupted`, and idle sessions are closed.
 * Queued turns stay queued.
 * Nothing is marked ended or succeeded, and nothing is resumed.
 */
export function recover(host: JournalStoreHost): RecoveryCounts {
  return host.core.transaction(() => {
    const turns = host.core.all<{ id: string }>(`SELECT id FROM turns WHERE state = 'running'`);
    for (const turn of turns) {
      setTurnState(host, turn.id, 'interrupted', { stopReason: 'host_restart' });
    }
    const sessions = host.core.all<{ id: string }>(`SELECT id FROM sessions WHERE state IN ('starting', 'working', 'needs_user')`);
    for (const session of sessions) {
      setSessionState(host, session.id, 'interrupted');
    }
    // A chat that was idle has no runner any more either: it is closed, so nothing shows it as ready to
    // take a message. It keeps its history and is continued like any closed chat.
    const idle = host.core.all<{ id: string }>(`SELECT id FROM sessions WHERE state = 'idle'`);
    for (const session of idle) {
      setSessionState(host, session.id, 'stopped');
    }
    // (steps left going by a turn that ended other than normally before that was done at its end: finished now)
    for (const turn of host.core.all<{ id: string; sessionId: string }>(
      `SELECT DISTINCT t.id, t.session_id AS sessionId FROM turns t JOIN items i ON i.turn_id = t.id AND i.session_id = t.session_id
         WHERE t.state IN ('stopped', 'failed', 'interrupted') AND i.kind = 'tool_call' AND COALESCE(json_extract(i.payload_json, '$.state'), 'pending') IN ('pending', 'running', 'in_progress')`,
    )) {
      finishSteps(host, turn.sessionId, turn.id);
    }
    host.lastRecovery = { interrupted: sessions.map((session) => session.id), closed: idle.map((session) => session.id) };
    return { turnsInterrupted: turns.length, sessionsInterrupted: sessions.length, sessionsClosed: idle.length };
  });
}
