import type { Session } from '../../shared/contracts/journal';
import type { RunnerOption } from '../runners/RunnerAdapter';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { FRESH_KIND } from './history';
import { noteFromRecords, prime, restart } from './sessionFresh';
import type { SessionHost, SessionRoute } from './sessionTypes';

/**
 * How a chat's options are changed (`SessionManager`'s chat-options group): the owner's pick in the chat's picker,
 * a move to another AI tool or model, and the options its AI tool reports, recorded on the chat.
 */

/**
 * The owner's pick in the chat's picker (its model, its effort, a switch). It applies to the running chat at once,
 * and is kept on the chat (`chosen`): applied again whenever its agent starts, so a restart does not undo it. A chat
 * that is not running keeps it for its next start. A chat a usage limit stopped is no longer held by it: the next
 * message runs on what was picked. A pick its AI tool will not take is said in the chat, in one line naming what to
 * pick instead, and the refusal says it was said there (`said_in_chat`), so the screen does not say it again.
 */
export async function setOption(manager: SessionHost, sessionId: string, optionId: string, value: string): Promise<Outcome<RunnerOption[]>> {
  const { journal } = manager.deps;
  const session = journal.getSession(sessionId);
  if (!session) {
    return refuse('not_found', `session ${sessionId} does not exist`);
  }
  const options = (session.runner?.options ?? []) as RunnerOption[];
  const option = options.find((candidate) => candidate.id === optionId);
  const keep = (recorded: RunnerOption[]) => {
    const now = journal.getSession(sessionId)?.runner ?? {};
    const { limited: _limited, ...rest } = now;
    const chosen = { ...((now.chosen as Record<string, string> | undefined) ?? {}) };
    if (option?.category === 'model' && value === 'default') {
      // ('default' is no pick: the chat goes back to its tier at its next start)
      delete chosen.model;
      delete rest.chosen;
      delete rest.routeBy;
    } else if (option?.category === 'model') {
      chosen.model = value;
    } else if (option?.category === 'effort') {
      chosen.effort = value;
    }
    journal.setRunnerInfo(sessionId, { runner: { ...rest, options: recorded, ...(Object.keys(chosen).length ? { chosen } : {}) } });
    manager.limitTried.delete(sessionId);
  };
  const live = manager.live.get(sessionId);
  if (!live || live.closing) {
    // (not running: kept, and applied when its agent starts)
    if (!option || !option.values.some((candidate) => candidate.id === value)) {
      return refuse('conflict', `${session.agentName}'s AI tool does not offer that here.`);
    }
    const recorded = options.map((candidate) => (candidate.id === optionId ? { ...candidate, current: value } : candidate));
    keep(recorded);
    return ok(recorded);
  }
  try {
    const recorded = await live.adapter.setOption(optionId, value);
    keep(recorded);
    return ok(recorded);
  } catch {
    manager.deps.log.warn('session.option_refused', { sessionId, optionId });
    const said = (id: string | null | undefined) => option?.values.find((candidate) => candidate.id === id)?.label ?? id ?? '';
    const instead = option?.values.find((candidate) => candidate.id !== value && candidate.id !== option.current && candidate.id !== 'default');
    const text = `${session.agentName}'s AI tool would not switch to ${said(value)}${option?.current ? `; it stays on ${said(option.current)}` : ''}.${instead ? ` Pick another, such as ${instead.label}.` : ''}`;
    journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'option_refused', text } });
    return refuse('said_in_chat', text);
  }
}

/**
 * The owner moves a chat to another AI tool (or another model of one) in its picker. On the same tool it is a model
 * pick (`setOption`). On another, the chat stays and its agent carries on there: a new session of that tool, started
 * from a hand-over note Relay writes from its own records of the chat (`noteFromRecords`), said in one line. It stays
 * there until the owner picks again. Refused mid-reply, in words.
 */
export async function moveChat(manager: SessionHost, sessionId: string, runner: string, model?: string): Promise<Outcome<Session>> {
  const { journal } = manager.deps;
  const session = journal.getSession(sessionId);
  if (!session) {
    return refuse('not_found', `session ${sessionId} does not exist`);
  }
  const route = manager.deps.routeTo?.(session, runner, model);
  if (!route) {
    return refuse('conflict', `${runner} is not set up. Set it up on the Subscriptions page first.`);
  }
  const on = (session.runner?.route as SessionRoute | undefined)?.runner;
  if (route.runnerKind === session.runnerKind && (!on || on === runner)) {
    // (the same AI tool: only its model changes, in the same conversation)
    const models = ((session.runner?.options ?? []) as RunnerOption[]).find((option) => option.category === 'model');
    const lower = model?.toLowerCase();
    const value = models?.values.find((candidate) => candidate.id === model) ?? models?.values.find((candidate) => candidate.id.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
    if (!model) {
      return ok(session);
    }
    if (!models || !value) {
      return refuse('conflict', `${runner} does not offer ${model} here.`);
    }
    const set = await setOption(manager, sessionId, models.id, value.id);
    return set.ok ? ok(journal.getSession(sessionId) as Session) : set;
  }
  const label = `${runner}${model ? ` · ${model}` : ''}`;
  const note = noteFromRecords(manager, sessionId);
  const said = { noticeKind: FRESH_KIND, agent: session.agentName, by: 'owner', fromRecords: true, text: `${session.agentName} carries on on ${label}, from Relay's notes of this chat.` };
  const live = manager.live.get(sessionId);
  if (!live) {
    // (not running: it starts there, from the note, with the next message)
    prime(manager, sessionId, { note, from: 'records', by: 'owner', route, pin: true });
    journal.upsertItem({ sessionId, kind: 'notice', payload: said });
    return ok(journal.getSession(sessionId) as Session);
  }
  if (live.closing || manager.frozen) {
    return refuse('conflict', `${session.agentName}'s chat is closing. Pick again in a moment.`);
  }
  if (live.turnId || live.pumping || journal.queuedTurns(sessionId).length) {
    return refuse('conflict', `${session.agentName} is in the middle of a reply. It can be moved once it has finished.`);
  }
  const work = restart(manager, sessionId, live, { note, from: 'records', by: 'owner', route, pin: true, said });
  live.pumping = work.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    live.pumping = undefined;
  });
  return work;
}

export function recordOptions(manager: SessionHost, sessionId: string, options: RunnerOption[]): void {
  const session = manager.deps.journal.getSession(sessionId);
  if (session) {
    manager.deps.journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), options } });
  }
}
