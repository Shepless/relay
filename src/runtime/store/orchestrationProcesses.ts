import type { Proposal } from '../../shared/contracts/runtimeApi';
import type { DispatchState, KnowledgeDelivery, ProcessRecord, ProcessState } from '../../shared/contracts/orchestration';
import { ok, refuse, type Outcome } from './StoreCore';
import { PROCESS_TRANSITIONS } from './transitions';
import { PROCESS_COLUMNS, type OrchestrationStoreHost } from './orchestrationRows';

export interface OrchestrationRecoveryCounts {
  dispatchesUnknown: number;
  checksInterrupted: number;
}

// Processes

/**
 * Records a child process before it is used, with the Relay home that started it (`home`). The same pid and start
 * time cannot be recorded twice.
 */
export function recordProcess(host: OrchestrationStoreHost, input: { id?: string; pid: number; startedAt: number; commandHash: string; sessionId?: string | null; home?: string | null }): Outcome<ProcessRecord> {
  return host.core.transaction(() => {
    const twin = host.core.get<{ id: string }>('SELECT id FROM processes WHERE pid = ? AND started_at = ?', input.pid, input.startedAt);
    if (twin) {
      return refuse('conflict', `process ${input.pid} started at ${input.startedAt} is already recorded (${twin.id})`);
    }
    const id = input.id ?? host.core.ids.next();
    host.core.run(
      `INSERT INTO processes (id, pid, started_at, command_hash, session_id, state, recorded_at, home) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
      id,
      input.pid,
      input.startedAt,
      input.commandHash,
      input.sessionId ?? null,
      host.core.clock.now(),
      input.home ?? null,
    );
    host.core.emit({ table: 'processes', op: 'insert', id, sessionId: input.sessionId ?? undefined });
    return ok(host.getProcess(id) as ProcessRecord);
  });
}

export function listProcesses(host: OrchestrationStoreHost, filter: { sessionId?: string; state?: ProcessState } = {}): ProcessRecord[] {
  // (each filter given is its own term, never `?1 IS NULL OR ...`, which stops SQLite using the indexes)
  const terms: [string, string][] = [];
  if (filter.sessionId !== undefined) {
    terms.push(['session_id = ?', filter.sessionId]);
  }
  if (filter.state !== undefined) {
    terms.push(['state = ?', filter.state]);
  }
  const where = terms.length === 0 ? '' : `WHERE ${terms.map(([sql]) => sql).join(' AND ')}`;
  return host.core.all<ProcessRecord>(`SELECT ${PROCESS_COLUMNS} FROM processes ${where} ORDER BY recorded_at, rowid`, ...terms.map(([, value]) => value));
}

export function setProcessState(host: OrchestrationStoreHost, id: string, to: ProcessState): Outcome<ProcessRecord> {
  return host.core.move({
    table: 'processes',
    id,
    to,
    map: PROCESS_TRANSITIONS,
    read: (key) => host.getProcess(key),
    set: to === 'exited' ? { closed_at: host.core.clock.now() } : {},
    event: (process) => ({ id: process.id, sessionId: process.sessionId ?? undefined }),
  });
}

// Suggestions for the project's knowledge

export function createProposal(host: OrchestrationStoreHost, input: { kind: 'note' | 'topic'; agent: string; sessionId: string | null; topic?: string; title?: string; text: string; why?: string }): Proposal {
  const id = host.core.ids.next();
  host.core.run(
    `INSERT INTO proposals (id, kind, agent, session_id, payload_json, state, created_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?)`,
    id,
    input.kind,
    input.agent,
    input.sessionId,
    JSON.stringify({ topic: input.topic ?? null, title: input.title ?? null, text: input.text, why: input.why ?? null }),
    host.core.clock.now(),
  );
  host.core.emit({ table: 'proposals', op: 'insert', id });
  return host.listProposals().find((proposal) => proposal.id === id) as Proposal;
}

/** The suggestions still waiting for the user, oldest first. */
export function listProposals(host: OrchestrationStoreHost): Proposal[] {
  return host.core
    .all<{ id: string; kind: 'note' | 'topic'; agent: string; sessionId: string | null; payloadJson: string; createdAt: number }>(`SELECT id, kind, agent, session_id AS sessionId, payload_json AS payloadJson, created_at AS createdAt FROM proposals WHERE state = 'waiting' ORDER BY created_at, rowid`)
    .map(({ payloadJson, ...row }) => ({ ...row, ...(JSON.parse(payloadJson) as { topic: string | null; title: string | null; text: string; why: string | null }) }));
}

/** Settles a waiting suggestion once; false when it was not waiting. */
export function resolveProposal(host: OrchestrationStoreHost, id: string, state: 'accepted' | 'rejected'): boolean {
  const changed = host.core.run(`UPDATE proposals SET state = ?, resolved_at = ? WHERE id = ? AND state = 'waiting'`, state, host.core.clock.now(), id);
  if (changed.changes > 0) {
    host.core.emit({ table: 'proposals', op: 'update', id });
  }
  return changed.changes > 0;
}

// Knowledge deliveries

/**
 * Records that a session was given a pack at a given hash. Returns `false` when that session
 * already has that pack at that hash, in which case the pack must not be sent again.
 */
export function recordKnowledgeDelivery(host: OrchestrationStoreHost, input: { sessionId: string; packName: string; packHash: string; characters?: number }): boolean {
  return host.core.transaction(() => {
    const changed = host.core.run(
      `INSERT OR IGNORE INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at, characters) VALUES (?, ?, ?, ?, ?)`,
      input.sessionId,
      input.packName,
      input.packHash,
      host.core.clock.now(),
      input.characters ?? 0,
    );
    if (changed.changes === 0) {
      // Asked for again and not sent again: counted, so what was saved can be shown
      host.core.run('UPDATE knowledge_deliveries SET skipped = skipped + 1 WHERE session_id = ? AND pack_name = ? AND pack_hash = ?', input.sessionId, input.packName, input.packHash);
      return false;
    }
    host.core.emit({ table: 'knowledge_deliveries', op: 'insert', id: `${input.sessionId}:${input.packName}`, sessionId: input.sessionId });
    return true;
  });
}

export function listKnowledgeDeliveries(host: OrchestrationStoreHost, sessionId: string): KnowledgeDelivery[] {
  return host.core.all<KnowledgeDelivery>(
    `SELECT session_id AS sessionId, pack_name AS packName, pack_hash AS packHash, delivered_at AS deliveredAt
       FROM knowledge_deliveries WHERE session_id = ? ORDER BY delivered_at, rowid`,
    sessionId,
  );
}

// Recovery

/**
 * Run once when the store opens after a restart. A dispatch caught while starting or stopping is
 * not known to have done either, so it becomes `start_unknown` or `stop_unknown`; a check that was
 * running becomes `interrupted`. Nothing is marked succeeded, stopped or passed.
 */
export function recover(host: OrchestrationStoreHost): OrchestrationRecoveryCounts {
  return host.core.transaction(() => {
    const dispatches = host.core.all<{ id: string; state: DispatchState }>(`SELECT id, state FROM dispatches WHERE state IN ('starting', 'stopping')`);
    for (const dispatch of dispatches) {
      host.setDispatchState(dispatch.id, dispatch.state === 'starting' ? 'start_unknown' : 'stop_unknown');
    }
    // (an adding cut off by the close is not under way any more: it is tried again)
    host.core.run(`UPDATE runs SET landing_json = NULL WHERE landing_json LIKE '%"state":"adding"%' OR landing_json LIKE '%"state":"waiting"%'`);
    const checks = host.core.all<{ id: string }>(`SELECT id FROM checks WHERE state = 'running'`);
    for (const check of checks) {
      host.finishCheck(check.id, 'interrupted');
    }
    // Loops that were running: whoever starts the runtime picks them up or ends them (see Runtime.start)
    host.lastRecovery = { loops: host.core.all<{ id: string }>(`SELECT id FROM loops WHERE state = 'running'`).map((loop) => loop.id) };
    return { dispatchesUnknown: dispatches.length, checksInterrupted: checks.length };
  });
}
