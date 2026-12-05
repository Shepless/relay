import { titleFrom } from '../../shared/title';
import type { UploadedFileRef } from '../../shared/contracts/items';
import type { Turn } from '../../shared/contracts/journal';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { partsOf } from './promptParts';
import { answeredInChat, normalizeFileRef } from './sessionQuestions';
import type { Live, SendInput, SessionHost } from './sessionTypes';

export const delay = (ms: number) => new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms).unref());

/**
 * How a message reaches a chat's agent (`SessionManager`'s send group): sent at once or queued, written into a chat
 * whose agent is not started yet and sent when it is live, steered into a reply under way, and the reply stopped.
 */
/**
 * Records a turn and its opening message, whatever started it. It runs at once when the session
 * is free; otherwise it is queued, visibly, and runs when the turn before it ends.
 */
export function send(manager: SessionHost, sessionId: string, input: SendInput): Outcome<Turn> {
  const live = manager.live.get(sessionId);
  if (!live || live.closing) {
    return refuse('conflict', `session ${sessionId} is not running; resume it first`);
  }
  const recorded = manager.record(sessionId, input);
  if (!recorded.ok) {
    return recorded;
  }
  if (input.source === 'user') {
    live.held = false; // the user speaking again lets the queue move
  }
  manager.pump(sessionId, live);
  return ok(manager.deps.journal.getTurn(recorded.value.id) as Turn);
}

/**
 * The owner's message to a chat, whether or not its agent is running. A chat that is live takes it as `send`
 * does. One whose agent was closed (it sat idle, the chat was marked done), is being closed, or is still being
 * started has the turn and the message written at once, so the chat shows them; its agent is started behind
 * that, and the turn is sent the moment it is live. Messages sent meanwhile wait behind it, in order. A chat that
 * failed or was cut off is the owner's to resume: nothing is sent to it from here.
 */
export function sendWhenLive(manager: SessionHost, sessionId: string, input: SendInput): Outcome<Turn> {
  const live = manager.live.get(sessionId);
  const session = manager.deps.journal.getSession(sessionId);
  if (!session) {
    // (a chat that is not there is refused in the words a message to it always was)
    return refuse('conflict', `session ${sessionId} is not running; resume it first`);
  }
  // (a chat whose AI tool is up but still being set up, its model say, is not live yet: a reply begun now would run
  // in a chat that still reads `starting`. Its message waits the moment more, and goes with the rest)
  if (live && !live.closing && session.state !== 'starting') {
    return manager.send(sessionId, input);
  }
  // (still being started: its AI tool is up, a message already waits for it, or the owner resumed it. A helper
  // Relay has only begun to start for its task is not the owner's to write to yet, as before)
  const starting = session.state === 'starting' && (!!live || manager.waiting.has(sessionId) || manager.resuming.has(sessionId));
  // Typing a message into a failed or interrupted chat restarts it automatically — only for the owner's own message.
  const ownerRestart = input.source === 'user' && (session.state === 'failed' || session.state === 'interrupted');
  if (manager.frozen || !(live?.closing || session.state === 'stopped' || starting || ownerRestart)) {
    return refuse('conflict', `session ${sessionId} is not running; resume it first`);
  }
  if (ownerRestart && session.runner?.autoContinues) {
    const rest = { ...session.runner };
    delete rest.autoContinues;
    manager.deps.journal.setRunnerInfo(sessionId, { runner: rest });
  }
  const recorded = manager.record(sessionId, input);
  if (!recorded.ok) {
    return recorded;
  }
  manager.waiting.add(sessionId);
  wake(manager, sessionId);
  return ok(manager.deps.journal.getTurn(recorded.value.id) as Turn);
}

/** Has the agent of a chat with a message waiting started: now, or as soon as a close under way is done. */
export function wake(manager: SessionHost, sessionId: string): void {
  const begin = (): void => {
    if (!manager.waiting.has(sessionId) || manager.frozen) {
      return;
    }
    // (a start already under way sends what waits when it is live: see `startRunner`)
    if (manager.deps.journal.getSession(sessionId)?.state === 'starting') {
      return;
    }
    const live = manager.live.get(sessionId);
    if (live && !live.closing) {
      sendWaiting(manager, sessionId, live);
      return;
    }
    manager.track(sessionId, manager.resume(sessionId));
  };
  const closing = manager.closings.get(sessionId);
  if (closing) {
    manager.track(sessionId, closing.then(begin, begin));
  } else {
    begin();
  }
}

/** The chat is live: what waited for it is sent, in the order it was written. What was said of a failed start is put away. */
export function sendWaiting(manager: SessionHost, sessionId: string, live: Live): void {
  if (!manager.waiting.delete(sessionId)) {
    return;
  }
  const { journal } = manager.deps;
  for (const turn of journal.queuedTurns(sessionId)) {
    for (const item of journal.listTurnItems(turn.id)) {
      if (item.kind === 'notice' && item.payload.unsent === true && !item.hidden) {
        journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'notice', payload: item.payload, hidden: true });
      }
    }
  }
  live.held = false;
  manager.pump(sessionId, live);
}

/** Writes a turn and its opening message into a chat, and what follows from a message for the chat itself (its name, who began it). Nothing is sent. */
export function record(manager: SessionHost, sessionId: string, input: SendInput): Outcome<Turn> {
  const { journal } = manager.deps;
  // A message to a chat that was marked done opens it again: the one place that happens
  if (journal.getSession(sessionId)?.doneAt) {
    journal.setDone(sessionId, null);
  }
  const created = journal.createTurn({ sessionId, source: input.source });
  if (!created.ok) {
    return created;
  }
  journal.upsertItem({
    sessionId,
    turnId: created.value.id,
    kind: 'user_message',
    payload: {
      text: input.text,
      ...(input.source === 'user' ? {} : { source: input.source }),
      ...(input.from ? { from: input.from } : {}),
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.files?.length ? { files: input.files.map(normalizeFileRef) } : {}),
      ...(input.answers?.length ? { answers: input.answers } : {}),
    },
  });
  // (who began the chat: the owner, or Relay itself (a slice's build, knowledge upkeep). The Chats list is the owner's)
  const begun = journal.getSession(sessionId);
  if (begun && typeof begun.runner?.byOwner !== 'boolean') {
    journal.setRunnerInfo(sessionId, { runner: { ...(begun.runner ?? {}), byOwner: input.source === 'user' } }, true);
  }
  // A helper's chat is named by the task it was given ("Four-week grid"), not left untitled (the owner, 2026-11-27)
  if (begun?.parentSessionId && typeof begun.runner?.autoTitle !== 'string' && titleFrom(input.text)) {
    const helper = journal.getSession(sessionId) ?? begun;
    journal.setRunnerInfo(sessionId, { runner: { ...(helper.runner ?? {}), autoTitle: titleFrom(input.text) } }, true);
  }
  if (input.source === 'user') {
    // What the user first asked names the chat, until they name it themselves
    const session = journal.getSession(sessionId);
    if (session && !session.parentSessionId && typeof session.runner?.autoTitle !== 'string' && titleFrom(input.text)) {
      journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoTitle: titleFrom(input.text) } });
    }
    answeredInChat(manager, sessionId, input.text, input.files);
  }
  return created;
}

/** Lets turns that a stop or a restart left queued run. Returns how many were waiting. */
export function continueQueue(manager: SessionHost, sessionId: string): Outcome<number> {
  const live = manager.live.get(sessionId);
  if (!live) {
    return refuse('conflict', `session ${sessionId} is not running; resume it first`);
  }
  const waiting = manager.deps.journal.queuedTurns(sessionId).length;
  live.held = false;
  manager.pump(sessionId, live);
  return ok(waiting);
}

/**
 * Interrupts a working agent with a message (Steer). An AI tool that can be steered takes the message into the
 * reply it is on, which carries on. Otherwise its reply is stopped where it is, and the message is
 * the next thing it reads, ahead of nothing else. The agent keeps its chat and whatever task it
 * was on: this redirects its work, it does not end it. An agent that is not working is simply sent
 * the message.
 */
export async function interrupt(manager: SessionHost, sessionId: string, input: { text: string; images?: { mimeType: string; data: string }[]; files?: UploadedFileRef[]; /** It is on a task right now (not merely a chat that once was). */ onTask?: boolean }): Promise<Outcome<Turn>> {
  const live = manager.live.get(sessionId);
  if (!live || live.closing) {
    return refuse('conflict', `session ${sessionId} is not running; resume it first`);
  }
  const working = !!live.turnId && !!live.pumping;
  const onTask = input.onTask ?? !!manager.deps.journal.getSession(sessionId)?.dispatchId;
  // An AI tool that can be steered reads the message in the turn it is on, which carries on: nothing is stopped
  const turnId = live.turnId;
  if (working && turnId && live.adapter.steer) {
    const payload = { text: input.text, ...(input.images?.length ? { images: input.images } : {}), ...(input.files?.length ? { files: input.files.map(normalizeFileRef) } : {}) };
    // (put in its place in the reply first, unseen, so what the agent says after it comes after it; shown once taken)
    const placed = manager.deps.journal.upsertItem({ sessionId, turnId, kind: 'user_message', payload, hidden: true });
    const taken = await live.adapter.steer(partsOf(payload));
    if (placed.ok) {
      manager.deps.journal.upsertItem({ sessionId, itemId: placed.value.itemId, turnId, kind: 'user_message', payload, hidden: !taken });
    }
    if (taken) {
      answeredInChat(manager, sessionId, input.text, input.files);
      return ok(manager.deps.journal.getTurn(turnId) as Turn);
    }
  }
  // Otherwise its reply is stopped where it is, and the message is the next thing it reads
  const interrupted = working && manager.live.get(sessionId) === live && !!live.turnId;
  if (interrupted) {
    live.steering = true;
    const stopped = await manager.stop(sessionId);
    if (!stopped.ok || !manager.live.has(sessionId)) {
      return refuse('conflict', 'the agent could not be interrupted; its AI tool had to be closed');
    }
  }
  const text = interrupted && onTask ? `${input.text}\n\n(From Relay: the user interrupted your work with the message above. Take it into account and carry on with the task you were given; report as you were asked to when it is done.)` : input.text;
  const sent = manager.send(sessionId, { source: 'user', text, images: input.images, files: input.files });
  if (sent.ok) {
    manager.continueQueue(sessionId);
  }
  return sent;
}

/**
 * Stops the running turn. It is recorded as `stopped`, which is not a failure. Turns queued behind
 * it stay queued until the user sends something or asks to continue. A runner that does not
 * return in time is closed, and the session with it.
 */
export async function stop(manager: SessionHost, sessionId: string): Promise<Outcome<Turn | undefined>> {
  const live = manager.live.get(sessionId);
  if (!live) {
    return refuse('not_found', `session ${sessionId} is not running`);
  }
  live.held = true;
  const turnId = live.turnId;
  if (!turnId || !live.pumping) {
    return ok(undefined);
  }
  live.stopRequested = true;
  manager.deps.log.info('turn.stop_requested', { sessionId, turnId });
  await live.adapter.stopTurn();
  const finished = await Promise.race([live.pumping.then(() => 'done' as const), delay(manager.deps.stopGraceMs ?? 10000)]);
  if (finished === 'timeout') {
    // (the agent could not be interrupted cleanly: this is a stop, and whatever waits on its task is told so)
    live.steering = false;
    manager.deps.log.warn('turn.stop_forced', { sessionId, turnId });
    await manager.close(sessionId);
  }
  return ok(manager.deps.journal.getTurn(turnId));
}
