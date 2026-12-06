import type { LimitStop } from '../../shared/contracts/dashboard';
import type { Session } from '../../shared/contracts/journal';
import type { UsageRow } from '../../shared/contracts/usage';
import { limitStanding } from '../../shared/limits';
import type { JournalStore } from '../store/JournalStore';

/** The reply of a chat that a usage limit stopped, as the session manager keeps it on the chat (`afterUsageLimit`). */
export const limitedOf = (session: Session): { turnId: string; at: number; resetsAt?: number } | undefined => {
  const limited = session.runner?.limited as { turnId?: unknown; at?: unknown; resetsAt?: unknown } | undefined;
  return limited && typeof limited.turnId === 'string' && typeof limited.at === 'number'
    ? { turnId: limited.turnId, at: limited.at, ...(typeof limited.resetsAt === 'number' && limited.resetsAt > 0 ? { resetsAt: limited.resetsAt } : {}) }
    : undefined;
};

/**
 * The usage limits that have stopped work: THE rule for it (docs/plans/relay-core.md, rule 5). A chat counts when its
 * last reply was cut off by a limit and it had nothing else to run on (it could not be moved to another model, or was
 * cut off again on the one it was moved to), and nothing has been said to it since: its next reply, whoever starts
 * it, ends that. One thing for each AI tool, with who was stopped and when the limit that is reached starts again
 * (the latest of those reached; null when the tool does not say). Never a chat of Relay's own, or one marked done.
 */
export function stoppedByLimit(
  journal: Pick<JournalStore, 'limitedSessionIds' | 'getSession'>,
  usage: UsageRow[],
  now: number,
  toolOf: (runnerKind: string) => string = (kind) => kind,
  include?: (session: Session) => boolean,
): LimitStop[] {
  const stops = new Map<string, LimitStop>();
  // (only the chats whose last turn a limit stopped are read: the store keeps that fact beside `runner.limited`)
  for (const session of journal.limitedSessionIds().flatMap((id) => journal.getSession(id) ?? [])) {
    const limited = limitedOf(session);
    if (!limited || session.doneAt || session.state === 'working' || session.state === 'starting') {
      continue;
    }
    if (include && !include(session)) {
      continue;
    }
    const reached = usage.filter((row) => row.runnerKind === session.runnerKind && limitStanding(row, now) === 'reached');
    const resets = reached.map((row) => row.resetsAt ?? 0);
    const liveReset = reached.length && resets.every((at) => at > 0) ? Math.max(...resets) : null;
    const futurePersisted = limited.resetsAt && limited.resetsAt > now ? limited.resetsAt : null;
    const stop = stops.get(session.runnerKind) ?? { runnerKind: session.runnerKind, tool: toolOf(session.runnerKind), agents: [], sessions: [], resetsAt: liveReset ?? futurePersisted };
    if (stop.resetsAt === null && futurePersisted !== null) {
      stop.resetsAt = futurePersisted;
    } else if (stop.resetsAt !== null && futurePersisted !== null && futurePersisted > stop.resetsAt && liveReset === null) {
      stop.resetsAt = futurePersisted;
    }
    if (!stop.agents.includes(session.agentName)) {
      stop.agents.push(session.agentName);
    }
    stop.sessions.push(session.id);
    stops.set(session.runnerKind, stop);
  }
  return [...stops.values()];
}
