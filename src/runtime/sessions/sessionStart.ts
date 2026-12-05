import * as path from 'node:path';
import * as fs from 'node:fs';
import { SignInNeededError, type RunnerAdapter } from '../runners/RunnerAdapter';
import { scratchEnv } from '../core/lookCopy';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { Session } from '../../shared/contracts/journal';
import type { Live, OpenInput, SendInput, SessionHost } from './sessionTypes';
import { noteFromRecords, prime, reroute } from './sessionFresh';
import { applySettings, followAgent, holdToReadOnly, notOwnConversation } from './sessionAccess';
import { sendWaiting } from './sessionSend';
import { sinkFor } from './sessionSink';
import { runnerExited } from './turnFinish';

/**
 * How a chat is started (`SessionManager`'s start group): its row written, its agent started, a first message sent
 * the moment the agent is live, a chat started again, and the sign-in a tool asks for.
 */
/** Creates a session and starts its runner. The session is `idle` when this resolves, or `failed`. */
export async function open(manager: SessionHost, input: OpenInput): Promise<Outcome<Session>> {
  return manager.start(create(manager, input), undefined);
}

/**
 * Writes a chat's row with its agent not started: closed from the start, as one that sat idle is. The owner's first
 * message to it starts its agent (`sendWhenLive`). For the project's own chat, which is there before it is used.
 */
export function openClosed(manager: SessionHost, input: OpenInput): Session {
  const session = create(manager, input);
  manager.deps.journal.setSessionState(session.id, 'stopped');
  manager.retired.add(session.id);
  return manager.deps.journal.getSession(session.id) as Session;
}

/** Writes a chat's row, with where it runs and what it may do: `starting`, its runner not started yet. */
function create(manager: SessionHost, input: OpenInput): Session {
  // Decided once, when the chat is made: a chat that is continued later stays where it started
  // (a route given by whoever starts the chat, such as a knowledge check on a fast model, is used as it is)
  const asked = { differFromSession: input.differFromSession, secondOpinion: input.secondOpinion, tier: input.tier, round: input.round, ...(input.step ? { step: input.step } : {}) };
  const route = input.internal ? undefined : (input.route ?? manager.deps.routeFor?.(input.agentName, asked));
  const { differFromSession: _unused, secondOpinion: _second, tier: _tier, round: _round, step: _step, route: _route, lookOnly, mayChange, folders, ...row } = input;
  const session = manager.deps.journal.createSession({ ...row, runnerKind: route?.runnerKind ?? input.runnerKind });
  if (route) {
    // (a route Relay chose is chosen again at each fresh start, for the same need: `reroute`)
    // (a route given for a builder's step, such as the small fixes on the Fast tier, keeps that step as its need)
    const need = input.route ? (input.route.step ? { step: input.route.step } : undefined) : asked;
    manager.deps.journal.setRunnerInfo(session.id, { runner: { route, ...(need ? { routeNeed: need } : {}) } });
    manager.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: route.why } });
    manager.deps.log.info('session.routed', { sessionId: session.id, agent: input.agentName, runner: route.runnerKind });
  }
  if (lookOnly) {
    // Asked only to look and answer: held to read only for as long as this chat lives
    manager.deps.journal.setRunnerInfo(session.id, { runner: { ...(manager.deps.journal.getSession(session.id)?.runner ?? {}), lookOnly: true } });
  } else if (mayChange) {
    // Given work that changes files, such as knowledge upkeep by an agent that otherwise only looks: not read only in this chat
    manager.deps.journal.setRunnerInfo(session.id, { runner: { ...(manager.deps.journal.getSession(session.id)?.runner ?? {}), mayChange: true } });
  }
  if (folders?.length) {
    manager.deps.journal.setRunnerInfo(session.id, { runner: { ...(manager.deps.journal.getSession(session.id)?.runner ?? {}), folders } });
  }
  return manager.deps.journal.getSession(session.id) as Session;
}

/**
 * Starts a chat with the owner's first message already in it: the chat's row, the turn and the message are written
 * and this returns; the agent is started behind it, and the message is sent the moment it is live (a new chat's
 * message shows at once, not after the seconds its AI tool takes to start). `ready` runs once, when the agent is
 * first live and before the message goes: what the owner picked for it (its model). A start that fails is said on
 * the waiting turn (see `startRunner`), and the message is kept for when the chat is started again.
 */
export function openWith(manager: SessionHost, input: OpenInput, first: SendInput, ready?: (sessionId: string) => Promise<void>): Outcome<Session> {
  if (manager.frozen) {
    return refuse('conflict', 'Relay is closing');
  }
  const session = create(manager, input);
  const recorded = manager.record(session.id, first);
  if (!recorded.ok) {
    return recorded;
  }
  manager.waiting.add(session.id);
  if (ready) {
    manager.onceLive.set(session.id, () => ready(session.id));
  }
  manager.track(session.id, manager.start(session, undefined));
  return ok(manager.deps.journal.getSession(session.id) as Session);
}

/**
 * Starts a stopped, failed or interrupted session's runner again, continuing the runner's own
 * session when the runner can. Never called without the user (brief, section 8.3).
 */
export async function resume(manager: SessionHost, sessionId: string, options?: { preserveAutoContinues?: boolean }): Promise<Outcome<Session>> {
  // (asked again while it is still being started, as after a restart when it was both cut off mid-reply
  // and in charge of running work: the second asker waits for the same start instead of tripping over it)
  const opening = manager.resuming.get(sessionId);
  if (opening) {
    return opening;
  }
  if (manager.live.has(sessionId)) {
    return refuse('conflict', `session ${sessionId} is already running`);
  }
  const moved = manager.deps.journal.setSessionState(sessionId, 'starting');
  if (!moved.ok) {
    return moved;
  }
  // Manual resume clears any previous restart crash-loop history cleanly; automatic restart recovery preserves it
  if (!options?.preserveAutoContinues && moved.value.runner && Array.isArray((moved.value.runner as Record<string, unknown>).autoContinues)) {
    const cleaned = { ...(moved.value.runner as Record<string, unknown>) };
    delete cleaned.autoContinues;
    manager.deps.journal.setRunnerInfo(sessionId, { runner: cleaned });
  }
  const started = manager.start(moved.value, moved.value.runnerSessionId ?? undefined);
  manager.resuming.set(sessionId, started);
  void started.finally(() => manager.resuming.get(sessionId) === started && manager.resuming.delete(sessionId));
  return started;
}

/** Signs in to the session's runner with the method the user chose on the sign-in card, then starts the session. */
export async function signIn(manager: SessionHost, sessionId: string, methodId: string): Promise<Outcome<Session>> {
  if (manager.live.has(sessionId)) {
    return refuse('conflict', `session ${sessionId} is already running`);
  }
  const moved = manager.deps.journal.setSessionState(sessionId, 'starting');
  if (!moved.ok) {
    return moved;
  }
  return manager.start(moved.value, moved.value.runnerSessionId ?? undefined, methodId);
}

export function start(manager: SessionHost, session: Session, earlierRunnerSessionId: string | undefined, authenticate?: string): Promise<Outcome<Session>> {
  if (manager.frozen) {
    return Promise.resolve(refuse('conflict', 'Relay is closing'));
  }
  const started = startRunner(manager, session, earlierRunnerSessionId, authenticate);
  manager.startings.add(started);
  void started.finally(() => manager.startings.delete(started));
  return started;
}

async function startRunner(manager: SessionHost, given: Session, earlier: string | undefined, authenticate?: string, attempt = 1): Promise<Outcome<Session>> {
  const { journal, log } = manager.deps;
  const internal = journal.isInternal(given.id);
  if (!internal && !earlier) {
    given = reroute(manager, given);
  }
  // (its agent was moved to another AI tool since this chat was made: the chat moves with it, before anything reads its tool)
  const followed = internal ? undefined : followAgent(manager, given);
  given = followed ?? given;
  // (a chat that may only read is never started on an AI tool that cannot be held to it: it moves to one that can)
  const held = internal ? { session: given, moved: false } : holdToReadOnly(manager, given);
  if ('problem' in held) {
    journal.upsertItem({ sessionId: given.id, turnId: manager.waiting.has(given.id) ? (journal.queuedTurns(given.id)[0]?.id ?? null) : null, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: held.problem } });
    log.warn('session.read_only_not_held', { sessionId: given.id, agent: given.agentName, runner: given.runnerKind });
    const failed = journal.setSessionState(given.id, 'failed');
    return failed.ok ? refuse('conflict', held.problem) : failed;
  }
  const session = held.session;
  // (another Relay home's chat, in a store copied from it: its conversation is that Relay's, and is never continued here;
  // and one that works in a copy that Relay made is not started at all: the copy is that Relay's)
  if (session.cwd && manager.deps.home?.othersCopy?.(session.cwd)) {
    const problem = `This chat works in a copy of the project that another Relay made (${session.cwd}): it is not started here.`;
    journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: problem } });
    log.warn('session.other_home_copy', { sessionId: session.id });
    const failed = journal.setSessionState(session.id, 'failed');
    return failed.ok ? refuse('conflict', problem) : failed;
  }
  // (a chat of Relay's own too: never that Relay's conversation, though nothing is said in it)
  const foreign = !!earlier && manager.deps.home?.owns(session) === false;
  if (foreign && !internal) {
    notOwnConversation(manager, session);
  }
  // (moved to another AI tool: the earlier conversation was the other tool's, and is not continued)
  const earlierRunnerSessionId = held.moved || followed || foreign ? undefined : earlier;
  const facts = { sessionId: session.id, agent: session.agentName, runner: session.runnerKind };
  let starting: RunnerAdapter | undefined;
  try {
    const adapter = manager.deps.adapterFor(session, sinkFor(manager, session.id, () => starting));
    starting = adapter;
    // (a chat that only looks works in a copy of the project of its own: its recorded folder stays the project)
    const lookFolder = internal ? undefined : await manager.deps.lookCopy?.ready(session);
    const sessionCwd = lookFolder ?? session.cwd ?? process.cwd();
    const baseFolders = Array.isArray(session.runner?.folders) ? (session.runner.folders as string[]) : [];
    const uploadsOutsideCwd =
      !internal &&
      Boolean(manager.deps.uploadsDir) &&
      (() => {
        const rel = path.relative(sessionCwd, manager.deps.uploadsDir!);
        return rel.startsWith('..') || path.isAbsolute(rel);
      })();
    const uploadsDir = uploadsOutsideCwd ? manager.deps.uploadsDir : undefined;
    if (uploadsDir) {
      try {
        fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
      } catch {
        // ignore if read-only test dir
      }
    }
    const folders = uploadsDir && !baseFolders.includes(uploadsDir) ? [...baseFolders, uploadsDir] : baseFolders;
    const opened = await adapter.open({
      cwd: sessionCwd,
      resume: earlierRunnerSessionId ? { runnerSessionId: earlierRunnerSessionId } : undefined,
      mcpServers: internal ? [] : manager.deps.mcpServersFor?.(session),
      authenticate,
      folders: folders.length ? folders : undefined,
      env: lookFolder ? scratchEnv(lookFolder) : undefined,
    });
    if (manager.frozen) {
      // The host began to go away while this runner was starting: it is ended at once, and nothing
      // is written, so the chat is found "starting" at the next start and picked up like any other
      await adapter.close().catch(() => undefined);
      await manager.deps.registry.closeSession(session.id).catch(() => undefined);
      return refuse('conflict', 'Relay is closing');
    }
    // (what the session already holds, such as where it was routed, is kept)
    // (and the Relay home that started it, so a copy of this store elsewhere never continues its conversation)
    journal.setRunnerInfo(session.id, { runnerSessionId: opened.runnerSessionId, runner: { ...(journal.getSession(session.id)?.runner ?? {}), capabilities: opened.capabilities, options: opened.options, ...(manager.deps.home ? { home: manager.deps.home.home } : {}) } });
    if (earlierRunnerSessionId && !opened.resumed) {
      // (its tool could not carry on the conversation in the new folder: it starts from Relay's notes of the chat)
      if (lookFolder && journal.listItems(session.id).some((item) => item.kind === 'user_message' && !item.hidden)) {
        prime(manager, session.id, { note: noteFromRecords(manager, session.id), from: 'records', by: 'relay' });
      }
      // Said in the transcript: the agent no longer remembers what came before
      journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'context_not_restored' } });
    }
    if (!internal && !session.baseTree && session.cwd && manager.deps.changes) {
      const base = await manager.deps.changes.snapshot(session.cwd, facts);
      if (base) {
        journal.setBaseTree(session.id, base);
        await manager.deps.changes.pin(session.cwd, `sessions/${session.id}`, base);
      }
    }
    if (manager.frozen) {
      await adapter.close().catch(() => undefined);
      await manager.deps.registry.closeSession(session.id).catch(() => undefined);
      return refuse('conflict', 'Relay is closing');
    }
    const live: Live = {
      adapter,
      turnId: undefined,
      stopRequested: false,
      // (turns left queued by a restart wait for the user, unless Relay is set to carry on by itself)
      held: !manager.deps.continueAfterRestart && journal.queuedTurns(session.id).length > 0,
      preambleDue: !opened.resumed && !internal,
      pumping: undefined,
      closing: false,
      gone: false,
      readOnly: false,
      access: manager.deps.permissions?.() === 'ask' ? 'ask' : 'auto',
      lastActivity: manager.deps.clock.now(),
      lookFolder,
    };
    manager.live.set(session.id, live);
    if (!internal) {
      await applySettings(manager, session, live, opened.options);
    }
    // (a new chat's own settings, once, before its first message goes)
    const once = manager.onceLive.get(session.id);
    if (once) {
      manager.onceLive.delete(session.id);
      await once().catch(() => undefined);
    }
    if (manager.frozen) {
      if (manager.live.get(session.id) === live) {
        manager.live.delete(session.id);
      }
      live.closing = true;
      await adapter.close().catch(() => undefined);
      await manager.deps.registry.closeSession(session.id).catch(() => undefined);
      return refuse('conflict', 'Relay is closing');
    }
    void adapter.exited.then(() => {
      live.gone = true;
      return runnerExited(manager, session.id, live);
    });
    log.info('session.opened', { ...facts, resumed: opened.resumed });
    manager.retired.delete(session.id);
    const idle = journal.setSessionState(session.id, 'idle');
    if (idle.ok) {
      for (const listener of [...manager.openListeners]) {
        try {
          listener(idle.value);
        } catch {
          log.warn('session.listener_failed', facts);
        }
      }
    }
    // A message that was waiting for this chat to start is sent now
    sendWaiting(manager, session.id, live);
    return idle;
  } catch (error) {
    if (starting && manager.live.get(session.id)?.adapter === starting) {
      manager.live.delete(session.id);
    }
    if (manager.frozen) {
      // Relay is closing (the store may already be shut): the runner is ended, and nothing more is written
      await starting?.close().catch(() => undefined);
      await manager.deps.registry.closeSession(session.id).catch(() => undefined);
      return refuse('conflict', 'Relay is closing');
    }
    await starting?.close().catch(() => undefined);
    log.warn('session.open_failed', facts);
    // A message waits for this start (the owner sent it to a closed or a new chat): what went wrong is said on
    // that turn, with what was tried, and the message is kept for when the chat is started again
    const unsent = manager.waiting.has(session.id) ? journal.queuedTurns(session.id)[0] : undefined;
    const plain = !(error instanceof SignInNeededError) && !(error instanceof Error && error.name === 'SessionBusyError');
    if (unsent && plain && attempt === 1) {
      // (tried once more before anything is said: a start that fails for a passing reason is not the owner's to deal with)
      await manager.deps.registry.closeSession(session.id);
      log.info('session.open_retried', facts);
      return startRunner(manager, session, earlierRunnerSessionId, authenticate, 2);
    }
    journal.upsertItem({
      sessionId: session.id,
      turnId: unsent?.id ?? null,
      kind: 'notice',
      payload:
        error instanceof SignInNeededError
          ? { noticeKind: 'sign_in_needed', methods: error.methods, text: error.message, ...(unsent ? { unsent: true } : {}) }
          : { noticeKind: plain ? 'runner_start_failed' : 'resume_busy', text: error instanceof Error ? error.message : String(error), ...(unsent ? { unsent: true, tried: attempt } : {}) },
    });
    await manager.deps.registry.closeSession(session.id);
    const failed = journal.setSessionState(session.id, 'failed');
    return failed.ok ? refuse('conflict', `the runner for session ${session.id} could not be started`) : failed;
  }
}
