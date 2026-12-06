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

/** Where a chat starts, once it is worked out (`resolveStartRoute`): its row as it now is, and the conversation to carry on, if any. */
export type StartRoute = { session: Session; earlier: string | undefined } | { problem: string };

/** The need a chat was routed for, as kept on it (`routeNeed`). */
type RouteNeed = Parameters<NonNullable<SessionHost['deps']['routeFor']>>[1];

/**
 * Whether the chat keeps where it runs whatever its tier says: the owner moved it (`routeBy: 'owner'`), or picked a
 * model in its picker ('default' is not a pick: it hands the chat back to its tier).
 */
export function isOwnerPinned(runner: Record<string, unknown> | null | undefined): boolean {
  const model = (runner?.chosen as { model?: unknown } | undefined)?.model;
  return runner?.routeBy === 'owner' || (typeof model === 'string' && model !== '' && model !== 'default');
}

/** Whether a chat can use an AI tool, and the tools it was found not to be able to (`rejected`, in the order asked). */
type CanUse = ((runner: string, runnerKind: string) => boolean) & { rejected: string[] };

/**
 * Which AI tools a chat may run on: for a chat that may only read, one that can be held to it (`keepsReadOnly`, asked
 * with the chat as it would be there, once per tool); undefined for any other chat, which may use them all.
 */
export function canUseFor(manager: SessionHost, session: Session): CanUse | undefined {
  const keeps = manager.deps.keepsReadOnly;
  if (!keeps || accessOf(manager, session) !== 'read') {
    return undefined;
  }
  const seen = new Map<string, boolean>();
  const rejected: string[] = [];
  const canUse = (runner: string, runnerKind: string) => {
    const key = `${runner}\u0000${runnerKind}`;
    let held = seen.get(key);
    if (held === undefined) {
      held = keeps(runnerKind, { ...session, runnerKind, runner: { ...(session.runner ?? {}), route: { runner, runnerKind } } }) !== false;
      seen.set(key, held);
      if (!held) {
        rejected.push(runner);
      }
    }
    return held;
  };
  return Object.assign(canUse, { rejected });
}

/**
 * The one rule for where a chat runs, applied each time it starts (its first start, a resume after a restart or an
 * idle close, a fresh start): a chat the owner pinned, or given a route by whoever made it (`routeFixed`), stays where
 * it is; any other runs on the first usable option its agent's tier names now (`routeFor`), so it follows the tier
 * and comes back from a fallback Relay chose. A chat that may only read is never started on a tool that cannot be
 * held to it: it moves to the next option that can, or is not started, and the line says what to do. An unchanged
 * route writes nothing and carries the conversation on; a move says so in one line, and a move to another AI tool
 * starts from Relay's notes of a chat that has a conversation. `keepRoute`: this start keeps the route the chat was
 * just given (a fallback Relay moved it to, started at once), without pinning it for later starts.
 */
export function resolveStartRoute(manager: SessionHost, session: Session, earlier: string | undefined, keepRoute = false): StartRoute {
  const runner = session.runner ?? {};
  const was = runner.route as SessionRoute | undefined;
  const canUse = canUseFor(manager, session);
  const routeFor = manager.deps.routeFor;
  const given = runner.routeFixed as SessionRoute | undefined;
  const fixed = keepRoute || isOwnerPinned(runner) || !!given || !routeFor;
  const asked = fixed ? undefined : routeFor(session.agentName, { ...((runner.routeNeed ?? {}) as RouteNeed), ...(canUse ? { canUse } : {}) });
  // (the tier skipped a tool this chat cannot be held to read only on: what it gives instead may be out of usage, or nothing)
  const skipped = canUse?.rejected[0];
  if (skipped && asked?.room === false) {
    return { problem: outOfUsage(session, skipped, asked) };
  }
  if (skipped && !fixed && !asked) {
    return { problem: nothingHeld(session, skipped) };
  }
  const picked = fixed ? (was ?? given) : (asked ?? was);
  const gated = holdToReadOnly(manager, session, picked, canUse);
  if ('problem' in gated) {
    return gated;
  }
  const next = gated.route;
  if (!next || (was && sameRoute(next, was) && next.runnerKind === session.runnerKind)) {
    return { session, earlier };
  }
  return moveTo(manager, session, next, earlier);
}

function sameRoute(a: SessionRoute, b: SessionRoute): boolean {
  return a.runner === b.runner && a.runnerKind === b.runnerKind && a.model === b.model && a.effort === b.effort;
}

/** The AI tool a chat runs on, named for the owner. */
function toolName(session: Session, route: SessionRoute | undefined): string {
  return route?.runner ?? (session.runnerKind === 'claude' ? 'Claude Code' : session.runnerKind.charAt(0).toUpperCase() + session.runnerKind.slice(1));
}

/** Why a chat that may only read is not started: every option that can be held to it is at its usage limit. */
function outOfUsage(session: Session, tool: string, next: SessionRoute): string {
  const label = `${next.runner}${next.model ? ` · ${next.model}` : ''}`;
  return `${session.agentName} only reads here, and ${tool} cannot be kept read-only; ${label}, its next option that can be, is at its usage limit. Send your message again once it has room, or add another Claude Code or Codex model to ${session.agentName}'s tier in the model tiers (Global Settings).`;
}

/** Why a chat that may only read is not started: no option it has can be held to it. */
function nothingHeld(session: Session, tool: string): string {
  return `${session.agentName} only reads here, and ${tool} cannot be kept read-only: it runs commands and changes files without asking Relay. Add a Claude Code or Codex model to ${session.agentName}'s tier in the model tiers (Global Settings), and send your message again.`;
}

/**
 * The read-only gate: `route` (or, with none, the chat's own tool) when the chat may use it; else the next option of
 * its agent's list that can be held to read only and has room; else why it is not started.
 */
function holdToReadOnly(manager: SessionHost, session: Session, route: SessionRoute | undefined, canUse: CanUse | undefined): { route: SessionRoute | undefined } | { problem: string } {
  const tool = toolName(session, route);
  if (!canUse || canUse(tool, route?.runnerKind ?? session.runnerKind)) {
    return { route };
  }
  const candidate: Session = route ? { ...session, runnerKind: route.runnerKind, runner: { ...(session.runner ?? {}), route } } : session;
  const tried: { runner: string; model?: string }[] = [];
  for (let step = 0; step < 12; step++) {
    const next = manager.deps.nextRouteFor?.(candidate, tried, canUse);
    if (!next) {
      break;
    }
    if (!canUse(next.runner, next.runnerKind)) {
      tried.push({ runner: next.runner, model: next.model });
      continue;
    }
    // (every option that can be held is out of usage: not started there to be cut off at once)
    if (next.room === false) {
      return { problem: outOfUsage(session, tool, next) };
    }
    const label = `${next.runner}${next.model ? ` · ${next.model}` : ''}`;
    return { route: { runner: next.runner, runnerKind: next.runnerKind, ...(next.model ? { model: next.model } : {}), ...(next.effort ? { effort: next.effort } : {}), why: `${session.agentName} runs on ${label} here: ${tool} cannot be kept read-only.`, tag: `${tool} cannot be kept read-only` } };
  }
  return { problem: nothingHeld(session, tool) };
}

/**
 * Moves a chat to `route`, said in one line. On the same AI tool the conversation is kept; on another, what the old
 * tool offered is dropped, the old conversation is not carried on, and a resumed chat that has one starts from
 * Relay's notes of it (a fresh start keeps the note its agent wrote). A pick Relay made before is not kept.
 */
function moveTo(manager: SessionHost, session: Session, route: SessionRoute, earlier: string | undefined): StartRoute {
  const { journal, log } = manager.deps;
  const { sameTool: _same, from: _from, room: _room, ...clean } = route as NextRoute;
  const sameTool = clean.runnerKind === session.runnerKind;
  if (!sameTool && earlier && journal.hasVisibleUserMessage(session.id)) {
    prime(manager, session.id, { note: noteFromRecords(manager, session.id), from: 'records', by: 'relay' });
  }
  const now = { ...(journal.getSession(session.id)?.runner ?? {}) } as Record<string, unknown>;
  if (now.routeBy === 'relay') {
    delete now.routeBy;
  }
  const chosen = now.chosen as { model?: string } | undefined;
  if (chosen?.model === 'default' || (!sameTool && chosen)) {
    const { model: _model, ...rest } = chosen;
    if (sameTool && Object.keys(rest).length) {
      now.chosen = rest;
    } else {
      delete now.chosen;
    }
  }
  if (!sameTool) {
    // (what the old tool offered is not what this one offers; it says its own when it starts)
    delete now.options;
    delete now.capabilities;
    delete now.context;
  }
  journal.setRunnerInfo(session.id, { runner: { ...now, route: clean } });
  if (!sameTool) {
    journal.setRunnerKind(session.id, clean.runnerKind);
  }
  journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: clean.why } });
  log.info(session.runner?.route ? 'session.rerouted' : 'session.routed', { sessionId: session.id, agent: session.agentName, from: session.runnerKind, to: clean.runnerKind });
  return { session: journal.getSession(session.id) as Session, earlier: sameTool ? earlier : undefined };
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
  // ('default' with a route is a stale pick: the route, from the tier, says the model)
  if (chosen?.model && !(route && chosen.model === 'default')) {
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
 * - Antigravity tightened into `read` or `ask` needs `isolateAntigravityReadOnly` (and the read-only gate of `resolveStartRoute` for `read`).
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
