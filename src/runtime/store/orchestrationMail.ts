import type { Gate, Message, MessageType } from '../../shared/contracts/orchestration';
import { ok, refuse, type Outcome } from './StoreCore';
import { GATE_TRANSITIONS } from './transitions';
import { MESSAGE_COLUMNS, toMessage, type Json, type MessageRow, type OrchestrationStoreHost } from './orchestrationRows';

// Messages

export function sendMessage(
  host: OrchestrationStoreHost,
  input: {
    id?: string;
    runId: string;
    from: string;
    to: string;
    type: MessageType;
    subject: string;
    body: string;
    payload?: Json | null;
    threadId?: string | null;
  },
): Message {
  return host.core.transaction(() => {
    const id = input.id ?? host.core.ids.next();
    host.core.run(
      `INSERT INTO messages (id, run_id, sender, recipient, type, subject, body, payload_json, thread_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.runId,
      input.from,
      input.to,
      input.type,
      input.subject,
      input.body,
      input.payload ? JSON.stringify(input.payload) : null,
      input.threadId ?? null,
      host.core.clock.now(),
    );
    host.core.emit({ table: 'messages', op: 'insert', id, runId: input.runId });
    return host.getMessage(id) as Message;
  });
}

/** A recipient's mail in order of arrival. */
export function inbox(host: OrchestrationStoreHost, to: string, filter: { unreadOnly?: boolean; afterSequence?: number } = {}): Message[] {
  return host.core
    .all<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE recipient = ? AND sequence > ? ${filter.unreadOnly ? 'AND read = 0' : ''} ORDER BY sequence`,
      to,
      filter.afterSequence ?? 0,
    )
    .map(toMessage);
}

export function flagMessage(host: OrchestrationStoreHost, id: string, where: string, set: string, params: number[], already: string): Outcome<Message> {
  return host.core.transaction(() => {
    const before = host.getMessage(id);
    if (!before) {
      return refuse('not_found', `messages ${id} does not exist`);
    }
    const changed = host.core.run(`UPDATE messages SET ${set} WHERE id = ? AND ${where}`, ...params, id);
    if (changed.changes === 0) {
      host.core.log.warn('store.transition_refused', { table: 'messages', id, reason: 'illegal_transition' });
      return refuse('illegal_transition', `message ${id} ${already}`);
    }
    host.core.emit({ table: 'messages', op: 'update', id, runId: before.runId });
    return ok(host.getMessage(id) as Message);
  });
}

// Gates

export function createGate(host: OrchestrationStoreHost, input: { id?: string; taskId: string; question: string; options: string[] }): Outcome<Gate> {
  return host.core.transaction(() => {
    const task = host.getTask(input.taskId);
    if (!task) {
      return refuse('not_found', `tasks ${input.taskId} does not exist`);
    }
    const id = input.id ?? host.core.ids.next();
    host.core.run(
      `INSERT INTO gates (id, task_id, question, options_json, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)`,
      id,
      input.taskId,
      input.question,
      JSON.stringify(input.options),
      host.core.clock.now(),
    );
    host.core.emit({ table: 'gates', op: 'insert', id, runId: task.runId });
    return ok(host.getGate(id) as Gate);
  });
}

/** A gate is answered once; the first answer stands. */
export function resolveGate(host: OrchestrationStoreHost, id: string, answer: { resolution: string; resolvedBy: string }): Outcome<Gate> {
  return host.core.move({
    table: 'gates',
    id,
    to: 'resolved',
    map: GATE_TRANSITIONS,
    read: (key) => host.getGate(key),
    set: { resolution: answer.resolution, resolved_by: answer.resolvedBy, resolved_at: host.core.clock.now() },
    event: (gate) => ({ id: gate.id, runId: host.getTask(gate.taskId)?.runId }),
  });
}
