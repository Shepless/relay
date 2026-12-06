import type { Turn, Session } from '../../shared/contracts/journal';
import { type RunnerOption, type TurnEnd } from '../runners/RunnerAdapter';
import { ownQuestion } from '../../shared/questions';
import { cutOffByUsage } from './limits';
import { carryOnAsk, carryOnSaid, toolErrorIn, toolNameOf, type CarryOn, type CarryOnOutcome } from './toolError';
import type { Live, SessionHost } from './sessionTypes';
import { noteFromRecords, restart } from './sessionFresh';
import { recordOptions } from './sessionOptions';
import { openQuestions } from './sessionQuestions';
import { canUseFor } from './sessionAccess';

/** How a chat carries on after a usage limit or a tool error (`SessionManager`'s after-limit group). */

/**
 * A reply cut off by a usage limit carries on by itself on the next option of the agent's fallback list, in its
 * order, that has room and, for a chat that may only read, can be held to it (`nextRouteFor`, `canUseFor`; the rule table, docs/how-relay-works.md). On the same AI tool, the chat's
 * model is switched and it carries on in the same conversation, told where it stopped. On another AI tool, the same
 * chat carries on there: a new session of that tool, started from a note Relay writes from its records (the model
 * that ran out never writes it), and sent the message that was cut off. One line says what Relay did. It stays
 * there until the owner picks another. With nothing that has room, the line says so and what the owner can do, and
 * the chat is marked (`limited`, for `stoppedByLimit`). Returns true when the chat moved to a new session (the queue
 * of the old one ends).
 */
export async function afterUsageLimit(manager: SessionHost, sessionId: string, live: Live, turn: Turn, end: TurnEnd): Promise<boolean> {
  const { journal, log } = manager.deps;
  const items = journal.listTurnItems(turn.id);
  const reply = items.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
  if (end.state === 'stopped' || live.stopRequested || !cutOffByUsage(end, reply)) {
    if (end.state === 'ended') {
      manager.limitTried.delete(sessionId);
    }
    return false;
  }
  const session = journal.getSession(sessionId) as Session;
  manager.deps.onUsageLimit?.(session);
  if (journal.isInternal(sessionId)) {
    return false;
  }
  const agent = session.agentName;
  const options = (session.runner?.options ?? []) as RunnerOption[];
  const models = options.find((option) => option.category === 'model');
  const was = models?.values.find((value) => value.id === models.current)?.label ?? models?.current ?? 'Its model';
  const until = /resets ([^.(\n]+?)\s*(?:\(|\.|$)/im.exec(`${end.error ?? ''}\n${reply}`)?.[1];
  const say = (text: string, moved: boolean) => journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'usage_limit', text, ...(moved ? { moved: true } : {}) } });
  const limited = () => {
    const resetsAt = manager.deps.resetsAtFor?.(session.runnerKind) ?? null;
    journal.setRunnerInfo(sessionId, {
      runner: {
        ...(journal.getSession(sessionId)?.runner ?? {}),
        limited: { turnId: turn.id, at: manager.deps.clock.now(), ...(resetsAt && resetsAt > 0 ? { resetsAt } : {}) },
      },
    });
  };
  const tried = [...(manager.limitTried.get(sessionId) ?? [])];
  const asked = items.find((item) => item.kind === 'user_message');
  // (a chat that may only read carries on only on a tool that can be held to it)
  const canUse = canUseFor(manager, session);
  for (;;) {
    const next = manager.deps.nextRouteFor?.(journal.getSession(sessionId) as Session, tried, canUse);
    const from = next?.from;
    if (from && !tried.some((route) => route.runner === from.runner && route.model === from.model)) {
      tried.push(from);
    }
    manager.limitTried.set(sessionId, tried);
    const done = next && tried.some((route) => route.runner === next.runner && route.model === next.model);
    // (a tool the chat cannot use is passed over, whether or not it has room)
    if (next && !done && canUse && !canUse(next.runner, next.runnerKind)) {
      tried.push({ runner: next.runner, model: next.model });
      continue;
    }
    if (!next || done || next.room === false) {
      // (said in its chat, and kept on the chat as the reply a limit stopped: while that reply is its last, the limit is
      // one thing in "Needs you", `stoppedByLimit`)
      say(`${next ? `Every option for ${agent} is out of usage` : `${was} is out of usage, and ${agent} has nothing else set to run on`}${until ? ` until ${until}` : ''}. Pick another model below, or add one to its tier in the model tiers (Global Settings).`, false);
      limited();
      return false;
    }
    tried.push({ runner: next.runner, model: next.model });
    const { sameTool: _same, room: _room, from: _from, ...route } = next;
    if (next.sameTool) {
      const lower = next.model?.toLowerCase();
      const model = next.model ? models?.values.find((value) => value.id === next.model || value.id.toLowerCase() === lower || value.label.toLowerCase() === lower) : undefined;
      if (!models || !model) {
        continue;
      }
      try {
        recordOptions(manager, sessionId, await live.adapter.setOption(models.id, model.id));
      } catch {
        continue;
      }
      const { limited: _limited, chosen: _chosen, ...runner } = journal.getSession(sessionId)?.runner ?? {};
      journal.setRunnerInfo(sessionId, { runner: { ...runner, route } });
      say(`${was} ran out · ${agent} carries on on ${model.label} in this chat.`, true);
      log.info('turn.retried_after_limit', { sessionId, turnId: turn.id });
      // The same chat, so it remembers everything up to the cut-off: it is told what happened and what it was on
      const again = journal.createTurn({ sessionId, source: 'system' });
      if (again.ok) {
        journal.upsertItem({ sessionId, turnId: again.value.id, kind: 'user_message', payload: { source: 'system', from: 'Relay', text: `Your last reply was cut off because the AI tool ran out of usage on the model you were on. You are now on another model. Carry on from where you stopped; do not start again. What you were asked:\n\n${String(asked?.payload.text ?? '')}` } });
      }
      return false;
    }
    if (session.dispatchId) {
      // (a helper on a task: its task is given again on its next option by whoever runs the task, in a new chat)
      say(`${was} ran out of usage part-way through this reply.`, false);
      limited();
      return false;
    }
    const label = `${next.runner}${next.model ? ` · ${next.model}` : ''}`;
    say(`${was} ran out · ${agent} carries on on ${label}.`, true);
    log.info('turn.moved_after_limit', { sessionId, turnId: turn.id, runner: next.runnerKind });
    const payload = asked ? journal.full(asked).payload : {};
    await restart(manager, sessionId, live, {
      note: noteFromRecords(manager, sessionId),
      from: 'records',
      by: 'relay',
      route,
      resend: {
        source: 'system',
        from: 'Relay',
        text: `The last message in this chat was cut off before it was answered: the AI tool it was on ran out of usage. You carry on from here. Answer it now:\n\n${String(payload.text ?? '')}`,
        images: Array.isArray(payload.images) ? (payload.images as { mimeType: string; data: string }[]) : undefined,
        files: Array.isArray(payload.files) ? (payload.files as { path: string; name: string }[]) : undefined,
      },
    });
    return true;
  }
}

/**
 * A reply its AI tool ended on an error of its own, said as the reply's text ("⚠ agent executor error: …", the turn
 * itself said to have ended), or that ended without a word right after Relay refused a step (Antigravity set to
 * request review stops the reply on any refusal): the tool's text is kept unseen, one plain line says what happened
 * (`carryOnSaid`), and Relay carries the reply on once by itself in the same chat, which is told what happened and
 * what it was asked (`carryOnAsk`). Stopped so again on the reply Relay carried on, the line only says so, and the
 * owner's next message carries on. Never a reply the owner stopped or a chat of Relay's own; a helper on a task is
 * carried on by whoever runs the task, and a chat where the owner's message already waits by that message.
 */
export function carryOnAfter(manager: SessionHost, sessionId: string, live: Live, turn: Turn, end: TurnEnd): void {
  const { journal, log } = manager.deps;
  const session = journal.getSession(sessionId);
  if (!session || manager.frozen || live.quiet || live.stopRequested || live.held || live.closing || live.gone || end.state !== 'ended' || journal.isInternal(sessionId) || manager.live.get(sessionId) !== live) {
    return;
  }
  const items = journal.listTurnItems(turn.id);
  const messages = items.filter((item) => item.kind === 'assistant_message' && !item.hidden);
  let why: CarryOn | undefined;
  for (const item of messages) {
    const found = typeof item.payload.text === 'string' ? toolErrorIn(item.payload.text) : undefined;
    if (found) {
      why = 'tool_error';
      // (the tool's own words are kept, unseen: the line says it plainly)
      journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'assistant_message', mode: 'merge', payload: { text: found.rest, toolError: found.error }, hidden: !found.rest });
    }
  }
  const refused = items.filter((item) => item.kind === 'question' && item.payload.refused === 'read_only').at(-1);
  if (!why && refused && !messages.some((item) => item.ordinal > refused.ordinal && typeof item.payload.text === 'string' && item.payload.text.trim())) {
    why = 'refused';
  }
  if (!why) {
    return;
  }
  const opening = items.find((item) => item.kind === 'user_message');
  const carryCount = opening?.payload.carryOn !== undefined ? (typeof opening.payload.carryOnCount === 'number' ? opening.payload.carryOnCount : 1) : 0;
  const progressed = items.some((item) => item.kind === 'tool_call' && (!refused || item.ordinal < refused.ordinal) && item.payload.status !== 'failed' && item.payload.status !== 'rejected');
  const again = why === 'tool_error' ? carryCount >= 1 : carryCount >= 3 || (carryCount >= 1 && !progressed);
  const waits = !!session.dispatchId || journal.queuedTurns(sessionId).length > 0 || openQuestions(manager, sessionId).some(ownQuestion);
  const outcome: CarryOnOutcome = again ? 'again' : waits ? 'said' : 'carried';
  journal.upsertItem({ sessionId, turnId: turn.id, itemId: `${turn.id}:carry-on`, kind: 'notice', payload: { noticeKind: 'carry_on', why, outcome, text: carryOnSaid(why, session.agentName, toolNameOf(session), outcome) } });
  log.info('turn.carry_on', { sessionId, turnId: turn.id, why, outcome });
  if (outcome !== 'carried') {
    return;
  }
  // (what it was asked: the owner's words, or what Relay asked it the time before)
  const asked = opening ? String(journal.full(opening).payload.text ?? '') : '';
  const step = typeof refused?.payload.command === 'string' ? refused.payload.command : typeof refused?.payload.title === 'string' ? refused.payload.title : undefined;
  const carried = journal.createTurn({ sessionId, source: 'system' });
  if (carried.ok) {
    journal.upsertItem({ sessionId, turnId: carried.value.id, kind: 'user_message', payload: { source: 'system', from: 'Relay', carryOn: why, carryOnCount: carryCount + 1, text: carryOnAsk(why, asked, step) } });
  }
}
