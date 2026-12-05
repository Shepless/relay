import type { Session } from '../../shared/contracts/journal';
import { dialectFor } from '../acp/dialects';
import type { RunnerOption } from '../runners/RunnerAdapter';
import { modeFor, type Access } from './access';
import { noteFromRecords, prime } from './sessionFresh';
import { recordOptions } from './sessionOptions';
import type { Live, NextRoute, SessionHost, SessionRoute } from './sessionTypes';

/**
 * What a chat's agent may touch (`SessionManager`'s access group): the one reading of its level, a chat moved to the
 * AI tool its agent now runs on or held to one that can be kept read-only, a chat of another Relay home's, and the
 * tool put in the mode that fits when it starts and when its level changes.
 */

/**
 * What a chat's agent may do, the one reading of it: its agent file's level, except that a chat asked only to look
 * reads only, and so does every chat in the project folder of a project on the new core; one given work that
 * changes files (knowledge kept in Relay's records) keeps its level, and is watched.
 */
export function accessOf(manager: SessionHost, session: Session): Access {
  const wanted = manager.deps.settingsFor?.(session) ?? {};
  const runner = session.runner;
  const access = wanted.access ?? (wanted.readOnly ? 'read' : undefined);
  const sealed = !runner?.mayChange && manager.deps.projectFolder?.looksOnly(session) === true;
  return runner?.lookOnly || sealed ? 'read' : access && !(runner?.mayChange && access === 'read') ? access : manager.deps.permissions?.() === 'ask' ? 'ask' : 'auto';
}

/**
 * A chat whose agent now runs on another AI tool than the one the chat was made on (the owner moved the agent since:
 * 2026-11-30, a Coder made on Claude Code was started on Antigravity after a restart, still labelled, spoken to and
 * resumed as Claude Code, and lost its conversation). Its runner is started from the agent as it is now
 * (`launchFor`), so the chat is moved to that tool first: its tool is set, what the old tool offered is dropped,
 * the old tool's conversation id is not sent (the caller drops it), and a chat with a conversation starts from
 * Relay's notes of it, as any move to another tool does. One line says so. Not a chat routed somewhere on purpose
 * (its route decides where it runs). Undefined when nothing moved.
 */
export function followAgent(manager: SessionHost, session: Session): Session | undefined {
  const now = session.runner?.route ? undefined : manager.deps.launchKindFor?.(session);
  if (!now || now === session.runnerKind) {
    return undefined;
  }
  const { journal, log } = manager.deps;
  const talked = journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden);
  if (talked) {
    prime(manager, session.id, { note: noteFromRecords(manager, session.id), from: 'records', by: 'relay' });
  }
  // (what the old tool offered, and a model picked on it, are not this one's: it says its own when it starts)
  const { options: _options, capabilities: _capabilities, context: _context, chosen: _chosen, ...runner } = { ...(journal.getSession(session.id)?.runner ?? {}) } as Record<string, unknown>;
  journal.setRunnerInfo(session.id, { runner });
  journal.setRunnerKind(session.id, now);
  const tool = (kind: string) => (kind === 'claude' ? 'Claude Code' : kind.charAt(0).toUpperCase() + kind.slice(1));
  const why = `${session.agentName} now runs on ${tool(now)}, not ${tool(session.runnerKind)}: ${talked ? 'it starts again here from Relay\'s notes of this chat.' : 'this chat starts there.'}`;
  journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: why } });
  log.info('session.agent_moved', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: now });
  return journal.getSession(session.id) as Session;
}

/**
 * A chat of another Relay home's (its store was copied from there): its AI tool's conversation is that Relay's, so it
 * is not picked up here. Like a move to another tool, it starts from Relay's notes of the chat, and one line says so.
 */
export function notOwnConversation(manager: SessionHost, session: Session): void {
  const { journal, log } = manager.deps;
  if (journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden)) {
    prime(manager, session.id, { note: noteFromRecords(manager, session.id), from: 'records', by: 'relay' });
  }
  journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: `This chat was started by another Relay (${String(session.runner?.home ?? 'another Relay folder')}): ${session.agentName} starts again here from Relay's notes of it, and that Relay's conversation is left as it is.` } });
  log.warn('session.other_home', { sessionId: session.id, agent: session.agentName });
}

/**
 * A chat that may only read (Lead, a chat in the project folder, a reviewer) is never run on an AI tool that cannot
 * be held to read only (`keepsReadOnly`: Antigravity set to "always-proceed"): such a tool runs commands and edits
 * without asking, and a write outside the project is seen by no check. It moves to the next option of its agent's
 * list that can be held, and one line says so ("Lead runs on Claude Code here: Antigravity cannot be kept
 * read-only"). With no such option, or only one out of usage, it is not started, and the line says what to do.
 */
export function holdToReadOnly(manager: SessionHost, session: Session): { session: Session; moved: boolean } | { problem: string } {
  const holds = (kind: string, candidate: Session) => manager.deps.keepsReadOnly?.(kind, candidate) !== false;
  if (accessOf(manager, session) !== 'read' || holds(session.runnerKind, session)) {
    return { session, moved: false };
  }
  const { journal } = manager.deps;
  const on = session.runner?.route as SessionRoute | undefined;
  const tool = on?.runner ?? session.runnerKind.charAt(0).toUpperCase() + session.runnerKind.slice(1);
  const tried: { runner: string; model?: string }[] = [];
  let next: NextRoute | undefined;
  for (let step = 0; step < 12; step++) {
    next = manager.deps.nextRouteFor?.(session, tried);
    const candidate: Session | undefined = next
      ? { ...session, runnerKind: next.runnerKind, runner: { ...(session.runner ?? {}), route: { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why: next.why, tag: next.tag } } }
      : undefined;
    if (!next || (candidate && holds(next.runnerKind, candidate))) {
      break;
    }
    tried.push({ runner: next.runner, model: next.model });
  }
  const finalCandidate: Session | undefined = next
    ? { ...session, runnerKind: next.runnerKind, runner: { ...(session.runner ?? {}), route: { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why: next.why, tag: next.tag } } }
    : undefined;
  if (!next || !finalCandidate || !holds(next.runnerKind, finalCandidate)) {
    return { problem: `${session.agentName} only reads here, and ${tool} cannot be kept read-only: it runs commands and changes files without asking Relay. Add a Claude Code or Codex model to ${session.agentName}'s tier in the model tiers (Global Settings), and send your message again.` };
  }
  // (every option that can be held is out of usage: not started there to be cut off at once, and moved back here again)
  if (next.room === false) {
    return { problem: `${session.agentName} only reads here, and ${tool} cannot be kept read-only; ${next.runner}${next.model ? ` · ${next.model}` : ''}, its next option that can be, is at its usage limit. Send your message again once it has room, or add another Claude Code or Codex model to ${session.agentName}'s tier in the model tiers (Global Settings).` };
  }
  const why = `${session.agentName} runs on ${next.runner}${next.model ? ` · ${next.model}` : ''} here: ${tool} cannot be kept read-only.`;
  const route: SessionRoute = { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why, tag: `${tool} cannot be kept read-only` };
  // (a chat with a conversation already: the agent on the new tool starts from Relay's notes of it, as any move does)
  const talked = journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden);
  if (talked) {
    prime(manager, session.id, { note: noteFromRecords(manager, session.id), from: 'records', by: 'relay', route });
  } else {
    const { options: _options, capabilities: _capabilities, context: _context, chosen: _chosen, ...runner } = { ...(session.runner ?? {}) } as Record<string, unknown>;
    journal.setRunnerInfo(session.id, { runner: { ...runner, route } });
    journal.setRunnerKind(session.id, route.runnerKind);
  }
  journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: why } });
  manager.deps.log.info('session.read_only_moved', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: route.runnerKind });
  return { session: journal.getSession(session.id) as Session, moved: true };
}

/**
 * Puts the session on what its agent file asks for, using the options the runner reports. A value
 * the runner does not offer is said in the transcript, with what is offered, and the session runs
 * on the runner's own choice. A read-only agent is started in the runner's planning mode when it
 * has one; what really holds it to "look, do not change" is the check after each of its replies.
 */
export async function applySettings(manager: SessionHost, session: Session, live: Live, reported: RunnerOption[]): Promise<void> {
  const wanted = { ...(manager.deps.settingsFor?.(session) ?? {}) };
  const runner = manager.deps.journal.getSession(session.id)?.runner;
  const route = runner?.route as SessionRoute | undefined;
  if (route) {
    wanted.model = route.model;
    wanted.effort = route.effort;
  }
  // What the owner picked in the chat wins over both, every time it starts: their choice is kept until they change it
  const chosen = runner?.chosen as { model?: string; effort?: string } | undefined;
  if (chosen?.model) {
    wanted.model = chosen.model;
  }
  if (chosen?.effort) {
    wanted.effort = chosen.effort;
  }
  live.access = accessOf(manager, manager.deps.journal.getSession(session.id) ?? session);
  live.readOnly = live.access === 'read';
  let options = reported;
  const apply = async (category: RunnerOption['category'], value: string | undefined, name: string) => {
    if (!value) {
      return;
    }
    const option = options.find((candidate) => candidate.category === category);
    const lower = value.toLowerCase();
    const match = option?.values.find((candidate) => candidate.id === value) ?? option?.values.find((candidate) => candidate.id.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
    if (!option || !match) {
      manager.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'setting_unavailable', setting: name, wanted: value, offered: option?.values.map((candidate) => candidate.id) ?? [] } });
      manager.deps.log.info('session.setting_unavailable', { sessionId: session.id, setting: name });
      return;
    }
    if (option.current !== match.id) {
      try {
        options = await live.adapter.setOption(option.id, match.id);
      } catch {
        manager.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'setting_refused', setting: name, wanted: value } });
      }
    }
  };
  // The model first: what a runner offers for effort can depend on it
  await apply('model', wanted.model, 'model');
  await apply('effort', wanted.effort, 'effort');
  // The tool's mode follows from what the agent may do: its table says which mode fits, and a tool
  // that offers none of them is left as it is. What holds an agent to its level is Relay's own
  // rule for permission requests and the check after each reply, not the mode.
  const modes = options.find((candidate) => candidate.category === 'permission_mode')?.values ?? [];
  await apply('permission_mode', modeFor(live.access, dialectFor(session.runnerKind), modes.map((candidate) => candidate.id)), 'mode');
  recordOptions(manager, session.id, options);
  const info = manager.deps.journal.getSession(session.id)?.runner ?? {};
  manager.deps.journal.setRunnerInfo(session.id, { runner: { ...info, readOnly: live.readOnly, access: live.access } });
}

/**
 * Whether tightening a live chat's access requires restarting/resuming its adapter so spawn-time isolation takes effect:
 * - Claude Code tightened into `read` needs `sessionMeta({ readOnly: true })` (`disallowedTools`) on `open`.
 * - Antigravity tightened into `read` or `ask` needs `isolateAntigravityReadOnly` (and `holdToReadOnly` for `read`).
 */
export function needsAccessRestart(manager: SessionHost, session: Session, live: Live, access: Access): boolean {
  if (access === live.access) {
    return false;
  }
  if (session.runnerKind === 'claude' && access === 'read') {
    return true;
  }
  if (session.runnerKind === 'antigravity' && (access === 'read' || access === 'ask')) {
    return true;
  }
  return false;
}

/**
 * Reads what a live chat's agent may do again, and when it has changed since the chat started (the owner set
 * Reviewer to read only while its chat was open), puts the AI tool in the mode that fits and records the new level.
 */
export async function refreshAccess(manager: SessionHost, sessionId: string, live: Live): Promise<void> {
  const { journal } = manager.deps;
  const session = journal.getSession(sessionId);
  if (!session || journal.isInternal(sessionId)) {
    return;
  }
  const access = accessOf(manager, session);
  if (access === live.access) {
    return;
  }
  live.access = access;
  live.readOnly = access === 'read';
  const options = (Array.isArray(session.runner?.options) ? session.runner.options : []) as RunnerOption[];
  const option = options.find((candidate) => candidate.category === 'permission_mode');
  const mode = option ? modeFor(access, dialectFor(session.runnerKind), option.values.map((candidate) => candidate.id)) : undefined;
  if (option && mode && option.current !== mode) {
    try {
      recordOptions(manager, sessionId, await live.adapter.setOption(option.id, mode));
    } catch {
      journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'setting_refused', setting: 'mode', wanted: mode } });
    }
  }
  journal.setRunnerInfo(sessionId, { runner: { ...(journal.getSession(sessionId)?.runner ?? {}), readOnly: live.readOnly, access } });
  manager.deps.log.info('session.access_changed', { sessionId, access });
}
