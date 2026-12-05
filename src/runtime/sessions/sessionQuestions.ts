import type { QuestionAnswer, QuestionUpload, UploadedFileRef } from '../../shared/contracts/items';
import type { Item } from '../../shared/contracts/journal';
import { DISMISS } from '../../shared/needs';
import { linkOf, ownQuestion } from '../../shared/questions';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { OwnAnswer, SessionHost } from './sessionTypes';

/**
 * How a chat asks the owner something and takes the answer (`SessionManager`'s question-and-answer group): cards
 * Relay asks, cards that show another chat's question, answers, dismissals and withdrawals, and an agent's own
 * questions told back to it together.
 */

export function normalizeFileRef(file: UploadedFileRef): UploadedFileRef {
  return {
    path: file.path,
    name: file.name,
    ...(file.uploadId ? { uploadId: file.uploadId } : {}),
    ...(typeof file.size === 'number' ? { size: file.size } : {}),
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
  };
}

/**
 * Asks the user something on a session's behalf, from a tool rather than from the runner. The card
 * stays open after the asking turn ends; the answer is handed to `onRuntimeAnswer` listeners.
 */
export function askUser(manager: SessionHost, sessionId: string, question: { title: string; options: { id: string; label: string; description?: string }[]; questionKind?: 'choice' | 'text'; upload?: QuestionUpload; context?: Record<string, unknown> }): Outcome<Item> {
  const { journal } = manager.deps;
  if (!journal.getSession(sessionId)) {
    return refuse('not_found', `session ${sessionId} does not exist`);
  }
  const asked = journal.upsertItem({
    sessionId,
    turnId: manager.live.get(sessionId)?.turnId ?? null,
    kind: 'question',
    payload: { questionKind: question.questionKind ?? 'choice', title: question.title, options: question.options, state: 'open', origin: 'runtime', ...(question.upload ? { upload: question.upload } : {}), ...(question.context ?? {}) },
  });
  if (asked.ok) {
    journal.upsertItem({ sessionId, itemId: asked.value.itemId, kind: 'question', mode: 'merge', payload: { questionId: asked.value.itemId } });
    const state = journal.getSession(sessionId)?.state;
    if (state === 'working' || state === 'idle') {
      journal.setSessionState(sessionId, 'needs_user');
    }
  }
  return asked.ok ? ok(journal.getItem(sessionId, asked.value.itemId) as Item) : asked;
}

/**
 * Shows, in a chat, the card of a question asked in another (`linkedTo`): the same question, in one more place. Its
 * answer is the question's own (`answer` passes it on), so the agent that asked it gets it, and the card here closes
 * with it. Nothing is asked of the owner twice: it is no second thing in any list.
 */
export function showQuestion(manager: SessionHost, sessionId: string, of: { sessionId: string; itemId: string }, context: Record<string, unknown> = {}): Outcome<Item> {
  const { journal } = manager.deps;
  const original = journal.getItem(of.sessionId, of.itemId);
  if (!journal.getSession(sessionId) || original?.kind !== 'question') {
    return refuse('not_found', `question ${of.itemId} of session ${of.sessionId} does not exist`);
  }
  const asker = journal.getSession(of.sessionId)?.agentName ?? 'An agent';
  const shown = journal.upsertItem({
    sessionId,
    turnId: manager.live.get(sessionId)?.turnId ?? null,
    kind: 'question',
    payload: { questionKind: original.payload.questionKind ?? 'choice', title: original.payload.title, options: original.payload.options ?? [], ...(original.payload.upload ? { upload: original.payload.upload } : {}), state: original.payload.state, origin: 'runtime', linkedTo: { sessionId: of.sessionId, questionId: of.itemId }, askedBy: asker, ...context },
  });
  if (shown.ok) {
    journal.upsertItem({ sessionId, itemId: shown.value.itemId, kind: 'question', mode: 'merge', payload: { questionId: shown.value.itemId } });
  }
  return shown.ok ? ok(journal.getItem(sessionId, shown.value.itemId) as Item) : shown;
}

/**
 * Withdraws open questions nobody needs answered any more (their slice was stopped, put back to Planned, or merged):
 * each leaves every list and card, the cards that show it close with it, and the chat it was asked in says so in
 * one quiet line. Nothing is told to the agent that asked: its work is not going on.
 */
export function withdraw(manager: SessionHost, questions: { sessionId: string; item: Item }[], why: string): number {
  const { journal } = manager.deps;
  let count = 0;
  const chats = new Set<string>();
  for (const { sessionId, item } of questions) {
    const now = journal.getItem(sessionId, item.itemId);
    if (now?.kind !== 'question' || now.payload.state !== 'open') {
      continue;
    }
    // (the cards that show it, in other chats: closed with it)
    const cards = (manager.deps.twinsOf?.(sessionId, now) ?? []).filter((twin) => {
      const link = linkOf(twin.item);
      return !!link && link.sessionId === sessionId && link.questionId === item.itemId;
    });
    journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled', withdrawn: why } });
    count += 1;
    for (const card of cards) {
      journal.upsertItem({ sessionId: card.sessionId, itemId: card.item.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled', withdrawn: why } });
      settleNeedsUser(manager, card.sessionId);
    }
    if (!linkOf(now) && !chats.has(sessionId)) {
      chats.add(sessionId);
      journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'question_withdrawn', text: `Question withdrawn: ${why}.` } });
    }
    settleNeedsUser(manager, sessionId);
  }
  if (count) {
    manager.deps.log.info('question.withdrawn', { count, why });
  }
  return count;
}

/** Answers an open question from its card. */
export function answerQuestion(manager: SessionHost, sessionId: string, questionId: string, answer: QuestionAnswer, cascade = true): Outcome<Item> {
  const { journal } = manager.deps;
  const live = manager.live.get(sessionId);
  const item = journal.getItem(sessionId, questionId);
  const fromRuntime = item?.payload.origin === 'runtime';
  if ((!live && !fromRuntime) || !item || item.kind !== 'question') {
    return refuse('not_found', `question ${questionId} of session ${sessionId} is not waiting`);
  }
  if (item.payload.state !== 'open') {
    return refuse('illegal_transition', `question ${questionId} was already ${String(item.payload.state)}`);
  }
  // The card of a question asked in another chat: the answer is that question's, and goes to whoever asked it
  const link = linkOf(item);
  if (link) {
    const original = journal.getItem(link.sessionId, link.questionId);
    if (original?.payload.state === 'open') {
      const given = answerQuestion(manager, link.sessionId, link.questionId, answer);
      if (!given.ok) {
        return given;
      }
    }
    const closed = journal.getItem(sessionId, questionId);
    return closed?.payload.state === 'open' ? closeCard(manager, sessionId, questionId, journal.getItem(link.sessionId, link.questionId) ?? original) : ok(closed as Item);
  }
  if (fromRuntime) {
    const options = Array.isArray(item.payload.options) ? (item.payload.options as { id: string }[]) : [];
    if ('optionId' in answer && !options.some((option) => option.id === answer.optionId)) {
      return refuse('conflict', `question ${questionId} has no option ${answer.optionId}`);
    }
  } else if (!live?.adapter.answerQuestion(questionId, answer)) {
    return refuse('conflict', `the runner did not accept that answer to question ${questionId}`);
  }
  const cancelled = 'cancel' in answer;
  const answerFiles = !cancelled && Array.isArray(answer.files) && answer.files.length ? answer.files.map(normalizeFileRef) : undefined;
  // An agent's own question: its answer is kept until every question of its that is open is settled, and they are
  // told to it together (`deliverOwn`). Answered one at a time, each answer started a reply of its own, and the
  // agent carried on before the rest were answered
  const own = fromRuntime && ownQuestion(item);
  if (answerFiles && !own) {
    return refuse('conflict', 'Files can only be attached when answering an agent question.');
  }
  const updated = journal.upsertItem({
    sessionId,
    itemId: questionId,
    kind: 'question',
    mode: 'merge',
    payload: {
      ...(cancelled ? { state: 'cancelled' } : { state: 'answered', answer: 'optionId' in answer ? answer.optionId : answer.text, ...(answerFiles ? { files: answerFiles } : {}) }),
      ...(own ? { undelivered: true } : {}),
    },
  });
  settleNeedsUser(manager, sessionId);
  if (cascade && updated.ok) {
    answerTwins(manager, sessionId, updated.value, answer);
  }
  if (own) {
    deliverOwn(manager, sessionId);
    return updated;
  }
  if (fromRuntime && updated.ok) {
    for (const listener of [...manager.answerListeners]) {
      try {
        listener(sessionId, updated.value, answer);
      } catch {
        manager.deps.log.warn('question.listener_failed', { sessionId, questionId });
      }
    }
  }
  return updated;
}

/**
 * The owner dismissed a question in "Needs you" (`DISMISS`): it is cancelled everywhere it is shown, and the agent
 * that asked is told plainly "The owner dismissed this question." (an agent's own question, told with any others
 * of its own as they are settled). A question its AI tool asked itself is cancelled to it.
 */
export function dismiss(manager: SessionHost, sessionId: string, questionId: string): Outcome<Item> {
  const { journal } = manager.deps;
  const item = journal.getItem(sessionId, questionId);
  if (!item || item.kind !== 'question' || item.payload.state !== 'open') {
    return refuse('not_found', `question ${questionId} of session ${sessionId} is not waiting`);
  }
  const link = linkOf(item);
  if (link) {
    const original = journal.getItem(link.sessionId, link.questionId);
    if (original?.payload.state === 'open') {
      const dismissed = dismiss(manager, link.sessionId, link.questionId);
      if (!dismissed.ok) {
        return dismissed;
      }
    }
    const closed = journal.getItem(sessionId, questionId);
    return closed?.payload.state === 'open' ? closeCard(manager, sessionId, questionId, journal.getItem(link.sessionId, link.questionId) ?? original) : ok(closed as Item);
  }
  if (item.payload.origin === 'runtime' && ownQuestion(item)) {
    const updated = journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state: 'cancelled', dismissed: true, undelivered: true } });
    settleNeedsUser(manager, sessionId);
    if (updated.ok) {
      answerTwins(manager, sessionId, updated.value, { cancel: true });
    }
    deliverOwn(manager, sessionId, true);
    return updated;
  }
  const cancelled = answerQuestion(manager, sessionId, questionId, { cancel: true });
  return cancelled.ok ? journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { dismissed: true } }) : cancelled;
}

/** A card that shows another chat's question, closed as that question was settled (answered with it, or set aside). */
export function closeCard(manager: SessionHost, sessionId: string, questionId: string, settled: Item | undefined): Outcome<Item> {
  const state = settled?.payload.state === 'answered' ? 'answered' : 'cancelled';
  const settledFiles = Array.isArray(settled?.payload.files) && settled.payload.files.length ? settled.payload.files : undefined;
  const closed = manager.deps.journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state, ...(state === 'answered' ? { answer: settled?.payload.answer, ...(settledFiles ? { files: settledFiles } : {}) } : {}), shownOnly: true } });
  settleNeedsUser(manager, sessionId);
  return closed;
}

/**
 * The owner answered one record of a question: every other record of it still open is answered with it
 * (`twinsOf`). A card that only shows it closes; another record (old data: Lead asked the builder's question again)
 * is answered as its own, and its asker told. An answer one record does not offer is given in its words.
 */
export function answerTwins(manager: SessionHost, sessionId: string, answered: Item, answer: QuestionAnswer): void {
  const options = Array.isArray(answered.payload.options) ? (answered.payload.options as { id: string; label: string }[]) : [];
  for (const twin of manager.deps.twinsOf?.(sessionId, answered) ?? []) {
    const now = manager.deps.journal.getItem(twin.sessionId, twin.item.itemId);
    if (now?.payload.state !== 'open') {
      continue;
    }
    if (linkOf(now)) {
      closeCard(manager, twin.sessionId, now.itemId, answered);
      continue;
    }
    const theirs = Array.isArray(now.payload.options) ? (now.payload.options as { id: string }[]) : [];
    const given: QuestionAnswer =
      'optionId' in answer && !theirs.some((option) => option.id === answer.optionId)
        ? { text: options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId, ...(answer.files?.length ? { files: answer.files } : {}) }
        : answer;
    const done = answerQuestion(manager, twin.sessionId, now.itemId, given, false);
    manager.deps.log.info('question.answered_with_twin', { sessionId: twin.sessionId, questionId: now.itemId, ok: done.ok });
  }
}

/**
 * The owner's answers to several of an agent's own questions, given together (the deck): each is answered, or
 * skipped, and the agent is told all of them in one message. Every question named must be one of its own, still
 * open; nothing is settled unless all of them can be.
 */
export function answerAll(manager: SessionHost, sessionId: string, answers: { questionId: string; answer: QuestionAnswer | { skip: true } }[]): Outcome<{ answered: number; skipped: number }> {
  const { journal } = manager.deps;
  const items = answers.map((entry) => journal.getItem(sessionId, entry.questionId));
  for (const [index, item] of items.entries()) {
    const given = answers[index].answer;
    if (!item || item.kind !== 'question' || !ownQuestion(item)) {
      return refuse('not_found', `question ${answers[index].questionId} of session ${sessionId} is not one of the agent's own questions`);
    }
    if (item.payload.state !== 'open') {
      return refuse('illegal_transition', `question ${item.itemId} was already ${String(item.payload.state)}`);
    }
    const options = Array.isArray(item.payload.options) ? (item.payload.options as { id: string }[]) : [];
    if ('optionId' in given && !options.some((option) => option.id === given.optionId)) {
      return refuse('conflict', `question ${item.itemId} has no option ${given.optionId}`);
    }
  }
  let answered = 0;
  for (const [index, item] of (items as Item[]).entries()) {
    const given = answers[index].answer;
    const skipped = 'skip' in given || 'cancel' in given;
    const givenFiles = !skipped && Array.isArray(given.files) && given.files.length ? given.files.map(normalizeFileRef) : undefined;
    answered += skipped ? 0 : 1;
    journal.upsertItem({
      sessionId,
      itemId: item.itemId,
      kind: 'question',
      mode: 'merge',
      payload: {
        ...(skipped
          ? { state: 'cancelled', skipped: true }
          : { state: 'answered', answer: 'optionId' in given ? given.optionId : (given as { text: string }).text, ...(givenFiles ? { files: givenFiles } : {}) }),
        undelivered: true,
      },
    });
  }
  settleNeedsUser(manager, sessionId);
  for (const [index, item] of (items as Item[]).entries()) {
    const given = answers[index].answer;
    const now = journal.getItem(sessionId, item.itemId);
    if (now) {
      answerTwins(manager, sessionId, now, 'skip' in given ? { cancel: true } : given);
    }
  }
  // (told even when every one was skipped: the agent waits to hear, and is told that nothing was answered)
  deliverOwn(manager, sessionId, true);
  return ok({ answered, skipped: answers.length - answered });
}

/**
 * Tells an agent the owner's answers to its own questions, once none of them is still open: every answer not yet
 * told, together, in the order asked. A question the owner set aside is told as skipped beside the answers; one
 * set aside with nothing answered is not told at all (as a lone dismissed question never was), unless `always`.
 */
export function deliverOwn(manager: SessionHost, sessionId: string, always = false): void {
  const { journal } = manager.deps;
  const mine = journal.listItems(sessionId).filter((item) => item.kind === 'question' && ownQuestion(item));
  if (mine.some((item) => item.payload.state === 'open')) {
    return;
  }
  const waiting = mine.filter((item) => item.payload.undelivered === true);
  if (!waiting.length) {
    return;
  }
  for (const item of waiting) {
    journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'question', mode: 'merge', payload: { undelivered: false } });
  }
  // (one the owner dismissed is told plainly as that: an answer, so the agent does not wait or ask again)
  const answers: OwnAnswer[] = waiting.map((item) => {
    const files = Array.isArray(item.payload.files) && item.payload.files.length ? (item.payload.files as UploadedFileRef[]) : undefined;
    return {
      question: item,
      answer: item.payload.state === 'answered' ? String(item.payload.answer ?? '') : item.payload.dismissed === true ? DISMISS.answer : undefined,
      ...(files ? { files } : {}),
    };
  });
  if (!always && answers.every((entry) => entry.answer === undefined)) {
    return;
  }
  for (const listener of [...manager.ownListeners]) {
    try {
      listener(sessionId, answers);
    } catch {
      manager.deps.log.warn('question.listener_failed', { sessionId, questionId: waiting[0].itemId });
    }
  }
}

export function openQuestions(manager: SessionHost, sessionId: string, turnId?: string): Item[] {
  const items = turnId ? manager.deps.journal.listTurnItems(turnId) : manager.deps.journal.listItems(sessionId);
  return items.filter((item) => item.kind === 'question' && item.payload.state === 'open');
}

export function cancelOpenQuestions(manager: SessionHost, sessionId: string, turnId?: string): void {
  // (a question Relay asked through a tool outlives its turn: only the runner's own are withdrawn)
  for (const question of openQuestions(manager, sessionId, turnId).filter((item) => item.payload.origin !== 'runtime')) {
    manager.deps.journal.upsertItem({ sessionId, itemId: question.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled' } });
  }
}

/**
 * The user typed in the chat while an agent's own question was open. The message is the answer to
 * a free-text question, and it sets a choice question aside: either way the agent reads the
 * message itself, so nothing else is sent. Cards that guard something (a permission, a decision
 * on a job, consent to run a command) stay open: only their own buttons settle them.
 */
export function answeredInChat(manager: SessionHost, sessionId: string, text: string, files?: UploadedFileRef[]): void {
  const mine = openQuestions(manager, sessionId).filter(ownQuestion);
  // A message answers one question. With several open it settles none of them: each keeps its card, to be answered
  // on it (they were all set aside by the one message, or all "answered" with the same words: the owner, 2026-11-29)
  if (mine.length > 1) {
    return;
  }
  const attached = files?.length ? files.map(normalizeFileRef) : undefined;
  for (const question of mine) {
    const free = !Array.isArray(question.payload.options) || question.payload.options.length === 0;
    manager.deps.journal.upsertItem({
      sessionId,
      itemId: question.itemId,
      kind: 'question',
      mode: 'merge',
      payload: free ? { state: 'answered', answer: text, ...(attached ? { files: attached } : {}), inChat: true } : { state: 'cancelled', inChat: true },
    });
  }
  if (mine.length) {
    manager.deps.log.info('question.answered_in_chat', { sessionId, count: mine.length });
    settleNeedsUser(manager, sessionId);
    // (answers given on other cards before this one was answered here are told now: nothing is left open)
    deliverOwn(manager, sessionId);
  }
}

/** Back to working once nothing waits on the user any more. */
export function settleNeedsUser(manager: SessionHost, sessionId: string): void {
  const session = manager.deps.journal.getSession(sessionId);
  if (session?.state === 'needs_user' && openQuestions(manager, sessionId).length === 0) {
    // Working again when a turn waits on the answer; otherwise there is nothing running to go back to
    manager.deps.journal.setSessionState(sessionId, manager.live.get(sessionId)?.turnId ? 'working' : 'idle');
  }
}
