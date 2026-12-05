import type { Item, Session } from '../../shared/contracts/journal';
import { FRESH_PERCENT } from '../../shared/limits';
import { ownQuestion } from '../../shared/questions';
import type { Tier } from '../review/risk';
import type { TurnEnd } from '../runners/RunnerAdapter';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { FRESH_KIND } from './history';
import { cutOffByUsage } from './limits';
import { openQuestions } from './sessionQuestions';
import type { Live, NextRoute, SendInput, SessionHost, SessionRoute } from './sessionTypes';

/**
 * How a chat's agent is started fresh from a hand-over note (`SessionManager`'s fresh-start group): when Relay does
 * it by itself, the owner's "Start fresh", the note the agent writes or Relay writes from its records, and the new
 * session of the same chat started from it.
 */

/** How much of a chat a hand-over note Relay writes from its records holds at most, and of any one message in it. */
const NOTE_CHARS = 12000;
const NOTE_ONE_CHARS = 1500;

/**
 * What an agent is asked before it is started fresh: the note its next session starts from. It begins as mail does
 * ("[hand_over] "), so it is told apart from a message at a glance.
 */
export const HAND_OVER_ASK = [
  '[hand_over] Relay is about to start you fresh in this chat: a new session of you takes over, holding none of what you now have in mind. Write the hand-over note it will start from. The user is not shown this request or your note. Do not use any tool and do not change anything: only write the note.',
  '',
  'Cover, briefly and exactly:',
  '1. Decided: what the user and you have settled, with the names, ids and paths that matter.',
  '2. In progress: what is under way right now (slices being built, jobs and helpers you wait on, by id), and what you were about to do next.',
  '3. Asked and not done: anything the user asked for that is not finished, or not started.',
  '4. The user\'s stated preferences: how they want things done, as they said it in this conversation.',
  '',
  'Write only the note.',
].join('\n');

/**
 * Whether Relay starts a chat's agent fresh by itself: its AI tool says its memory is at `FRESH_PERCENT` or more,
 * its reply has just ended by itself (never mid-reply, never one that was stopped or failed), and no question of
 * its own is open (a fresh agent would not be waiting for the answer). Never a helper on a task or a chat of
 * Relay's own, and once it could not be done it is not tried again by itself for this session of the agent.
 */
export function freshDue(manager: SessionHost, sessionId: string, live: Live, end: TurnEnd): boolean {
  const { journal } = manager.deps;
  const session = journal.getSession(sessionId);
  const context = session?.runner?.context as { used?: unknown; size?: unknown } | undefined;
  if (!session || !context || typeof context.used !== 'number' || typeof context.size !== 'number' || context.size <= 0) {
    return false;
  }
  // (`held`: the owner stopped it, and what waits is theirs to send on)
  if (end.state !== 'ended' || live.stopRequested || live.held || live.closing || live.gone || live.freshTried || manager.frozen || manager.live.get(sessionId) !== live) {
    return false;
  }
  if (journal.isInternal(sessionId) || session.dispatchId || session.state === 'failed') {
    return false;
  }
  return (context.used / context.size) * 100 >= FRESH_PERCENT && !openQuestions(manager, sessionId).some(ownQuestion);
}

/**
 * "Start fresh" (the owner, 2026-11-29): the chat's agent starts again with a summary of the conversation and the
 * project as it stands. This is a hand-off, not the AI tool's own compacting: the agent is asked, in a reply the
 * owner is not shown, for a hand-over note; its session with the AI tool is closed; and a new one is started for the
 * SAME chat, which is told the note and the project's state ahead of the first thing it reads. The chat and
 * everything in it stay. Refused mid-reply and while a question of the agent's is open. When the agent cannot write
 * the note (its model is out of usage, its reply failed), Relay writes it from its records and starts fresh anyway
 * (`handOver`): a fresh start is never left half done.
 */
export async function startFresh(manager: SessionHost, sessionId: string): Promise<Outcome<Session>> {
  const { journal } = manager.deps;
  const session = journal.getSession(sessionId);
  if (!session) {
    return refuse('not_found', `session ${sessionId} does not exist`);
  }
  // (a chat that was closed for sitting idle is started first: its agent still holds the conversation to hand over)
  if (!manager.live.has(sessionId) && session.state === 'stopped') {
    const resumed = await manager.resume(sessionId);
    if (!resumed.ok) {
      return resumed;
    }
  }
  const live = manager.live.get(sessionId);
  if (!live || live.closing || manager.frozen) {
    return refuse('conflict', `${session.agentName}'s chat is not running. Resume it first.`);
  }
  if (live.turnId || live.pumping || journal.queuedTurns(sessionId).length) {
    return refuse('conflict', `${session.agentName} is in the middle of a reply. It can be started fresh once it has finished.`);
  }
  if (openQuestions(manager, sessionId).some(ownQuestion)) {
    return refuse('conflict', `${session.agentName} has asked you something. Answer it first: a fresh ${session.agentName} would not be waiting for your answer.`);
  }
  const work = handOver(manager, sessionId, live, 'owner');
  // (the chat is busy with it: a message sent meanwhile waits, and goes to the fresh agent)
  live.pumping = work.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    live.pumping = undefined;
  });
  return work;
}

/**
 * The hand-off itself. `live` must be idle and held by the caller (it is the chat's running work until this ends).
 * The agent, with its memory, writes the note; then a new session of it starts from that note (`restart`). It is
 * never left half done: a request for a note stays in the conversation it was asked in, so when the note cannot be
 * had (the reply failed, was stopped, gave nothing, or a usage limit cut it off) that conversation is not carried on.
 * Relay writes the note from its own records instead and starts from that (`freshFromRecords`). A chat whose last
 * reply a usage limit cut off is not asked at all: its model has nothing left.
 */
export async function handOver(manager: SessionHost, sessionId: string, live: Live, by: 'owner' | 'relay'): Promise<Outcome<Session>> {
  const { journal, log } = manager.deps;
  const agent = (journal.getSession(sessionId) as Session).agentName;
  if (stoppedByLimitNow(manager, sessionId)) {
    return freshFromRecords(manager, sessionId, live, by, true);
  }
  // (a) The hand-over note, asked for in a reply the owner is not shown: the request and what it writes are kept unseen
  const turn = journal.createTurn({ sessionId, source: 'system' });
  if (!turn.ok || !journal.setTurnState(turn.value.id, 'running').ok) {
    return freshFromRecords(manager, sessionId, live, by, false);
  }
  journal.upsertItem({ sessionId, turnId: turn.value.id, kind: 'user_message', hidden: true, payload: { text: HAND_OVER_ASK, source: 'system', from: 'Relay', handover: true } });
  live.turnId = turn.value.id;
  live.quiet = true;
  live.stopRequested = false;
  journal.setSessionState(sessionId, 'working');
  log.info('session.fresh_asked', { sessionId, by });
  const end = await live.adapter.sendTurn({ turnId: turn.value.id, parts: [{ type: 'text', text: HAND_OVER_ASK }] });
  live.quiet = false;
  if (manager.frozen) {
    return refuse('conflict', 'Relay is closing');
  }
  const stopped = live.stopRequested;
  const note = journal.listTurnItems(turn.value.id).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('').trim();
  journal.setTurnState(turn.value.id, stopped ? 'stopped' : end.state, { stopReason: stopped ? 'user' : end.stopReason });
  live.turnId = undefined;
  live.stopRequested = false;
  live.lastActivity = manager.deps.clock.now();
  if (journal.getSession(sessionId)?.state === 'working') {
    // (a card that guards something may still be open: the chat goes back to waiting on it)
    journal.setSessionState(sessionId, end.stopReason === 'runner_exited' ? 'failed' : openQuestions(manager, sessionId).length ? 'needs_user' : 'idle');
  }
  if (stopped) {
    live.held = true;
    log.info('session.fresh_stopped', { sessionId, by });
    return refuse('conflict', `${agent}'s fresh start was stopped.`);
  }
  const limit = cutOffByUsage(end, note);
  if (end.state !== 'ended' || !note || limit) {
    log.warn('session.fresh_note_missing', { sessionId, by, limit });
    return freshFromRecords(manager, sessionId, live, by, limit);
  }
  // (b) to (d): its session with the AI tool is closed, and a new one is started for the same chat from the note
  const started = await restart(manager, sessionId, live, { note, from: 'agent', by, said: { noticeKind: FRESH_KIND, agent, by } });
  if (started.ok) {
    log.info('session.fresh_started', { sessionId, by, noteChars: note.length });
  }
  return started;
}

/**
 * A fresh start from Relay's own records, when the agent could not write its note: on the same option, or, when a
 * usage limit is why, on the next option of its fallback list that has room. Said in one line.
 */
export function freshFromRecords(manager: SessionHost, sessionId: string, live: Live, by: 'owner' | 'relay', limit: boolean): Promise<Outcome<Session>> {
  const session = manager.deps.journal.getSession(sessionId) as Session;
  const next = limit ? manager.deps.nextRouteFor?.(session, manager.limitTried.get(sessionId) ?? []) : undefined;
  const route = next && next.room !== false ? next : undefined;
  const on = route ? ` on ${route.runner}${route.model ? ` · ${route.model}` : ''}` : '';
  const text = `${session.agentName} started fresh${on} from Relay's notes of this chat.`;
  return restart(manager, sessionId, live, { note: noteFromRecords(manager, sessionId), from: 'records', by, route, said: { noticeKind: FRESH_KIND, agent: session.agentName, by, fromRecords: true, text } });
}

/** Clears any persisted `runner.limited` marker on a session (e.g. when the pipeline switches off or settles it). */
export function clearLimited(manager: SessionHost, sessionId: string): void {
  const session = manager.deps.journal.getSession(sessionId);
  if (!session?.runner?.limited) {
    return;
  }
  const { limited: _limited, ...runner } = session.runner;
  manager.deps.journal.setRunnerInfo(sessionId, { runner });
}

/** Whether a chat's last reply was cut off by a usage limit with nothing else to run on (`stoppedByLimit`'s mark on it). */
export function stoppedByLimitNow(manager: SessionHost, sessionId: string): boolean {
  const limited = manager.deps.journal.getSession(sessionId)?.runner?.limited as { turnId?: unknown } | undefined;
  return !!limited && manager.deps.journal.listTurns(sessionId).at(-1)?.id === limited.turnId;
}

/**
 * What a new session of a chat's agent is to start from, written on the chat: the hand-over note (the agent's own,
 * or Relay's from its records), and, when it moves, where it now runs (`route`: another model, or another AI tool).
 * A move is Relay's or the owner's latest word on where it runs: an earlier pick in the chat gives way to it.
 */
/**
 * A fresh start of a chat Relay routed when it was made: routed again, for the same need, so a chat sent to a
 * fallback while its agent's first choice was near its limit goes back once it has room. Not a route the chat was
 * given, one the owner or Relay moved it to since (`routeBy`), or one with a model the owner picked in it.
 */
export function reroute(manager: SessionHost, session: Session): Session {
  const { journal } = manager.deps;
  const runner = session.runner ?? {};
  const need = runner.routeNeed as { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; step?: 'build' | 'fix' } | undefined;
  // (not its very first start: it was routed a moment ago, when it was made)
  if (!need || !runner.capabilities || runner.routeBy || (runner.chosen as { model?: string } | undefined)?.model || !manager.deps.routeFor) {
    return session;
  }
  const was = runner.route as SessionRoute | undefined;
  const route = manager.deps.routeFor(session.agentName, need);
  if (!route || (was && route.runnerKind === was.runnerKind && route.model === was.model && route.effort === was.effort)) {
    return session;
  }
  const { options: _options, capabilities: _capabilities, context: _context, ...rest } = runner as Record<string, unknown>;
  journal.setRunnerInfo(session.id, { runner: route.runnerKind === session.runnerKind ? { ...runner, route } : { ...rest, route } });
  journal.setRunnerKind(session.id, route.runnerKind);
  journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: route.why } });
  manager.deps.log.info('session.rerouted', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: route.runnerKind });
  return journal.getSession(session.id) as Session;
}

export function prime(manager: SessionHost, sessionId: string, input: { note: string; from: 'agent' | 'records'; by: 'owner' | 'relay'; route?: SessionRoute }): void {
  const { journal } = manager.deps;
  const before = journal.getSession(sessionId) as Session;
  const { limited: _limited, ...runner } = { ...(before.runner ?? {}) } as Record<string, unknown>;
  const context = runner.context as { size?: unknown } | undefined;
  runner.handover = { note: input.note, at: manager.deps.clock.now(), by: input.by, from: input.from };
  if (typeof context?.size === 'number') {
    runner.context = { used: 0, size: context.size };
  }
  if (input.route) {
    const { sameTool: _same, room: _room, from: _was, ...route } = input.route as NextRoute;
    runner.route = route;
    runner.routeBy = input.by;
    delete runner.chosen;
    if (route.runnerKind !== before.runnerKind) {
      // (another AI tool: what the old one offered is not what this one offers; it says its own when it starts)
      delete runner.options;
      delete runner.capabilities;
      delete runner.context;
      journal.setRunnerKind(sessionId, route.runnerKind);
    }
  }
  journal.setRunnerInfo(sessionId, { runner });
}

/**
 * Starts a chat's agent again in the same chat, on a new session of its AI tool (or of another, `route`), from a
 * hand-over note (`prime`): the old session is closed; the chat, and everything in it, stays. `said` is the line
 * the chat shows once the new session is up; `resend` is a message the new session is sent first. `live` must be
 * idle and held by the caller.
 */
export async function restart(manager: SessionHost, sessionId: string, live: Live, input: { note: string; from: 'agent' | 'records'; by: 'owner' | 'relay'; route?: SessionRoute; said?: Record<string, unknown>; resend?: SendInput }): Promise<Outcome<Session>> {
  const { journal, log } = manager.deps;
  // (still in the list of live chats while it closes: a message sent now waits)
  live.closing = true;
  await live.adapter.close().catch(() => undefined);
  await manager.deps.registry.closeSession(sessionId).catch(() => undefined);
  if (manager.frozen) {
    return refuse('conflict', 'Relay is closing');
  }
  manager.live.delete(sessionId);
  journal.setSessionState(sessionId, 'stopped');
  prime(manager, sessionId, input);
  if (input.resend) {
    // (sent the moment the new session is live; a start that fails is said on it, as for any message that waits)
    manager.record(sessionId, input.resend);
    manager.waiting.add(sessionId);
  }
  const moved = journal.setSessionState(sessionId, 'starting');
  if (!moved.ok) {
    return moved;
  }
  const starting = manager.start(moved.value, undefined);
  manager.resuming.set(sessionId, starting);
  void starting.finally(() => manager.resuming.get(sessionId) === starting && manager.resuming.delete(sessionId));
  const started = await starting;
  if (!started.ok) {
    // (the start says why in the chat, as any start that fails does)
    log.warn('session.restart_not_started', { sessionId, by: input.by, from: input.from });
    return started;
  }
  if (input.said) {
    journal.upsertItem({ sessionId, kind: 'notice', payload: input.said });
  }
  const next = manager.live.get(sessionId);
  if (next) {
    next.held = false;
    manager.pump(sessionId, next);
  }
  return ok(journal.getSession(sessionId) as Session);
}

/**
 * The hand-over note Relay writes from its own records of a chat, for when its agent cannot write one (its model
 * is out of usage, it moves to another AI tool, its note did not come): what the owner asked last, then the
 * conversation, newest kept when it is long (the rest the agent reads with chat_history). Only what the chat shows:
 * what Relay keeps unseen (an earlier request for a note, say) is never in it. The project's state is added beside
 * it when the agent starts (`briefFor`).
 */
export function noteFromRecords(manager: SessionHost, sessionId: string): string {
  const { journal } = manager.deps;
  const agent = journal.getSession(sessionId)?.agentName ?? 'The agent';
  const said = journal.listItems(sessionId).filter((item) => !item.hidden && (item.kind === 'user_message' || item.kind === 'assistant_message' || item.kind === 'summary'));
  const who = (item: Item) => (item.kind === 'assistant_message' ? agent : item.kind === 'summary' ? `${agent} (summary of that reply)` : typeof item.payload.from === 'string' ? item.payload.from : 'The user');
  const lines = said.flatMap((item) => {
    const text = String(item.payload.text ?? '').trim();
    return text ? [`${who(item)}: ${text.length > NOTE_ONE_CHARS ? `${text.slice(0, NOTE_ONE_CHARS)} …` : text}`] : [];
  });
  const kept: string[] = [];
  let size = 0;
  for (let index = lines.length - 1; index >= 0 && (size + lines[index].length <= NOTE_CHARS || !kept.length); index -= 1) {
    kept.unshift(lines[index]);
    size += lines[index].length;
  }
  const asked = said.filter((item) => item.kind === 'user_message' && typeof item.payload.from !== 'string').at(-1);
  return [
    'Relay wrote this note from its records of the chat (the agent before you could not write one).',
    ...(asked ? ['', 'What the user asked last:', String(asked.payload.text ?? '').trim()] : []),
    '',
    kept.length < lines.length ? `The conversation so far, its last ${kept.length} of ${lines.length} messages (read earlier ones with chat_history):` : 'The conversation so far:',
    ...kept,
  ].join('\n');
}
