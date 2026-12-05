import * as path from 'node:path';
import * as fs from 'node:fs';
import { cutOffByUsage } from './limits';
import { carryOnAsk, carryOnSaid, toolErrorIn, toolNameOf, type CarryOn, type CarryOnOutcome } from './toolError';
import { idleToClose, type IdleChat } from './idle';
import { decide, relayTool, type Access } from './access';
import { headsUpItemId, headsUpSaid, HEADS_UP_NOTICE, installedAppOf, type Step } from './appHeadsUp';
import { commandOf } from '../acp/requests/PermissionRequests';
import { titleFromSummary } from '../../shared/title';
import type { QuestionAnswer, QuestionPayload, QuestionUpload, UploadedFileRef } from '../../shared/contracts/items';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { ownQuestion } from '../../shared/questions';
import { splitSummary } from '../../shared/summary';
import { relativeInside } from '../../shared/contracts/changes';
import { NO_HOOKS } from '../core/folder';
import { git as defaultGit, type GitRunner } from '../git/Git';
import { SignInNeededError, type RunnerAdapter, type RunnerOption, type SessionSink, type TurnEnd } from '../runners/RunnerAdapter';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { Live, OpenInput, OwnAnswer, SendInput, SessionHost, SessionManagerDeps, TurnEnded } from './sessionTypes';
import { tokensFromUsage } from './turnTokens';
import { promptFor } from './promptParts';
import { answerAll, answerQuestion, askUser, cancelOpenQuestions, dismiss, openQuestions, settleNeedsUser, showQuestion, withdraw } from './sessionQuestions';
import { clearLimited, noteFromRecords, reroute, restart, startFresh } from './sessionFresh';
import { accessOf, applySettings, followAgent, holdToReadOnly, notOwnConversation } from './sessionAccess';
import { moveChat, recordOptions, setOption } from './sessionOptions';
import { continueQueue, delay, interrupt, record, send, sendWaiting, sendWhenLive, stop } from './sessionSend';
import { pump } from './sessionQueue';

export type { AgentSettings, NextRoute, OpenInput, OwnAnswer, SendInput, SessionHost, SessionManagerDeps, SessionRoute, TurnEnded } from './sessionTypes';
export { antigravityTurnTokens, tokensFromUsage } from './turnTokens';
export { HAND_OVER_ASK } from './sessionFresh';

/**
 * The session layer (brief, section 8.3): opens sessions on runners, runs their turns one at a time,
 * queues what arrives mid-turn, passes questions and answers, and closes what it opened. Everything
 * it knows is in the journal; what it holds in memory is only the live connection to each runner.
 */
export class SessionManager implements SessionHost {
  readonly live = new Map<string, Live>();
  private readonly turnListeners = new Set<(ended: TurnEnded) => void>();
  private readonly openListeners = new Set<(session: Session) => void>();
  readonly answerListeners = new Set<(sessionId: string, question: Item, answer: QuestionAnswer) => void>();
  readonly ownListeners = new Set<(sessionId: string, answers: OwnAnswer[]) => void>();
  /** Options a usage limit cut off for the message each chat is on: passed over when it moves on, forgotten after a reply that ends. */
  readonly limitTried = new Map<string, { runner: string; model?: string }[]>();
  /** Sessions closed only to free memory: mail may start them again without the user. */
  private readonly retired = new Set<string>();

  constructor(readonly deps: SessionManagerDeps) {}

  /** Called after every turn reaches its terminal state. Returns the function that stops listening. */
  onTurnEnded(listener: (ended: TurnEnded) => void): () => void {
    this.turnListeners.add(listener);
    return () => this.turnListeners.delete(listener);
  }

  /** Called when a session's runner is up (first start or resume). */
  onOpened(listener: (session: Session) => void): () => void {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  /** Called when the user answers a question that Relay itself asked (not the runner). */
  onRuntimeAnswer(listener: (sessionId: string, question: Item, answer: QuestionAnswer) => void): () => void {
    this.answerListeners.add(listener);
    return () => this.answerListeners.delete(listener);
  }

  /**
   * Called with the owner's answers to an agent's own questions (`ownQuestion`), once every one of them that was
   * open is settled: all of them together, in the order they were asked. One question alone is a list of one.
   */
  onOwnAnswers(listener: (sessionId: string, answers: OwnAnswer[]) => void): () => void {
    this.ownListeners.add(listener);
    return () => this.ownListeners.delete(listener);
  }

  /** Marks chats as closed for no reason of the user's (they sat idle, or the host restarted): mail may start them again. */
  markRetired(sessionIds: string[]): void {
    for (const id of sessionIds) {
      this.retired.add(id);
    }
  }

  /** True for a session that was closed only because it sat idle. */
  wasRetired(sessionId: string): boolean {
    return this.retired.has(sessionId);
  }

  askUser(sessionId: string, question: { title: string; options: { id: string; label: string; description?: string }[]; questionKind?: 'choice' | 'text'; upload?: QuestionUpload; context?: Record<string, unknown> }): Outcome<Item> {
    return askUser(this, sessionId, question);
  }

  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /**
   * The agents mid-step right now (what quitting for an update waits for, src/app/main/quitWait.ts): a live agent
   * process, not gone, with a reply of its running. Never a chat only recorded as working (no process: a host that
   * died left it so), and never Relay's own unseen chats (upkeep, probes).
   */
  midStep(): { sessionId: string; agentName: string }[] {
    const { journal } = this.deps;
    const out: { sessionId: string; agentName: string }[] = [];
    for (const [sessionId, live] of this.live) {
      if (!live.turnId || live.gone || journal.isInternal(sessionId) || journal.getTurn(live.turnId)?.state !== 'running') {
        continue;
      }
      const session = journal.getSession(sessionId);
      if (session) {
        out.push({ sessionId, agentName: session.agentName });
      }
    }
    return out;
  }

  /** Creates a session and starts its runner. The session is `idle` when this resolves, or `failed`. */
  async open(input: OpenInput): Promise<Outcome<Session>> {
    return this.start(this.create(input), undefined);
  }

  /**
   * Writes a chat's row with its agent not started: closed from the start, as one that sat idle is. The owner's first
   * message to it starts its agent (`sendWhenLive`). For the project's own chat, which is there before it is used.
   */
  openClosed(input: OpenInput): Session {
    const session = this.create(input);
    this.deps.journal.setSessionState(session.id, 'stopped');
    this.retired.add(session.id);
    return this.deps.journal.getSession(session.id) as Session;
  }

  /** Writes a chat's row, with where it runs and what it may do: `starting`, its runner not started yet. */
  private create(input: OpenInput): Session {
    // Decided once, when the chat is made: a chat that is continued later stays where it started
    // (a route given by whoever starts the chat, such as a knowledge check on a fast model, is used as it is)
    const asked = { differFromSession: input.differFromSession, secondOpinion: input.secondOpinion, tier: input.tier, round: input.round, ...(input.step ? { step: input.step } : {}) };
    const route = input.internal ? undefined : (input.route ?? this.deps.routeFor?.(input.agentName, asked));
    const { differFromSession: _unused, secondOpinion: _second, tier: _tier, round: _round, step: _step, route: _route, lookOnly, mayChange, folders, ...row } = input;
    const session = this.deps.journal.createSession({ ...row, runnerKind: route?.runnerKind ?? input.runnerKind });
    if (route) {
      // (a route Relay chose is chosen again at each fresh start, for the same need: `reroute`)
      // (a route given for a builder's step, such as the small fixes on the Fast tier, keeps that step as its need)
      const need = input.route ? (input.route.step ? { step: input.route.step } : undefined) : asked;
      this.deps.journal.setRunnerInfo(session.id, { runner: { route, ...(need ? { routeNeed: need } : {}) } });
      this.deps.journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'route', text: route.why } });
      this.deps.log.info('session.routed', { sessionId: session.id, agent: input.agentName, runner: route.runnerKind });
    }
    if (lookOnly) {
      // Asked only to look and answer: held to read only for as long as this chat lives
      this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), lookOnly: true } });
    } else if (mayChange) {
      // Given work that changes files, such as knowledge upkeep by an agent that otherwise only looks: not read only in this chat
      this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), mayChange: true } });
    }
    if (folders?.length) {
      this.deps.journal.setRunnerInfo(session.id, { runner: { ...(this.deps.journal.getSession(session.id)?.runner ?? {}), folders } });
    }
    return this.deps.journal.getSession(session.id) as Session;
  }

  /**
   * Starts a chat with the owner's first message already in it: the chat's row, the turn and the message are written
   * and this returns; the agent is started behind it, and the message is sent the moment it is live (a new chat's
   * message shows at once, not after the seconds its AI tool takes to start). `ready` runs once, when the agent is
   * first live and before the message goes: what the owner picked for it (its model). A start that fails is said on
   * the waiting turn (see `startRunner`), and the message is kept for when the chat is started again.
   */
  openWith(input: OpenInput, first: SendInput, ready?: (sessionId: string) => Promise<void>): Outcome<Session> {
    if (this.frozen) {
      return refuse('conflict', 'Relay is closing');
    }
    const session = this.create(input);
    const recorded = this.record(session.id, first);
    if (!recorded.ok) {
      return recorded;
    }
    this.waiting.add(session.id);
    if (ready) {
      this.onceLive.set(session.id, () => ready(session.id));
    }
    this.track(session.id, this.start(session, undefined));
    return ok(this.deps.journal.getSession(session.id) as Session);
  }

  /** Chats with a message waiting for their agent to be started: it is sent the moment the agent is live. */
  readonly waiting = new Set<string>();
  /** What is done once, when a new chat's agent is first live, before its first message goes. */
  private readonly onceLive = new Map<string, () => Promise<void>>();
  /** Starts under way for a waiting message, by chat: `settled` waits for them. */
  private readonly wakes = new Map<string, Promise<unknown>>();

  track(sessionId: string, started: Promise<unknown>): void {
    const done = started.catch(() => undefined);
    this.wakes.set(sessionId, done);
    void done.finally(() => this.wakes.get(sessionId) === done && this.wakes.delete(sessionId));
  }

  /**
   * Starts a stopped, failed or interrupted session's runner again, continuing the runner's own
   * session when the runner can. Never called without the user (brief, section 8.3).
   */
  async resume(sessionId: string, options?: { preserveAutoContinues?: boolean }): Promise<Outcome<Session>> {
    // (asked again while it is still being started, as after a restart when it was both cut off mid-reply
    // and in charge of running work: the second asker waits for the same start instead of tripping over it)
    const opening = this.resuming.get(sessionId);
    if (opening) {
      return opening;
    }
    if (this.live.has(sessionId)) {
      return refuse('conflict', `session ${sessionId} is already running`);
    }
    const moved = this.deps.journal.setSessionState(sessionId, 'starting');
    if (!moved.ok) {
      return moved;
    }
    // Manual resume clears any previous restart crash-loop history cleanly; automatic restart recovery preserves it
    if (!options?.preserveAutoContinues && moved.value.runner && Array.isArray((moved.value.runner as Record<string, unknown>).autoContinues)) {
      const cleaned = { ...(moved.value.runner as Record<string, unknown>) };
      delete cleaned.autoContinues;
      this.deps.journal.setRunnerInfo(sessionId, { runner: cleaned });
    }
    const started = this.start(moved.value, moved.value.runnerSessionId ?? undefined);
    this.resuming.set(sessionId, started);
    void started.finally(() => this.resuming.get(sessionId) === started && this.resuming.delete(sessionId));
    return started;
  }

  /**
   * Whether a live chat's agent was started without its earlier conversation (its tool could not pick it up, or the
   * chat moved to another tool) and has not been sent anything since: it remembers nothing of this chat yet.
   */
  startedFresh(sessionId: string): boolean {
    return this.live.get(sessionId)?.preambleDue === true;
  }

  /** Chats being started again right now, by id. */
  readonly resuming = new Map<string, Promise<Outcome<Session>>>();

  /** Signs in to the session's runner with the method the user chose on the sign-in card, then starts the session. */
  async signIn(sessionId: string, methodId: string): Promise<Outcome<Session>> {
    if (this.live.has(sessionId)) {
      return refuse('conflict', `session ${sessionId} is already running`);
    }
    const moved = this.deps.journal.setSessionState(sessionId, 'starting');
    if (!moved.ok) {
      return moved;
    }
    return this.start(moved.value, moved.value.runnerSessionId ?? undefined, methodId);
  }

  /** Runners being started right now: closing waits for them, so none is left running with nobody to end it. */
  private readonly startings = new Set<Promise<unknown>>();

  start(session: Session, earlierRunnerSessionId: string | undefined, authenticate?: string): Promise<Outcome<Session>> {
    if (this.frozen) {
      return Promise.resolve(refuse('conflict', 'Relay is closing'));
    }
    const started = this.startRunner(session, earlierRunnerSessionId, authenticate);
    this.startings.add(started);
    void started.finally(() => this.startings.delete(started));
    return started;
  }

  private async startRunner(given: Session, earlier: string | undefined, authenticate?: string, attempt = 1): Promise<Outcome<Session>> {
    const { journal, log } = this.deps;
    const internal = journal.isInternal(given.id);
    if (!internal && !earlier) {
      given = reroute(this, given);
    }
    // (its agent was moved to another AI tool since this chat was made: the chat moves with it, before anything reads its tool)
    const followed = internal ? undefined : followAgent(this, given);
    given = followed ?? given;
    // (a chat that may only read is never started on an AI tool that cannot be held to it: it moves to one that can)
    const held = internal ? { session: given, moved: false } : holdToReadOnly(this, given);
    if ('problem' in held) {
      journal.upsertItem({ sessionId: given.id, turnId: this.waiting.has(given.id) ? (journal.queuedTurns(given.id)[0]?.id ?? null) : null, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: held.problem } });
      log.warn('session.read_only_not_held', { sessionId: given.id, agent: given.agentName, runner: given.runnerKind });
      const failed = journal.setSessionState(given.id, 'failed');
      return failed.ok ? refuse('conflict', held.problem) : failed;
    }
    const session = held.session;
    // (another Relay home's chat, in a store copied from it: its conversation is that Relay's, and is never continued here;
    // and one that works in a copy that Relay made is not started at all: the copy is that Relay's)
    if (session.cwd && this.deps.home?.othersCopy?.(session.cwd)) {
      const problem = `This chat works in a copy of the project that another Relay made (${session.cwd}): it is not started here.`;
      journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: problem } });
      log.warn('session.other_home_copy', { sessionId: session.id });
      const failed = journal.setSessionState(session.id, 'failed');
      return failed.ok ? refuse('conflict', problem) : failed;
    }
    // (a chat of Relay's own too: never that Relay's conversation, though nothing is said in it)
    const foreign = !!earlier && this.deps.home?.owns(session) === false;
    if (foreign && !internal) {
      notOwnConversation(this, session);
    }
    // (moved to another AI tool: the earlier conversation was the other tool's, and is not continued)
    const earlierRunnerSessionId = held.moved || followed || foreign ? undefined : earlier;
    const facts = { sessionId: session.id, agent: session.agentName, runner: session.runnerKind };
    let starting: RunnerAdapter | undefined;
    try {
      const adapter = this.deps.adapterFor(session, this.sinkFor(session.id, () => starting));
      starting = adapter;
      const sessionCwd = session.cwd ?? process.cwd();
      const baseFolders = Array.isArray(session.runner?.folders) ? (session.runner.folders as string[]) : [];
      const uploadsOutsideCwd =
        !internal &&
        Boolean(this.deps.uploadsDir) &&
        (() => {
          const rel = path.relative(sessionCwd, this.deps.uploadsDir!);
          return rel.startsWith('..') || path.isAbsolute(rel);
        })();
      const uploadsDir = uploadsOutsideCwd ? this.deps.uploadsDir : undefined;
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
        mcpServers: internal ? [] : this.deps.mcpServersFor?.(session),
        authenticate,
        folders: folders.length ? folders : undefined,
      });
      if (this.frozen) {
        // The host began to go away while this runner was starting: it is ended at once, and nothing
        // is written, so the chat is found "starting" at the next start and picked up like any other
        await adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      // (what the session already holds, such as where it was routed, is kept)
      // (and the Relay home that started it, so a copy of this store elsewhere never continues its conversation)
      journal.setRunnerInfo(session.id, { runnerSessionId: opened.runnerSessionId, runner: { ...(journal.getSession(session.id)?.runner ?? {}), capabilities: opened.capabilities, options: opened.options, ...(this.deps.home ? { home: this.deps.home.home } : {}) } });
      if (earlierRunnerSessionId && !opened.resumed) {
        // Said in the transcript: the agent no longer remembers what came before
        journal.upsertItem({ sessionId: session.id, kind: 'notice', payload: { noticeKind: 'context_not_restored' } });
      }
      if (!internal && !session.baseTree && session.cwd && this.deps.changes) {
        const base = await this.deps.changes.snapshot(session.cwd, facts);
        if (base) {
          journal.setBaseTree(session.id, base);
          await this.deps.changes.pin(session.cwd, `sessions/${session.id}`, base);
        }
      }
      if (this.frozen) {
        await adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      const live: Live = {
        adapter,
        turnId: undefined,
        stopRequested: false,
        // (turns left queued by a restart wait for the user, unless Relay is set to carry on by itself)
        held: !this.deps.continueAfterRestart && journal.queuedTurns(session.id).length > 0,
        preambleDue: !opened.resumed && !internal,
        pumping: undefined,
        closing: false,
        gone: false,
        readOnly: false,
        access: this.deps.permissions?.() === 'ask' ? 'ask' : 'auto',
        lastActivity: this.deps.clock.now(),
      };
      this.live.set(session.id, live);
      if (!internal) {
        await applySettings(this, session, live, opened.options);
      }
      // (a new chat's own settings, once, before its first message goes)
      const once = this.onceLive.get(session.id);
      if (once) {
        this.onceLive.delete(session.id);
        await once().catch(() => undefined);
      }
      if (this.frozen) {
        if (this.live.get(session.id) === live) {
          this.live.delete(session.id);
        }
        live.closing = true;
        await adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      void adapter.exited.then(() => {
        live.gone = true;
        return this.runnerExited(session.id, live);
      });
      log.info('session.opened', { ...facts, resumed: opened.resumed });
      this.retired.delete(session.id);
      const idle = journal.setSessionState(session.id, 'idle');
      if (idle.ok) {
        for (const listener of [...this.openListeners]) {
          try {
            listener(idle.value);
          } catch {
            log.warn('session.listener_failed', facts);
          }
        }
      }
      // A message that was waiting for this chat to start is sent now
      sendWaiting(this, session.id, live);
      return idle;
    } catch (error) {
      if (starting && this.live.get(session.id)?.adapter === starting) {
        this.live.delete(session.id);
      }
      if (this.frozen) {
        // Relay is closing (the store may already be shut): the runner is ended, and nothing more is written
        await starting?.close().catch(() => undefined);
        await this.deps.registry.closeSession(session.id).catch(() => undefined);
        return refuse('conflict', 'Relay is closing');
      }
      await starting?.close().catch(() => undefined);
      log.warn('session.open_failed', facts);
      // A message waits for this start (the owner sent it to a closed or a new chat): what went wrong is said on
      // that turn, with what was tried, and the message is kept for when the chat is started again
      const unsent = this.waiting.has(session.id) ? journal.queuedTurns(session.id)[0] : undefined;
      const plain = !(error instanceof SignInNeededError) && !(error instanceof Error && error.name === 'SessionBusyError');
      if (unsent && plain && attempt === 1) {
        // (tried once more before anything is said: a start that fails for a passing reason is not the owner's to deal with)
        await this.deps.registry.closeSession(session.id);
        log.info('session.open_retried', facts);
        return this.startRunner(session, earlierRunnerSessionId, authenticate, 2);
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
      await this.deps.registry.closeSession(session.id);
      const failed = journal.setSessionState(session.id, 'failed');
      return failed.ok ? refuse('conflict', `the runner for session ${session.id} could not be started`) : failed;
    }
  }

  /** See `sessionSend.send`. */
  send(sessionId: string, input: SendInput): Outcome<Turn> {
    return send(this, sessionId, input);
  }

  /** See `sessionSend.sendWhenLive`. */
  sendWhenLive(sessionId: string, input: SendInput): Outcome<Turn> {
    return sendWhenLive(this, sessionId, input);
  }

  /** See `sessionSend.record`. */
  record(sessionId: string, input: SendInput): Outcome<Turn> {
    return record(this, sessionId, input);
  }

  /** See `sessionSend.continueQueue`. */
  continueQueue(sessionId: string): Outcome<number> {
    return continueQueue(this, sessionId);
  }

  /** See `sessionSend.interrupt`. */
  interrupt(sessionId: string, input: { text: string; images?: { mimeType: string; data: string }[]; files?: UploadedFileRef[]; /** It is on a task right now (not merely a chat that once was). */ onTask?: boolean }): Promise<Outcome<Turn>> {
    return interrupt(this, sessionId, input);
  }

  /** See `sessionSend.stop`. */
  stop(sessionId: string): Promise<Outcome<Turn | undefined>> {
    return stop(this, sessionId);
  }

  showQuestion(sessionId: string, of: { sessionId: string; itemId: string }, context: Record<string, unknown> = {}): Outcome<Item> {
    return showQuestion(this, sessionId, of, context);
  }

  withdraw(questions: { sessionId: string; item: Item }[], why: string): number {
    return withdraw(this, questions, why);
  }

  answer(sessionId: string, questionId: string, answer: QuestionAnswer, cascade = true): Outcome<Item> {
    return answerQuestion(this, sessionId, questionId, answer, cascade);
  }

  dismiss(sessionId: string, questionId: string): Outcome<Item> {
    return dismiss(this, sessionId, questionId);
  }

  answerAll(sessionId: string, answers: { questionId: string; answer: QuestionAnswer | { skip: true } }[]): Outcome<{ answered: number; skipped: number }> {
    return answerAll(this, sessionId, answers);
  }

  /** See `sessionOptions.setOption`. */
  setOption(sessionId: string, optionId: string, value: string): Promise<Outcome<RunnerOption[]>> {
    return setOption(this, sessionId, optionId, value);
  }

  /** See `sessionOptions.moveChat`. */
  moveChat(sessionId: string, runner: string, model?: string): Promise<Outcome<Session>> {
    return moveChat(this, sessionId, runner, model);
  }

  /**
   * Closes a session: its running turn is stopped, its runner is asked to close, and every process
   * recorded for it is closed. The journal stays; the session can be resumed.
   */
  /** Closes under way: asked twice, a close is done once; a message waits for it before starting the chat again. */
  readonly closings = new Map<string, Promise<Outcome<Session>>>();

  /** Resolves when a close under way (if any) is done. */
  async closed(sessionId: string): Promise<void> {
    await this.closings.get(sessionId);
  }

  close(sessionId: string): Promise<Outcome<Session>> {
    const under = this.closings.get(sessionId);
    if (under) {
      return under;
    }
    const closing = this.closeNow(sessionId).finally(() => this.closings.delete(sessionId));
    this.closings.set(sessionId, closing);
    return closing;
  }

  private async closeNow(sessionId: string): Promise<Outcome<Session>> {
    const { journal, registry } = this.deps;
    const live = this.live.get(sessionId);
    if (!live) {
      const session = journal.getSession(sessionId);
      return session ? ok(session) : refuse('not_found', `session ${sessionId} does not exist`);
    }
    live.closing = true;
    live.held = true;
    if (live.turnId) {
      live.stopRequested = true;
      await live.adapter.stopTurn();
    }
    await live.adapter.close();
    const closed = await registry.closeSession(sessionId);
    // The runner's exit ends the running turn; wait for that to be written
    await Promise.race([live.pumping ?? Promise.resolve(), delay(2000)]);
    this.live.delete(sessionId);
    cancelOpenQuestions(this, sessionId);
    const current = journal.getSession(sessionId) as Session;
    this.deps.log.info('session.closed', { sessionId, processesClosed: closed.closed, processesUnknown: closed.unknown });
    if (current.state === 'stopped' || current.state === 'failed') {
      return ok(current);
    }
    return journal.setSessionState(sessionId, 'stopped');
  }

  /**
   * Closes the idle chats `idleToClose` names (see idle.ts: the one rule for which stay warm), to free their runners'
   * memory. Never one with a reply running, a message waiting or a question open, nor one of Relay's own, nor one
   * `spare` says is in the middle of work. They are marked as closed for sitting idle, so mail starts them again.
   */
  async trimIdle(policy: { keep?: number; maxIdleMs?: number; spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): Promise<string[]> {
    const closing = idleToClose(this.idleChats(policy), this.deps.clock.now(), policy.keep, policy.maxIdleMs);
    await Promise.all(
      closing.map(async (sessionId) => {
        await this.close(sessionId);
        this.retired.add(sessionId);
      }),
    );
    if (closing.length) {
      this.deps.log.info('sessions.trimmed', { closed: closing.length, live: this.live.size });
    }
    return closing;
  }

  /** The open chats doing nothing (no reply, no message waiting), as the trim weighs them; `spare` ones left out. */
  idleChats(policy: { spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): IdleChat[] {
    const idle: IdleChat[] = [];
    for (const [sessionId, live] of this.live) {
      const session = this.deps.journal.getSession(sessionId);
      if (!session || session.state !== 'idle' || live.turnId || live.pumping || live.closing || this.deps.journal.queuedTurns(sessionId).length > 0 || this.deps.journal.isInternal(sessionId) || policy.spare?.(session)) {
        continue;
      }
      idle.push({ id: sessionId, lastActivity: live.lastActivity, finished: policy.finished?.(session) === true, kept: policy.kept?.(session) === true });
    }
    return idle;
  }

  /** Closes these chats, when each is still open and doing nothing (the app's one warm-chat limit asked). Their journals stay. */
  async closeIdle(ids: readonly string[]): Promise<string[]> {
    const idle = new Set(this.idleChats().map((chat) => chat.id));
    const closing = ids.filter((id) => idle.has(id));
    await Promise.all(
      closing.map(async (sessionId) => {
        await this.close(sessionId);
        this.retired.add(sessionId);
      }),
    );
    if (closing.length) {
      this.deps.log.info('sessions.trimmed', { closed: closing.length, live: this.live.size, app: true });
    }
    return closing;
  }

  /** Closes sessions that have been idle for longer than `maxIdleMs`. Their journals stay. */
  async retireIdle(maxIdleMs: number): Promise<string[]> {
    const now = this.deps.clock.now();
    const retired: string[] = [];
    for (const [sessionId, live] of [...this.live]) {
      const session = this.deps.journal.getSession(sessionId);
      if (session?.state === 'idle' && !live.turnId && this.deps.journal.queuedTurns(sessionId).length === 0 && now - live.lastActivity >= maxIdleMs) {
        await this.close(sessionId);
        this.retired.add(sessionId);
        retired.push(sessionId);
      }
    }
    return retired;
  }

  /** Closes every live session. Called when the host shuts down. */
  frozen = false;

  /** Relay is going away: nothing that fails from here on is a real failure, and none is written down. */
  get closing(): boolean {
    return this.frozen;
  }

  /**
   * The host is going away (the window closes or reloads). Every runner is ended, and nothing is
   * written about it: a reply under way stays "running", a chat at work stays "working". That is
   * what a host that simply died leaves behind, so the next start picks all of it up the one proven
   * way. Ending the replies as "stopped" here would read as the user stopping the work.
   */
  async freezeAll(): Promise<void> {
    this.frozen = true;
    const all = [...this.live];
    this.live.clear();
    await Promise.all(
      all.map(async ([sessionId, live]) => {
        live.closing = true;
        // (the runner is asked to end its reply so that it exits promptly; nothing it says from here on is written)
        if (live.turnId) {
          await Promise.race([live.adapter.stopTurn().catch(() => undefined), delay(2000)]);
        }
        await live.adapter.close().catch(() => undefined);
        await this.deps.registry.closeSession(sessionId).catch(() => undefined);
        await Promise.race([live.pumping ?? Promise.resolve(), delay(2000)]);
      }),
    );
    // A runner that was still starting ends itself when it sees Relay is closing: waited for, so the store is still there for it
    await Promise.race([Promise.allSettled([...this.startings]), delay(5000)]);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((sessionId) => this.close(sessionId)));
  }

  /** Resolves when the session has no turn running and nothing it will run next. */
  async settled(sessionId: string): Promise<void> {
    for (;;) {
      // (a message waiting for the chat's agent to start: the start first, then what it sends)
      const waking = this.wakes.get(sessionId);
      if (waking) {
        await waking;
        if (this.wakes.get(sessionId) === waking) {
          this.wakes.delete(sessionId);
        }
        continue;
      }
      const pumping = this.live.get(sessionId)?.pumping;
      if (!pumping) {
        return;
      }
      await pumping;
    }
  }

  // The queue

  /** See `sessionQueue.pump`. */
  pump(sessionId: string, live: Live): void {
    pump(this, sessionId, live);
  }

  // A fresh start

  /** See `sessionFresh.startFresh`. */
  startFresh(sessionId: string): Promise<Outcome<Session>> {
    return startFresh(this, sessionId);
  }

  /** Clears any persisted `runner.limited` marker on a session (e.g. when the pipeline switches off or settles it). */
  clearLimited(sessionId: string): void {
    clearLimited(this, sessionId);
  }

  /** See `sessionFresh.noteFromRecords`. */
  noteFromRecords(sessionId: string): string {
    return noteFromRecords(this, sessionId);
  }

  /**
   * A reply cut off by a usage limit carries on by itself on the next option of the agent's fallback list, in its
   * order, that has room (`nextRouteFor`; the rule table, docs/how-relay-works.md). On the same AI tool, the chat's
   * model is switched and it carries on in the same conversation, told where it stopped. On another AI tool, the same
   * chat carries on there: a new session of that tool, started from a note Relay writes from its records (the model
   * that ran out never writes it), and sent the message that was cut off. One line says what Relay did. It stays
   * there until the owner picks another. With nothing that has room, the line says so and what the owner can do, and
   * the chat is marked (`limited`, for `stoppedByLimit`). Returns true when the chat moved to a new session (the queue
   * of the old one ends).
   */
  async afterUsageLimit(sessionId: string, live: Live, turn: Turn, end: TurnEnd): Promise<boolean> {
    const { journal, log } = this.deps;
    const items = journal.listTurnItems(turn.id);
    const reply = items.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
    if (end.state === 'stopped' || live.stopRequested || !cutOffByUsage(end, reply)) {
      if (end.state === 'ended') {
        this.limitTried.delete(sessionId);
      }
      return false;
    }
    const session = journal.getSession(sessionId) as Session;
    this.deps.onUsageLimit?.(session);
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
      const resetsAt = this.deps.resetsAtFor?.(session.runnerKind) ?? null;
      journal.setRunnerInfo(sessionId, {
        runner: {
          ...(journal.getSession(sessionId)?.runner ?? {}),
          limited: { turnId: turn.id, at: this.deps.clock.now(), ...(resetsAt && resetsAt > 0 ? { resetsAt } : {}) },
        },
      });
    };
    const tried = [...(this.limitTried.get(sessionId) ?? [])];
    const asked = items.find((item) => item.kind === 'user_message');
    for (;;) {
      const next = this.deps.nextRouteFor?.(journal.getSession(sessionId) as Session, tried);
      const from = next?.from;
      if (from && !tried.some((route) => route.runner === from.runner && route.model === from.model)) {
        tried.push(from);
      }
      this.limitTried.set(sessionId, tried);
      if (!next || next.room === false || tried.some((route) => route.runner === next.runner && route.model === next.model)) {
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
          recordOptions(this, sessionId, await live.adapter.setOption(models.id, model.id));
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
      await restart(this, sessionId, live, {
        note: this.noteFromRecords(sessionId),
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
  carryOnAfter(sessionId: string, live: Live, turn: Turn, end: TurnEnd): void {
    const { journal, log } = this.deps;
    const session = journal.getSession(sessionId);
    if (!session || this.frozen || live.quiet || live.stopRequested || live.held || live.closing || live.gone || end.state !== 'ended' || journal.isInternal(sessionId) || this.live.get(sessionId) !== live) {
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
    const waits = !!session.dispatchId || journal.queuedTurns(sessionId).length > 0 || openQuestions(this, sessionId).some(ownQuestion);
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

  private get gitRunner(): GitRunner {
    return this.deps.git ?? defaultGit;
  }

  private async gitOutput(folder: string, args: string[]): Promise<string | undefined> {
    const res = await this.gitRunner.run(folder, args);
    return res.code === 0 ? res.stdout : undefined;
  }

  async gitHead(folder: string): Promise<string> {
    return (await this.gitOutput(folder, ['rev-parse', '-q', '--verify', 'HEAD']))?.trim() ?? '';
  }

  /**
   * Files currently dirty or untracked in `folder` relative to `HEAD`, as paths relative to `folder`.
   * Distinguishes a non-git folder (`not_git`) from a git failure (`failed`) so `keepToCopy` never
   * falls back to reverting `project` against a stale snapshot when git inspection errors or times out.
   */
  private async dirtyFilesIn(
    folder: string,
    headBefore: string,
  ): Promise<{ kind: 'ok'; files: Set<string> } | { kind: 'not_git' } | { kind: 'failed' }> {
    const inside = await this.gitRunner.run(folder, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0) {
      if (!headBefore && /not a git repository/i.test(inside.stderr)) {
        return { kind: 'not_git' };
      }
      return { kind: 'failed' };
    }
    if (inside.stdout.trim() !== 'true') {
      return headBefore ? { kind: 'failed' } : { kind: 'not_git' };
    }
    const [prefixRaw, status] = await Promise.all([
      this.gitOutput(folder, ['rev-parse', '--show-prefix']),
      this.gitOutput(folder, ['status', '--porcelain', '--untracked-files=all', '-z', '--', '.']),
    ]);
    if (prefixRaw === undefined || status === undefined) {
      return { kind: 'failed' };
    }
    const prefix = prefixRaw.trim();
    const dirty = new Set<string>();
    const entries = status.split('\0').filter(Boolean);
    for (let at = 0; at < entries.length; at++) {
      const raw = entries[at].slice(3);
      const rel = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
      dirty.add(rel);
      // A rename or copy entry is followed by its source path, which is also dirty relative to HEAD.
      if (/^[RC]|^.[RC]/.test(entries[at]) && at + 1 < entries.length) {
        const oldRaw = entries[++at];
        const oldRel = prefix && oldRaw.startsWith(prefix) ? oldRaw.slice(prefix.length) : oldRaw;
        dirty.add(oldRel);
      }
    }
    return { kind: 'ok', files: dirty };
  }

  private async restoreProjectFile(
    project: string,
    before: string,
    headBefore: string,
    headNow: string,
    filePath: string,
  ): Promise<boolean> {
    const inside = relativeInside(project, filePath);
    if (!inside) {
      return false;
    }
    const changes = this.deps.changes as NonNullable<typeof this.deps.changes>;
    // If HEAD did not advance during the turn, or this path did not change between headBefore and headNow,
    // restore from the pre-turn snapshot (preserving any pre-turn uncommitted user state in `before`).
    if (!headNow || headNow === headBefore) {
      return changes.restoreFile(project, before, inside);
    }
    if (headBefore) {
      const unchangedInCommits = await this.gitRunner.run(project, ['diff', '--quiet', headBefore, headNow, '--', inside]);
      if (unchangedInCommits.code === 0) {
        return changes.restoreFile(project, before, inside);
      }
    }
    // HEAD advanced and changed this path: restore to current HEAD so concurrent merges are never reverted.
    const inHead = await this.gitRunner.run(project, ['cat-file', '-e', `HEAD:./${inside}`]);
    if (inHead.code === 0) {
      const checkedOut = await this.gitRunner.run(project, [...NO_HOOKS, 'checkout', '-q', 'HEAD', '--', inside]);
      return checkedOut.code === 0;
    }
    await fs.promises.rm(path.join(project, inside), { force: true });
    return true;
  }

  /**
   * An agent working in a job's own copy that wrote in the project folder instead (a full path given to
   * a tool, say): what it wrote goes into its copy, where its work belongs, and the project is put back
   * as it was. Only files its own steps in that reply named, by their full path in the project, and that
   * are actually dirty in the project working tree relative to current `HEAD` are touched: committed
   * changes from concurrent merges into `main` or anything else changed there are left alone.
   */
  async keepToCopy(
    sessionId: string,
    turnId: string,
    live: Live,
    project: string,
    before: string,
    headBefore: string,
    copy: string,
  ): Promise<void> {
    const { journal, log } = this.deps;
    const changes = this.deps.changes as NonNullable<typeof this.deps.changes>;
    const after = await changes.snapshot(project, { sessionId, turnId });
    if (!after || after === before) {
      return;
    }
    const steps = journal
      .listTurnItems(turnId)
      .filter((item) => item.kind === 'tool_call')
      .map((item) => JSON.stringify(item.payload).replace(/\\\\/g, '/'));
    const root = project.replace(/\\/g, '/').replace(/\/+$/, '');
    const named = (file: string) => steps.some((step) => step.includes(`${root}/${file}`));
    const candidates = (await changes.diff(project, before, after)).filter((candidate) => named(candidate.path));
    if (!candidates.length) {
      return;
    }
    const scan = await this.dirtyFilesIn(project, headBefore);
    if (scan.kind === 'failed') {
      log.warn('session.outside_copy_check_failed', { sessionId, turnId });
      return;
    }
    const dirty = scan.kind === 'ok' ? scan.files : undefined;
    const headNow = dirty ? await this.gitHead(project) : '';
    if (dirty && headBefore && !headNow) {
      log.warn('session.outside_copy_check_failed', { sessionId, turnId });
      return;
    }
    const moved: string[] = [];
    for (const file of candidates) {
      // Ignore files that match current HEAD (e.g. introduced or updated by a concurrent merge onto main).
      if (dirty && !dirty.has(file.path)) {
        continue;
      }
      const there = path.join(project, file.path);
      const mine = path.join(copy, file.path);
      if (file.status !== 'deleted' && fs.existsSync(there)) {
        fs.mkdirSync(path.dirname(mine), { recursive: true });
        fs.copyFileSync(there, mine);
      }
      if (await this.restoreProjectFile(project, before, headBefore, headNow, file.path)) {
        moved.push(file.path);
      }
    }
    if (!moved.length) {
      return;
    }
    live.wroteOutside = { project, files: moved };
    journal.upsertItem({ sessionId, itemId: `${turnId}:outside-copy`, turnId, kind: 'notice', payload: { noticeKind: 'outside_copy', files: moved } });
    this.deps.guarded?.(sessionId);
    log.warn('session.wrote_outside_copy', { sessionId, turnId, files: moved.length });
  }

  promptFor(sessionId: string, turn: Turn, live: Live): ReturnType<typeof promptFor> {
    return promptFor(this, sessionId, turn, live);
  }

  finishTurn(sessionId: string, live: Live, turn: Turn, end: TurnEnd): TurnEnd {
    const { journal, log } = this.deps;
    if (this.frozen) {
      return end;
    }
    // A stop the user asked for is a stop, whatever the runner did on its way out
    const final: TurnEnd = live.stopRequested ? { state: 'stopped', stopReason: live.steering ? 'steered' : 'user' } : end;
    if (final.state !== 'failed') {
      live.preambleDue = false; // a prompt that carried it got through
    }
    cancelOpenQuestions(this, sessionId, turn.id);
    this.liftSummary(sessionId, turn.id);
    if (final.state === 'failed') {
      journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'turn_failed', reason: final.stopReason, text: final.error ?? '' } });
    } else if (final.state === 'ended' && final.stopReason !== 'end_turn') {
      journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'turn_limited', reason: final.stopReason } });
    }
    journal.setTurnState(turn.id, final.state, { stopReason: final.stopReason });
    live.turnId = undefined;
    live.stopRequested = false;
    live.steering = false;
    live.lastActivity = this.deps.clock.now();
    if (final.state === 'stopped') {
      live.held = true;
    }
    log.info('turn.ended', { sessionId, turnId: turn.id, state: final.state, stopReason: final.stopReason });

    const session = journal.getSession(sessionId) as Session;
    if (final.stopReason === 'runner_exited') {
      if (session.state === 'working' || session.state === 'needs_user') {
        journal.setSessionState(sessionId, live.closing ? 'stopped' : 'failed');
      }
    } else {
      // A card that outlives the turn (asked through a tool) keeps the session showing as needing the user
      const waiting = openQuestions(this, sessionId).length > 0;
      if (session.state === 'working') {
        journal.setSessionState(sessionId, waiting ? 'needs_user' : 'idle');
      } else if (session.state === 'needs_user' && !waiting) {
        journal.setSessionState(sessionId, 'idle');
      }
    }
    const ended = { session: journal.getSession(sessionId) as Session, turn: journal.getTurn(turn.id) as Turn };
    for (const listener of [...this.turnListeners]) {
      try {
        listener(ended);
      } catch {
        log.warn('turn.listener_failed', { sessionId, turnId: turn.id });
      }
    }
    return final;
  }

  /** Lifts the answer's closing Requested → Done block into a summary item of its own (brief, section 11.3). */
  private liftSummary(sessionId: string, turnId: string): void {
    const { journal } = this.deps;
    const last = journal.listTurnItems(turnId).filter((item) => item.kind === 'assistant_message').at(-1);
    const split = last && typeof last.payload.text === 'string' ? splitSummary(last.payload.text) : undefined;
    if (!last || !split) {
      return;
    }
    journal.upsertItem({ sessionId, itemId: last.itemId, kind: 'assistant_message', mode: 'merge', payload: { text: split.before }, hidden: split.before === '' });
    journal.upsertItem({ sessionId, itemId: `${turnId}:summary`, turnId, kind: 'summary', payload: { text: split.summary } });
    // The chat is named by its first summary: the agent's own line for what was asked (once; a name the owner gave wins)
    const session = journal.getSession(sessionId);
    const named = titleFromSummary(split.summary);
    if (session && !session.parentSessionId && session.runner?.namedBySummary !== true && named) {
      journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoTitle: named, namedBySummary: true } }, true);
    }
  }

  /** The runner's process ended. Unless the session was being closed, that is a failure. */
  private async runnerExited(sessionId: string, live: Live): Promise<void> {
    if (this.live.get(sessionId) !== live) {
      return;
    }
    // A running turn is ended by its own prompt returning; let that be written first
    await live.pumping;
    if (this.live.get(sessionId) !== live || live.closing) {
      return;
    }
    this.live.delete(sessionId);
    cancelOpenQuestions(this, sessionId);
    const session = this.deps.journal.getSession(sessionId);
    this.deps.log.warn('session.runner_exited', { sessionId });
    if (session && session.state !== 'failed' && session.state !== 'stopped') {
      this.deps.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'runner_exited' } });
      this.deps.journal.setSessionState(sessionId, 'failed');
    }
    // Helpers the runner started may have outlived it
    await this.deps.registry.closeSession(sessionId);
  }

  // Questions

  /**
   * A heads-up before an agent starts an installed app (`installedAppOf`, worded by `headsUpSaid`): a card in its chat,
   * put before the step, and the window's toast (`onHeadsUp`). Once per app per chat (the card's id is the app's);
   * nothing waits for it and nothing is held back.
   */
  private headsUp(sessionId: string, turnId: string | null, step: Step): void {
    const use = installedAppOf(step);
    const itemId = use ? headsUpItemId(use.app) : undefined;
    const { journal } = this.deps;
    if (!use || !itemId || journal.getItem(sessionId, itemId)) {
      return;
    }
    const text = headsUpSaid(journal.getSession(sessionId)?.agentName ?? 'An agent', use);
    journal.upsertItem({ sessionId, turnId, itemId, kind: 'notice', payload: { noticeKind: HEADS_UP_NOTICE, app: use.app, text } });
    this.deps.log.info('app.heads_up', { sessionId, app: use.app });
    try {
      this.deps.onHeadsUp?.({ sessionId, app: use.app, text });
    } catch {
      // (the window's line closed as it was told)
    }
  }

  private sinkFor(sessionId: string, starting?: () => RunnerAdapter | undefined): SessionSink {
    const { journal } = this.deps;
    return {
      item: ({ streamed, ...input }) => {
        const live = this.live.get(sessionId);
        const turnId = live?.turnId ?? null;
        // (what an agent writes in a reply the owner is not shown, its hand-over note, is kept unseen)
        const hidden = live?.quiet ? { hidden: true } : {};
        // (a step about to start an installed app: the owner is told first, `headsUp`)
        if (input.kind === 'tool_call') {
          const step = input.payload as { title?: unknown; toolKind?: unknown; rawInput?: unknown };
          this.headsUp(sessionId, turnId, { title: typeof step.title === 'string' ? step.title : undefined, toolKind: typeof step.toolKind === 'string' ? step.toolKind : undefined, command: commandOf(step.rawInput), input: step.rawInput });
        }
        if (streamed && input.itemId) {
          journal.streamItem({ sessionId, turnId, itemId: input.itemId, kind: input.kind, payload: input.payload, ...hidden });
        } else {
          journal.upsertItem({ sessionId, turnId, ...input, ...hidden });
        }
      },
      // (a reply the owner is not shown is not streamed to them either)
      delta: (input) => (this.live.get(sessionId)?.quiet ? undefined : this.deps.onDelta?.({ sessionId, ...input })),
      question: (payload: QuestionPayload) => {
        const asking = this.live.get(sessionId);
        if (payload.questionKind === 'permission') {
          const said = payload as { toolKind?: string; command?: string };
          this.headsUp(sessionId, asking?.turnId ?? null, { title: payload.title, toolKind: said.toolKind, command: said.command });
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
            asking.access = accessOf(this, now);
            asking.readOnly = asking.access === 'read';
          }
          const access: Access = asking?.access ?? (now && !internal ? accessOf(this, now) : this.deps.permissions?.() === 'ask' ? 'ask' : 'auto');
          const verdict = decide(access, asked);
          // (settled by Relay, whichever way: never the owner's answer, so the owner's next message is never taken for one)
          const settle = (option: { id: string } | undefined, more: Record<string, unknown>, reason: string) => {
            journal.upsertItem({ sessionId, itemId: payload.questionId, turnId: asking?.turnId ?? null, kind: 'question', payload: { ...payload, state: 'answered', answer: option?.id ?? 'refused', automatic: true, ...more } });
            adapter.answerQuestion(payload.questionId, option ? { optionId: option.id } : { cancel: true });
            this.deps.log.info(more.refused ? 'question.refused' : 'question.allowed', { sessionId, questionId: payload.questionId, reason });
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
        journal.upsertItem({ sessionId, itemId: payload.questionId, turnId: this.live.get(sessionId)?.turnId ?? null, kind: 'question', payload });
        if (journal.getSession(sessionId)?.state === 'working') {
          journal.setSessionState(sessionId, 'needs_user');
        }
        this.deps.log.info('question.asked', { sessionId, turnId: this.live.get(sessionId)?.turnId ?? null, questionId: payload.questionId, kind: payload.questionKind });
      },
      questionCancelled: (questionId) => {
        const item = journal.getItem(sessionId, questionId);
        if (item?.kind === 'question' && item.payload.state === 'open') {
          journal.upsertItem({ sessionId, itemId: questionId, kind: 'question', mode: 'merge', payload: { state: 'cancelled' } });
          settleNeedsUser(this, sessionId);
        }
      },
      options: (options) => recordOptions(this, sessionId, options),
      context: (used, size) => {
        const session = journal.getSession(sessionId);
        if (session) {
          journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), context: { used, size } } }, false, 'context');
        }
      },
      tokens: (usage) => {
        const live = this.live.get(sessionId);
        const tokens = tokensFromUsage(usage);
        if (live?.turnId && tokens) {
          live.tokens = tokens;
        }
      },
    };
  }
}
