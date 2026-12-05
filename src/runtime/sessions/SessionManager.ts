import * as path from 'node:path';
import * as fs from 'node:fs';
import { cutOffByUsage } from './limits';
import { carryOnAsk, carryOnSaid, toolErrorIn, toolNameOf, type CarryOn, type CarryOnOutcome } from './toolError';
import type { IdleChat } from './idle';
import type { QuestionAnswer, QuestionUpload, UploadedFileRef } from '../../shared/contracts/items';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { ownQuestion } from '../../shared/questions';
import { relativeInside } from '../../shared/contracts/changes';
import { NO_HOOKS } from '../core/folder';
import { git as defaultGit, type GitRunner } from '../git/Git';
import { type RunnerOption, type TurnEnd } from '../runners/RunnerAdapter';
import { type Outcome } from '../store/StoreCore';
import type { Live, OpenInput, OwnAnswer, SendInput, SessionHost, SessionManagerDeps, TurnEnded } from './sessionTypes';
import { promptFor } from './promptParts';
import { answerAll, answerQuestion, askUser, dismiss, openQuestions, showQuestion, withdraw } from './sessionQuestions';
import { clearLimited, noteFromRecords, restart, startFresh } from './sessionFresh';
import { moveChat, recordOptions, setOption } from './sessionOptions';
import { continueQueue, interrupt, record, send, sendWhenLive, stop } from './sessionSend';
import { pump } from './sessionQueue';
import { open, openClosed, openWith, resume, signIn, start } from './sessionStart';
import { close, closeAll, closeIdle, freezeAll, idleChats, retireIdle, trimIdle } from './sessionClose';
import { finishTurn } from './turnFinish';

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

  /** See `turnFinish.finishTurn`. */
  finishTurn(sessionId: string, live: Live, turn: Turn, end: TurnEnd): TurnEnd {
    return finishTurn(this, sessionId, live, turn, end);
  }
}
