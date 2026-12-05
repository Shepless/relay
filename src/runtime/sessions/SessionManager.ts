import type { IdleChat } from './idle';
import type { QuestionAnswer, QuestionUpload, UploadedFileRef } from '../../shared/contracts/items';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { type RunnerOption, type TurnEnd } from '../runners/RunnerAdapter';
import { type Outcome } from '../store/StoreCore';
import type { Live, OpenInput, OwnAnswer, SendInput, SessionHost, SessionManagerDeps, TurnEnded } from './sessionTypes';
import { promptFor } from './promptParts';
import { answerAll, answerQuestion, askUser, dismiss, showQuestion, withdraw } from './sessionQuestions';
import { clearLimited, noteFromRecords, startFresh } from './sessionFresh';
import { moveChat, setOption } from './sessionOptions';
import { continueQueue, interrupt, record, send, sendWhenLive, stop } from './sessionSend';
import { pump } from './sessionQueue';
import { open, openClosed, openWith, resume, signIn, start } from './sessionStart';
import { close, closeAll, closeIdle, freezeAll, idleChats, retireIdle, trimIdle } from './sessionClose';
import { finishTurn } from './turnFinish';
import { afterUsageLimit, carryOnAfter } from './afterLimit';
import { gitHead, keepToCopy } from './copyGuard';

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
  readonly turnListeners = new Set<(ended: TurnEnded) => void>();
  readonly openListeners = new Set<(session: Session) => void>();
  readonly answerListeners = new Set<(sessionId: string, question: Item, answer: QuestionAnswer) => void>();
  readonly ownListeners = new Set<(sessionId: string, answers: OwnAnswer[]) => void>();
  /** Options a usage limit cut off for the message each chat is on: passed over when it moves on, forgotten after a reply that ends. */
  readonly limitTried = new Map<string, { runner: string; model?: string }[]>();
  /** Sessions closed only to free memory: mail may start them again without the user. */
  readonly retired = new Set<string>();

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

  /** See `sessionStart.open`. */
  async open(input: OpenInput): Promise<Outcome<Session>> {
    return open(this, input);
  }

  /** See `sessionStart.openClosed`. */
  openClosed(input: OpenInput): Session {
    return openClosed(this, input);
  }

  /** See `sessionStart.openWith`. */
  openWith(input: OpenInput, first: SendInput, ready?: (sessionId: string) => Promise<void>): Outcome<Session> {
    return openWith(this, input, first, ready);
  }

  /** Chats with a message waiting for their agent to be started: it is sent the moment the agent is live. */
  readonly waiting = new Set<string>();
  /** What is done once, when a new chat's agent is first live, before its first message goes. */
  readonly onceLive = new Map<string, () => Promise<void>>();
  /** Starts under way for a waiting message, by chat: `settled` waits for them. */
  private readonly wakes = new Map<string, Promise<unknown>>();

  track(sessionId: string, started: Promise<unknown>): void {
    const done = started.catch(() => undefined);
    this.wakes.set(sessionId, done);
    void done.finally(() => this.wakes.get(sessionId) === done && this.wakes.delete(sessionId));
  }

  /** See `sessionStart.resume`. */
  async resume(sessionId: string, options?: { preserveAutoContinues?: boolean }): Promise<Outcome<Session>> {
    return resume(this, sessionId, options);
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

  /** See `sessionStart.signIn`. */
  async signIn(sessionId: string, methodId: string): Promise<Outcome<Session>> {
    return signIn(this, sessionId, methodId);
  }

  /** Runners being started right now: closing waits for them, so none is left running with nobody to end it. */
  readonly startings = new Set<Promise<unknown>>();

  /** See `sessionStart.start`. */
  start(session: Session, earlierRunnerSessionId: string | undefined, authenticate?: string): Promise<Outcome<Session>> {
    return start(this, session, earlierRunnerSessionId, authenticate);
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

  /** Closes under way: asked twice, a close is done once; a message waits for it before starting the chat again. */
  readonly closings = new Map<string, Promise<Outcome<Session>>>();

  /** Resolves when a close under way (if any) is done. */
  async closed(sessionId: string): Promise<void> {
    await this.closings.get(sessionId);
  }

  /** See `sessionClose.close`. */
  close(sessionId: string): Promise<Outcome<Session>> {
    return close(this, sessionId);
  }

  /** See `sessionClose.trimIdle`. */
  trimIdle(policy: { keep?: number; maxIdleMs?: number; spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): Promise<string[]> {
    return trimIdle(this, policy);
  }

  /** See `sessionClose.idleChats`. */
  idleChats(policy: { spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): IdleChat[] {
    return idleChats(this, policy);
  }

  /** See `sessionClose.closeIdle`. */
  closeIdle(ids: readonly string[]): Promise<string[]> {
    return closeIdle(this, ids);
  }

  /** See `sessionClose.retireIdle`. */
  retireIdle(maxIdleMs: number): Promise<string[]> {
    return retireIdle(this, maxIdleMs);
  }

  /** Closes every live session. Called when the host shuts down. */
  frozen = false;

  /** Relay is going away: nothing that fails from here on is a real failure, and none is written down. */
  get closing(): boolean {
    return this.frozen;
  }

  /** See `sessionClose.freezeAll`. */
  freezeAll(): Promise<void> {
    return freezeAll(this);
  }

  /** See `sessionClose.closeAll`. */
  closeAll(): Promise<void> {
    return closeAll(this);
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

  /** See `afterLimit.afterUsageLimit`. */
  afterUsageLimit(sessionId: string, live: Live, turn: Turn, end: TurnEnd): Promise<boolean> {
    return afterUsageLimit(this, sessionId, live, turn, end);
  }

  /** See `afterLimit.carryOnAfter`. */
  carryOnAfter(sessionId: string, live: Live, turn: Turn, end: TurnEnd): void {
    carryOnAfter(this, sessionId, live, turn, end);
  }

  gitHead(folder: string): Promise<string> {
    return gitHead(this, folder);
  }

  /** See `copyGuard.keepToCopy`. */
  keepToCopy(sessionId: string, turnId: string, live: Live, project: string, before: string, headBefore: string, copy: string): Promise<void> {
    return keepToCopy(this, sessionId, turnId, live, project, before, headBefore, copy);
  }

  promptFor(sessionId: string, turn: Turn, live: Live): ReturnType<typeof promptFor> {
    return promptFor(this, sessionId, turn, live);
  }

  /** See `turnFinish.finishTurn`. */
  finishTurn(sessionId: string, live: Live, turn: Turn, end: TurnEnd): TurnEnd {
    return finishTurn(this, sessionId, live, turn, end);
  }
}
