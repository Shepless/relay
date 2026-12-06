import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Session } from '../../../src/shared/contracts/journal';
import { chatStanding, chatsAsking, type Need } from '../../../src/shared/needs';
import { chatTitle } from '../../../src/shared/title';
import type { SliceEntry } from './model';

export interface ChatRow {
  id: string;
  title: string;
  agent: string;
  at: number;
  /** The slice it builds, when it is a slice's chat. */
  slice: SliceEntry | undefined;
  state: 'needs' | 'work' | 'done' | 'open';
}

/** Every conversation the owner started that holds something to see (the engine says which: `shows`), newest first. */
export function chatRows(sessions: Session[], entries: SliceEntry[], dashboard: Dashboard | undefined, /** What needs the owner (src/shared/needs.ts): a chat "needs you" when, and only when, something in that list is asked in it. */ needs: Need[]): ChatRow[] {
  // (a chat stands one way, here and at the top of its own page: src/shared/needs.ts. A slice's own question is
  // asked in its chat, so the list of what needs the owner is read too)
  const asks = chatsAsking(needs);
  const works = new Map([...(dashboard?.now ?? []), ...(dashboard?.yourTurn ?? []), ...(dashboard?.recent ?? [])].map((work) => [work.sessionId, work]));
  return sessions
    // (the owner's own chats: one Relay began (a slice's build, knowledge upkeep) opens from its slice or topic)
    // (never one with nothing to show: a chat Relay opened for a slice's job holds nothing until its agent is told how it ended)
    // (never the project's own chat: that is the conversation on the Lead page)
    .filter((session) => !session.parentSessionId && session.runner?.byOwner !== false && session.shows !== false && !session.project)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 300)
    .map((session) => ({
      id: session.id,
      title: chatTitle(session) || 'Untitled chat',
      agent: session.agentName,
      at: session.updatedAt,
      slice: entries.find((entry) => (entry.slice.chatId ?? entry.slice.sessionId) === session.id),
      state: asks.has(session.id) ? 'needs' : chatStanding(works.get(session.id), session),
    }));
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** The chats "Delete old chats" would delete: not changed for a week, with no agent at work in them. */
export function oldChats(rows: ChatRow[], now: number): string[] {
  return rows.filter((row) => row.state !== 'work' && row.state !== 'needs' && now - row.at > WEEK).map((row) => row.id);
}

/** The chats an agent is at work in right now, by title. */
export function worksOn(dashboard: Dashboard | undefined, agent: string): string[] {
  const has = (node: WorkNode): boolean => (node.agent === agent && (node.state === 'working' || node.state === 'starting' || node.state === 'waiting')) || node.children.some(has);
  return [...(dashboard?.now ?? []), ...(dashboard?.yourTurn ?? [])].filter((work) => has(work.root)).map((work) => work.title);
}

/** What deleting several chats did, in words. */
export function deletedSaid(result: { deleted: number; kept: string[]; problem: string | null }): { text: string; bad: boolean } | undefined {
  if (result.problem) {
    return { text: result.problem, bad: true };
  }
  if (!result.deleted && !result.kept.length) {
    return undefined;
  }
  const deleted = result.deleted ? `Deleted ${result.deleted} chat${result.deleted === 1 ? '' : 's'}.` : '';
  const kept = result.kept.length ? ` Not deleted: ${result.kept.map((line) => line.replace(/\.?$/, '.')).join(' ')}` : '';
  return { text: `${deleted}${kept}`.trim(), bad: result.kept.length > 0 };
}
