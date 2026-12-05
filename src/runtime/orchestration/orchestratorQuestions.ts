import type { Item } from '../../shared/contracts/journal';
import type { Dispatch, Gate, Message, Run, Task } from '../../shared/contracts/orchestration';
import type { OwnAnswer } from '../sessions/SessionManager';
import { ok, refuse } from '../store/StoreCore';
import { DISPATCH_TRANSITIONS, TASK_TRANSITIONS, isTerminal } from '../store/transitions';
import type { OrchestratorHost, Reply } from './orchestratorTypes';
import { wake } from './orchestratorMail';

// Gates

/** Blocks a task on a decision. A worker's gate goes to its coordinator; a coordinator's goes to the user. */
export function gateCreate(host: OrchestratorHost, caller: string, input: { taskId: string; question: string; options: string[] }): Reply {
  const { store } = host.deps;
  const task = store.getTask(input.taskId);
  const run = task && store.getRun(task.runId);
  if (!task || !run) {
    return refuse('not_found', `task ${input.taskId} does not exist`);
  }
  const worker = host.dispatchOf(caller);
  const isCoordinator = run.coordinatorSessionId === caller;
  if (!isCoordinator && worker?.task.id !== task.id) {
    return refuse('conflict', 'a gate can be raised by the task\'s worker or by the run\'s coordinator');
  }
  const gate = store.createGate({ taskId: task.id, question: input.question, options: input.options });
  if (!gate.ok) {
    return gate;
  }
  if (task.state !== 'blocked' && TASK_TRANSITIONS[task.state].includes('blocked')) {
    store.setTaskState(task.id, 'blocked');
  }
  if (isCoordinator) {
    host.deps.sessions.askUser(caller, { title: input.question, options: input.options.map((option) => ({ id: option, label: option })), context: { gateId: gate.value.id } });
  } else {
    host.send({ runId: run.id, from: caller, to: run.coordinatorSessionId, type: 'decision_gate', subject: `Decision needed: ${task.title}`, body: `${input.question}\n\nOptions: ${input.options.join(' | ')}\n\nAnswer with gate_resolve (gate ${gate.value.id}).`, payload: { taskId: task.id, gateId: gate.value.id } });
  }
  return ok({ gateId: gate.value.id, state: 'open', next: 'The task is blocked until this is answered. End your turn; the answer will arrive as a new message.' });
}

/** Answers a gate. `by` is the coordinator's session id, or 'user'. The first answer stands. */
export function gateResolve(host: OrchestratorHost, by: string, input: { gateId: string; resolution: string }): Reply {
  const { store } = host.deps;
  const gate = store.getGate(input.gateId);
  const task = gate && store.getTask(gate.taskId);
  const run = task && store.getRun(task.runId);
  if (!gate || !task || !run) {
    return refuse('not_found', `gate ${input.gateId} does not exist`);
  }
  if (by !== 'user' && by !== run.coordinatorSessionId) {
    return refuse('conflict', 'a gate is answered by the run\'s coordinator or by the user');
  }
  const resolved = store.resolveGate(gate.id, { resolution: input.resolution, resolvedBy: by === 'user' ? 'user' : host.nameOf(by) });
  if (!resolved.ok) {
    return resolved;
  }
  unblock(host, task, run, resolved.value, by);
  return ok({ gateId: gate.id, state: 'resolved', resolution: input.resolution });
}

export function unblock(host: OrchestratorHost, task: Task, run: Run, gate: Gate, by: string): void {
  const { store } = host.deps;
  const current = store.getTask(task.id) as Task;
  const active = store.listDispatches(task.id).find((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state));
  if (current.state === 'blocked' && store.listRunGates(run.id).every((other) => other.taskId !== task.id || other.state === 'resolved')) {
    store.setTaskState(task.id, active ? 'dispatched' : 'pending');
    host.readyTasks(run.id);
  }
  // Whoever is waiting on the answer hears it: the worker on the task, or else the coordinator
  const waiting = active?.sessionId ?? run.coordinatorSessionId;
  if (waiting !== by) {
    host.send({ runId: run.id, from: by === 'user' ? 'user' : by, to: waiting, type: 'answer', subject: `Decided: ${task.title}`, body: `${gate.question}\n\nDecision: ${gate.resolution}`, payload: { taskId: task.id, gateId: gate.id, ...(active ? { dispatchId: active.id } : {}) } });
  }
}

/** The user answered a card Relay put up for a tool: a decision that blocks a task (a gate). */
export function userAnswered(host: OrchestratorHost, sessionId: string, question: Item, answer: string | undefined): void {
  if (answer === undefined) {
    return;
  }
  if (question.payload.consent || question.payload.changeReview || question.payload.upkeep || question.payload.workflow || question.payload.ownerGo) {
    return; // a consent card, "keep these changes?", or the owner's go Lead asked for: whoever put it up acts on the answer, and tells the agent
  }
  if (typeof question.payload.gateId === 'string') {
    gateResolve(host, 'user', { gateId: question.payload.gateId, resolution: answer });
    // The coordinator raised it, so the coordinator is who hears the decision
    const gate = host.deps.store.getGate(question.payload.gateId);
    const task = gate && host.deps.store.getTask(gate.taskId);
    if (gate && task && !host.deps.store.listDispatches(task.id).some((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state))) {
      return; // unblock() already wrote to the coordinator
    }
  }
  // (an agent's own question does not come here: its answers are told together, see `ownAnswered`)
  host.later(wake(host, sessionId, `The user answered "${String(question.payload.title ?? '')}":\n\n${answer}`, 'user'));
}

/**
 * The owner answered an agent's own questions: one alone as it always was told; several together as one message,
 * a part for each in the order asked, one they skipped said as skipped. One message starts one reply.
 */
export function ownAnswered(host: OrchestratorHost, sessionId: string, answers: OwnAnswer[]): void {
  const title = (entry: OwnAnswer) => String(entry.question.payload.title ?? '');
  const allFiles = answers.flatMap((entry) => entry.files ?? []);
  const answerText = (entry: OwnAnswer): string => {
    const raw = (entry.answer ?? '').trim();
    const count = entry.files?.length ?? 0;
    if (raw) {
      return raw;
    }
    return count ? `Uploaded ${count} file${count === 1 ? '' : 's'}.` : '';
  };
  const [only] = answers;
  if (answers.length === 1 && only.answer !== undefined) {
    host.later(wake(host, sessionId, `The user answered "${title(only)}":\n\n${answerText(only)}`, 'user', undefined, allFiles.length ? allFiles : undefined));
    return;
  }
  const given = answers.filter((entry) => entry.answer !== undefined).length;
  const parts = answers.map((entry, index) => `${index + 1}. "${title(entry)}"\n${entry.answer !== undefined ? `Answer: ${answerText(entry)}` : 'Skipped: the user gave no answer to this one. Do not take an answer for granted; ask it again only if you cannot go on without it.'}`);
  const lead = answers.length === 1 ? 'The user skipped your question, without answering it:' : given ? `The user answered your ${answers.length} questions together${given < answers.length ? ` (${given} answered, ${answers.length - given} skipped)` : ''}:` : `The user skipped all ${answers.length} of your questions, without answering them:`;
  host.later(
    wake(
      host,
      sessionId,
      `${lead}\n\n${parts.join('\n\n')}`,
      'user',
      answers.map((entry) => ({ question: title(entry), answer: entry.answer !== undefined ? answerText(entry) : null })),
      allFiles.length ? allFiles : undefined,
    ),
  );
}

/**
 * A question to the user, from any agent. Returns at once; the answer starts a new turn. A slice's question is ONE
 * question: asked by a chat that works on no slice (Lead) while that slice's job has it open, nothing new is asked.
 * Its card is shown in the caller's chat as well, linked to the same question, and the caller is told who asked it
 * and that the answer goes to them (`SliceQuestions.repeats`, the one rule for "the same slice").
 */
export function askUser(host: OrchestratorHost, caller: string, input: { question: string; options?: string[]; details?: string[]; slice?: string; upload?: { label?: string; accept?: string; multiple?: boolean; hint?: string } }): Reply {
  const repeated = host.deps.questions?.repeats(caller, { text: [input.question, ...(input.options ?? []), ...(input.details ?? [])].join('\n'), slice: input.slice, titleOf: host.deps.titleOf });
  if (repeated) {
    const { asked, specPath } = repeated;
    const asker = host.deps.journal.getSession(asked.sessionId)?.agentName ?? 'The agent at work on it';
    const title = String(asked.item.payload.title ?? '');
    const shown = host.deps.sessions.showQuestion(caller, { sessionId: asked.sessionId, itemId: asked.item.itemId }, { specPath });
    host.deps.log.info('question.already_asked', { sessionId: caller, by: asked.sessionId, questionId: asked.item.itemId });
    return ok({
      questionId: asked.item.itemId,
      alreadyAsked: true,
      ...(shown.ok ? { shownAs: shown.value.itemId } : {}),
      next: `${asker} already asked this: "${title}". It is waiting for the owner on the slice (${specPath}); their answer goes to ${asker}, and the slice's build carries on with it. Its card is shown in your chat too. Do not ask it again, and do not stop the slice or do its work yourself: end your turn.`,
    });
  }
  const asked = host.deps.sessions.askUser(caller, {
    title: input.question,
    questionKind: input.options?.length ? 'choice' : 'text',
    // (a line on what choosing it means, when the agent gave one: shown quietly under the choice)
    options: (input.options ?? []).map((option, index) => ({ id: option, label: option, ...(input.details?.[index]?.trim() ? { description: input.details[index].trim() } : {}) })),
    ...(input.upload ? { upload: input.upload } : {}),
  });
  return asked.ok ? ok({ questionId: asked.value.itemId, next: 'Asked. End your turn; the user\'s answer will arrive as a new message.' }) : asked;
}

/**
 * For the pipeline: what a worker whose reply has ended is waiting on, when it is waiting and has not walked away.
 * `lead`: a question it asked the chat in charge that has no answer yet (the question's message is given). `owner`:
 * anything else that is open (a card of its own to the owner, a gate, a question that went up to the owner).
 */
export function waitingOn(host: OrchestratorHost, sessionId: string, dispatch: Dispatch): { on: 'owner' } | { on: 'lead'; question: Message } | undefined {
  if (!host.isWaiting(sessionId, dispatch)) {
    return undefined;
  }
  const { store, journal } = host.deps;
  const task = store.getTask(dispatch.taskId) as Task;
  const run = store.getRun(task.runId) as Run;
  const answered = store.inbox(sessionId).filter((message) => message.type === 'answer');
  const question = store.inbox(run.coordinatorSessionId).filter((message) => message.type === 'question' && message.from === sessionId && !answered.some((answer) => answer.sequence > message.sequence)).at(-1);
  const cards = store.listRunGates(task.runId).some((gate) => gate.taskId === task.id && gate.state === 'open') || [sessionId, run.coordinatorSessionId].some((chat) => journal.openQuestions(chat).length > 0);
  return question && !cards ? { on: 'lead', question } : { on: 'owner' };
}

/**
 * For the pipeline: a worker's question that the chat in charge did not answer is answered by Relay, so the worker
 * is never left waiting on nobody: it is told to decide the matter itself and carry on.
 */
export function answerForLead(host: OrchestratorHost, question: Message, body: string): void {
  host.send({ runId: question.runId, from: 'relay', to: question.from, type: 'answer', subject: `Re: ${question.subject}`, body, payload: question.payload, threadId: question.threadId ?? question.id });
}

/** True while the worker has asked something that has not been answered: ending the turn is then right. */
export function isWaiting(host: OrchestratorHost, sessionId: string, dispatch: Dispatch): boolean {
  const { store, journal } = host.deps;
  const task = store.getTask(dispatch.taskId) as Task;
  if (store.listRunGates(task.runId).some((gate) => gate.taskId === task.id && gate.state === 'open')) {
    return true;
  }
  if (journal.openQuestions(sessionId).length > 0) {
    return true;
  }
  const run = store.getRun(task.runId) as Run;
  const asked = store.inbox(run.coordinatorSessionId).filter((message) => message.type === 'question' && message.from === sessionId);
  const answered = store.inbox(sessionId).filter((message) => message.type === 'answer');
  if (asked.some((question) => !answered.some((answer) => answer.sequence > question.sequence))) {
    return true;
  }
  // Its question went up to the owner: the agent in charge answered "hold, I have asked them", and that card is
  // still open in its chat. The worker ending its turn to wait is right; it has not walked away from its task
  // (a question of this go at the task, and a card put to the owner after it: not any old question, nor any old card)
  const mine = asked.filter((question) => question.createdAt >= dispatch.createdAt).at(-1);
  return !!mine && journal.openQuestions(run.coordinatorSessionId).some((item) => item.createdAt >= mine.createdAt);
}
