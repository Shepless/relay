import type { QuestionPayload } from '../../shared/contracts/items';
import { commandOf } from '../acp/requests/PermissionRequests';
import type { RunnerAdapter, SessionSink } from '../runners/RunnerAdapter';
import { decide, relayTool, type Access } from './access';
import { headsUpItemId, headsUpSaid, HEADS_UP_NOTICE, installedAppOf, type Step } from './appHeadsUp';
import { accessOf } from './sessionAccess';
import { recordOptions } from './sessionOptions';
import { settleNeedsUser } from './sessionQuestions';
import type { SessionHost } from './sessionTypes';
import { tokensFromUsage } from './turnTokens';

/** How an agent's events are taken in (`SessionManager`'s sink): its items, words, questions, options and counts. */

/**
 * A heads-up before an agent starts an installed app (`installedAppOf`, worded by `headsUpSaid`): a card in its chat,
 * put before the step, and the window's toast (`onHeadsUp`). Once per app per chat (the card's id is the app's);
 * nothing waits for it and nothing is held back.
 */
export function headsUp(manager: SessionHost, sessionId: string, turnId: string | null, step: Step): void {
  const use = installedAppOf(step);
  const itemId = use ? headsUpItemId(use.app) : undefined;
  const { journal } = manager.deps;
  if (!use || !itemId || journal.getItem(sessionId, itemId)) {
    return;
  }
  const text = headsUpSaid(journal.getSession(sessionId)?.agentName ?? 'An agent', use);
  journal.upsertItem({ sessionId, turnId, itemId, kind: 'notice', payload: { noticeKind: HEADS_UP_NOTICE, app: use.app, text } });
  manager.deps.log.info('app.heads_up', { sessionId, app: use.app });
  try {
    manager.deps.onHeadsUp?.({ sessionId, app: use.app, text });
  } catch {
    // (the window's line closed as it was told)
  }
}

export function sinkFor(manager: SessionHost, sessionId: string, starting?: () => RunnerAdapter | undefined): SessionSink {
  const { journal } = manager.deps;
  return {
    item: ({ streamed, ...input }) => {
      const live = manager.live.get(sessionId);
      const turnId = live?.turnId ?? null;
      // (what an agent writes in a reply the owner is not shown, its hand-over note, is kept unseen)
      const hidden = live?.quiet ? { hidden: true } : {};
      // (a step about to start an installed app: the owner is told first, `headsUp`)
      if (input.kind === 'tool_call') {
        const step = input.payload as { title?: unknown; toolKind?: unknown; rawInput?: unknown };
        headsUp(manager, sessionId, turnId, { title: typeof step.title === 'string' ? step.title : undefined, toolKind: typeof step.toolKind === 'string' ? step.toolKind : undefined, command: commandOf(step.rawInput), input: step.rawInput });
      }
      if (streamed && input.itemId) {
        journal.streamItem({ sessionId, turnId, itemId: input.itemId, kind: input.kind, payload: input.payload, ...hidden });
      } else {
        journal.upsertItem({ sessionId, turnId, ...input, ...hidden });
      }
    },
    // (a reply the owner is not shown is not streamed to them either)
    delta: (input) => (manager.live.get(sessionId)?.quiet ? undefined : manager.deps.onDelta?.({ sessionId, ...input })),
    question: (payload: QuestionPayload) => {
      const asking = manager.live.get(sessionId);
      if (payload.questionKind === 'permission') {
        const said = payload as { toolKind?: string; command?: string };
        headsUp(manager, sessionId, asking?.turnId ?? null, { title: payload.title, toolKind: said.toolKind, command: said.command });
      }
      // (the adapter asking: the chat's own, or the one still being started, before the chat is live)
      const adapter = asking?.adapter ?? starting?.();
      if (adapter && payload.questionKind === 'permission') {
        // One rule for every tool: what the agent may do decides, and the decision is recorded on the card
        const asked = { toolKind: (payload as { toolKind?: string }).toolKind, title: payload.title, toolName: (payload as { toolName?: string }).toolName, command: (payload as { command?: string }).command };
        // (read now, not when the chat started: the level may have changed since)
        const now = journal.getSession(sessionId);
        const internal = journal.isInternal(sessionId);
        if (asking && now && !internal) {
          asking.access = accessOf(manager, now);
          asking.readOnly = asking.access === 'read';
        }
        const access: Access = asking?.access ?? (now && !internal ? accessOf(manager, now) : manager.deps.permissions?.() === 'ask' ? 'ask' : 'auto');
        const verdict = decide(access, asked);
        // (settled by Relay, whichever way: never the owner's answer, so the owner's next message is never taken for one)
        const settle = (option: { id: string } | undefined, more: Record<string, unknown>, reason: string) => {
          journal.upsertItem({ sessionId, itemId: payload.questionId, turnId: asking?.turnId ?? null, kind: 'question', payload: { ...payload, state: 'answered', answer: option?.id ?? 'refused', automatic: true, ...more } });
          adapter.answerQuestion(payload.questionId, option ? { optionId: option.id } : { cancel: true });
          manager.deps.log.info(more.refused ? 'question.refused' : 'question.allowed', { sessionId, questionId: payload.questionId, reason });
        };
        if (verdict === 'refuse') {
          // (the tool's own way to say no, so its step is answered once, as refused: never a cancel it may not take)
          return settle(payload.options.find((option) => option.kind === 'reject_once') ?? payload.options.find((option) => option.kind?.startsWith('reject')), { refused: 'read_only' }, 'read_only');
        }
        const always = payload.options.find((option) => option.kind === 'allow_always');
        const anyAllow = payload.options.find((option) => option.kind?.startsWith('allow'));
        // One of Relay's own tools is never the owner's to allow, whatever the agent may do: allowed for the rest
        // of the chat where the tool offers that (so it is not asked call after call), and never made a card.
        // Offered nothing that allows, it is withdrawn and the agent told so; still no card.
        const own = relayTool(asked);
        if (own) {
          const allow = always ?? anyAllow ?? payload.options.find((option) => !option.kind?.startsWith('reject'));
          return settle(allow, { relayTool: own, ...(allow ? {} : { refused: 'no_way_to_allow' }) }, 'relay_tool');
        }
        // (auto: for the rest of the chat where the tool offers that; read only: this once)
        if (verdict === 'allow') {
          const allow = ((access === 'auto' ? always : payload.options.find((option) => option.kind === 'allow_once')) ?? anyAllow) ?? payload.options.find((option) => !option.kind?.startsWith('reject'));
          // A request is a card only for an agent that asks: anything else Relay settles itself, even offered nothing that allows
          return settle(allow, allow ? {} : { refused: 'no_way_to_allow' }, access === 'read' ? 'read_only_safe' : 'automatic');
        }
      }
      journal.upsertItem({ sessionId, itemId: payload.questionId, turnId: manager.live.get(sessionId)?.turnId ?? null, kind: 'question', payload });
      if (journal.getSession(sessionId)?.state === 'working') {
        journal.setSessionState(sessionId, 'needs_user');
      }
      manager.deps.log.info('question.asked', { sessionId, turnId: manager.live.get(sessionId)?.turnId ?? null, questionId: payload.questionId, kind: payload.questionKind });
    },
    questionCancelled: (questionId) => {
      const item = journal.getItem(sessionId, questionId);
      if (item?.kind === 'question' && item.payload.state === 'open') {
        journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state: 'cancelled' } });
        settleNeedsUser(manager, sessionId);
      }
    },
    options: (options) => recordOptions(manager, sessionId, options),
    context: (used, size) => {
      const session = journal.getSession(sessionId);
      if (session) {
        journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), context: { used, size } } }, false, 'context');
      }
    },
    tokens: (usage) => {
      const live = manager.live.get(sessionId);
      const tokens = tokensFromUsage(usage);
      if (live?.turnId && tokens) {
        live.tokens = tokens;
      }
    },
  };
}
