import { contentsKey, packKnowledge, type TaskKnowledge } from './knowledge';
import type { Session } from '../../shared/contracts/journal';
import type { Message, MessageType } from '../../shared/contracts/orchestration';
import { ok, refuse } from '../store/StoreCore';
import { WAKES, type OrchestratorHost, type Reply } from './orchestratorTypes';

/** Mail and wake-ups, moved out of `Orchestrator`: each takes the orchestrator as its first parameter. */

/** A worker's question to its coordinator. Returns at once; the answer arrives as mail. */
export function ask(host: OrchestratorHost, caller: string, input: { question: string }): Reply {
  const found = host.dispatchOf(caller);
  if (!found) {
    return refuse('conflict', 'you are not working on a dispatch; use ask_user to ask the user');
  }
  const message = host.send({ runId: found.run.id, from: caller, to: found.run.coordinatorSessionId, type: 'question', subject: `Question about: ${found.task.title}`, body: input.question, payload: { taskId: found.task.id, dispatchId: found.dispatch.id } });
  return ok({ messageId: message.id, next: 'Asked. End your turn; the answer will arrive as a new message.' });
}

/** A short progress note to the coordinator. It does not start a turn there. */
/** The job a worker's current task belongs to, when it is working on one. */
export function runOfWorker(host: OrchestratorHost, caller: string): string | undefined {
  return host.dispatchOf(caller)?.run.id;
}

export function status(host: OrchestratorHost, caller: string, input: { text: string }): Reply {
  const found = host.dispatchOf(caller);
  if (!found) {
    return refuse('conflict', 'you are not working on a dispatch');
  }
  host.send({ runId: found.run.id, from: caller, to: found.run.coordinatorSessionId, type: 'status', subject: `Status: ${found.task.title}`, body: input.text, payload: { taskId: found.task.id, dispatchId: found.dispatch.id } });
  return ok({ next: 'Noted. Carry on.' });
}

/** A message to a worker of yours (by dispatch id) or, from a worker, to the coordinator. */
export function sendMail(host: OrchestratorHost, caller: string, input: { to: string; subject: string; body: string }): Reply {
  const target = host.resolveRecipient(caller, input.to);
  if (!target) {
    return refuse('not_found', `${input.to} is not someone you can write to: use a dispatch id of one of your workers, or "coordinator"`);
  }
  const message = host.send({ runId: target.runId, from: caller, to: target.sessionId, type: 'answer', subject: input.subject, body: input.body, payload: target.payload });
  return ok({ messageId: message.id });
}

/** An answer to a message, sent to whoever wrote it. */
export function reply(host: OrchestratorHost, caller: string, input: { messageId: string; body: string }): Reply {
  const original = host.deps.store.getMessage(input.messageId);
  if (!original || original.to !== caller) {
    return refuse('not_found', `message ${input.messageId} was not sent to you`);
  }
  const message = host.send({ runId: original.runId, from: caller, to: original.from, type: 'answer', subject: `Re: ${original.subject}`, body: input.body, payload: original.payload, threadId: original.threadId ?? original.id });
  return ok({ messageId: message.id });
}

/** The caller's unread mail, marked read by this call. */
export function inbox(host: OrchestratorHost, caller: string): Reply {
  const unread = host.deps.store.inbox(caller, { unreadOnly: true });
  for (const message of unread) {
    host.deps.store.markMessageRead(message.id);
  }
  return ok({ messages: unread.map((message) => ({ id: message.id, type: message.type, from: host.nameOf(message.from), subject: message.subject, body: message.body, ...(message.payload ?? {}) })) });
}

// Delivery

export function send(host: OrchestratorHost, input: { runId: string; from: string; to: string; type: MessageType; subject: string; body: string; payload?: Record<string, unknown> | null; threadId?: string | null }): Message {
  const message = host.deps.store.sendMessage(input);
  host.deps.log.info('mail.sent', { runId: input.runId, messageId: message.id, type: input.type, from: input.from, to: input.to });
  host.later(host.deliver(message));
  return message;
}

/** Hands a message to its recipient's session as a turn, now or when the running turn ends. */
export async function deliver(host: OrchestratorHost, message: Message): Promise<void> {
  const { store, sessions, journal } = host.deps;
  if (!WAKES.has(message.type) || store.getMessage(message.id)?.deliveredAt) {
    return;
  }
  const failDispatch = (reason: string) => {
    if (message.type !== 'dispatch' || sessions.closing) {
      return;
    }
    const dispatchId = typeof message.payload?.dispatchId === 'string' ? message.payload.dispatchId : undefined;
    const taskId = typeof message.payload?.taskId === 'string' ? message.payload.taskId : undefined;
    const dispatch = dispatchId ? store.getDispatch(dispatchId) : undefined;
    const task = taskId ? store.getTask(taskId) : undefined;
    if (!dispatch || !task || dispatch.state !== 'ready') {
      return;
    }
    store.setDispatchState(dispatch.id, 'failed', { lastError: reason });
    if (task.state === 'dispatched' || task.state === 'blocked') {
      store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
    }
    host.deps.log.warn('dispatch.not_delivered', { dispatchId: dispatch.id, taskId: task.id, sessionId: message.to, reason });
    if (host.notify(task.id, { kind: 'ended', reason })) {
      return;
    }
    const run = store.getRun(task.runId);
    if (run) {
      host.send({
        runId: run.id,
        from: 'relay',
        to: run.coordinatorSessionId,
        type: 'escalation',
        subject: `${dispatch.agentName} could not be sent its task`,
        body: `The runner for ${dispatch.agentName} exited before task "${task.title}" could be delivered. Start it again with worker_start, or finish the run as failed.`,
        payload: { taskId: task.id, dispatchId: dispatch.id, reason },
      });
    }
  };
  const recipient = journal.getSession(message.to);
  if (!recipient) {
    failDispatch('runner_exited');
    return;
  }
  if (!sessions.isLive(recipient.id)) {
    // Closed only for sitting idle: mail starts it again. So does mail for a worker that was waiting on an
    // answer when the window closed (it still has its task). Closed otherwise: the mail waits for a resume.
    const waitingWorker = message.type === 'answer' && store.listRuns().some((run) => run.state === 'active' && host.activeDispatches(run.id).some((dispatch) => dispatch.state === 'ready' && dispatch.sessionId === recipient.id));
    if (!(sessions.wasRetired(recipient.id) || waitingWorker) || !(await sessions.resume(recipient.id)).ok) {
      failDispatch('runner_exited');
      return;
    }
  }
  if (store.getMessage(message.id)?.deliveredAt) {
    return;
  }
  const ids = ['runId', 'taskId', 'dispatchId', 'gateId'].flatMap((key) => {
    const value = key === 'runId' ? message.runId : message.payload?.[key];
    return typeof value === 'string' ? [`${key.replace('Id', '')}: ${value}`] : [];
  });
  const knowledge = message.type === 'dispatch' ? await knowledgeFor(host, recipient, message) : '';
  if (store.getMessage(message.id)?.deliveredAt) {
    return;
  }
  const text = [`[${message.type}] ${message.subject}`, ...ids, `message: ${message.id}`, '', message.body, ...(knowledge ? ['', knowledge] : [])].join('\n');
  const sent = sessions.send(recipient.id, { source: message.type === 'dispatch' ? 'dispatch' : 'mail', text, from: host.nameOf(message.from) });
  if (sent.ok) {
    store.markMessageDelivered(message.id);
    host.deps.log.info('mail.delivered', { messageId: message.id, to: recipient.id, turnId: sent.value.id });
  } else {
    failDispatch(sessions.isLive(recipient.id) ? 'dispatch_not_delivered' : 'runner_exited');
  }
}

/**
 * The knowledge a worker is given with a task: what the resolver found, less what this chat already
 * has, inside its budget. What was given, and why, is recorded: against the chat (so nothing is sent
 * twice) and on the chat itself (so its card can say "Knowledge: ingest (path rule)").
 */
export async function knowledgeFor(host: OrchestratorHost, recipient: Session, message: Message): Promise<string> {
  const { store, journal, log } = host.deps;
  if (!host.deps.knowledgeForTask) {
    return '';
  }
  const task = typeof message.payload?.taskId === 'string' ? store.getTask(message.payload.taskId) : undefined;
  let offered: TaskKnowledge[] = [];
  try {
    // (found from the task's own words and the files it names; never allowed to hold a task up for long)
    offered = await Promise.race([
      host.deps.knowledgeForTask({ session: recipient, taskText: `${message.subject}\n\n${message.body}`, role: task?.role ?? 'build', folder: recipient.cwd ?? process.cwd() }),
      new Promise<TaskKnowledge[]>((resolve) => setTimeout(() => resolve([]), 6000)),
    ]);
  } catch {
    log.warn('knowledge.resolve_failed', { sessionId: recipient.id });
  }
  if (!offered.length) {
    return '';
  }
  const delivered = store.listKnowledgeDeliveries(recipient.id);
  const packed = packKnowledge(offered, new Map(delivered.map((entry) => [entry.packName, entry.packHash])), store.knowledgeCharacters(recipient.id));
  for (const entry of packed.given.filter((candidate) => candidate.sent !== 'line')) {
    store.recordKnowledgeDelivery({ sessionId: recipient.id, packName: entry.sent === 'contents' ? contentsKey(entry.name) : entry.name, packHash: entry.hash, characters: entry.characters });
  }
  // (asked for again and not sent again: counted, so what was saved can be shown)
  for (const name of packed.alreadyHad) {
    const hash = offered.find((pack) => pack.name === name)?.hash as string;
    store.recordKnowledgeDelivery({ sessionId: recipient.id, packName: delivered.some((entry) => entry.packName === name && entry.packHash === hash) ? name : contentsKey(name), packHash: hash });
  }
  if (packed.given.length) {
    const before = (journal.getSession(recipient.id)?.runner?.knowledge ?? []) as { name: string }[];
    const now = packed.given.map((entry) => ({ name: entry.name, reason: entry.reason, sent: entry.sent }));
    journal.setRunnerInfo(recipient.id, { runner: { ...(journal.getSession(recipient.id)?.runner ?? {}), knowledge: [...before.filter((old) => !now.some((entry) => entry.name === old.name)), ...now] } });
  }
  log.info('knowledge.given', { sessionId: recipient.id, packs: packed.given.length, characters: packed.given.reduce((sum, entry) => sum + entry.characters, 0), alreadyHad: packed.alreadyHad.length });
  return packed.text;
}

export async function deliverPending(host: OrchestratorHost, sessionId: string): Promise<void> {
  for (const message of host.deps.store.inbox(sessionId).filter((candidate) => !candidate.deliveredAt)) {
    await host.deliver(message);
  }
}

/** Tells a chat something from Relay, starting its next turn (what came of a card it put to the owner). Returns at once. */
export function tellChat(host: OrchestratorHost, sessionId: string, text: string): void {
  host.later(wake(host, sessionId, text, 'Relay'));
}

/** Starts a turn in a session with a message that is not mail between agents (the user's answer to a card). */
export async function wake(
  host: OrchestratorHost,
  sessionId: string,
  text: string,
  from: string,
  answers?: { question: string; answer: string | null }[],
  files?: { path: string; name: string; uploadId?: string; size?: number; sha256?: string }[],
): Promise<void> {
  const { sessions } = host.deps;
  if (!sessions.isLive(sessionId) && !(sessions.wasRetired(sessionId) && (await sessions.resume(sessionId)).ok)) {
    return;
  }
  sessions.send(sessionId, { source: 'system', text, from, ...(answers ? { answers } : {}), ...(files?.length ? { files } : {}) });
}

// Lookups

/** Pending tasks whose dependencies are all completed become ready. */
export function readyTasks(host: OrchestratorHost, runId: string): void {
  const tasks = host.deps.store.listTasks(runId);
  const done = new Set(tasks.filter((task) => task.state === 'completed').map((task) => task.id));
  for (const task of tasks) {
    if (task.state === 'pending' && task.dependsOn.every((id) => done.has(id))) {
      host.deps.store.setTaskState(task.id, 'ready');
    }
  }
}
