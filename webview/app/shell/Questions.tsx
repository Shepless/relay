import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, SlideOver } from '../kit';
import { DISMISS } from '../../../src/shared/needs';
import { DECK_START, KEPT, deckBack, deckGo, deckKeptKey, deckNext, deckPick, deckSent, formatDeckAnswer, hasBlockingOverlay, wholeQuestion, type DeckState } from '../chat/Deck';
import { UploadTray } from '../chat/UploadTray';
import { hostCapabilities } from '../hostCapabilities';
import type { DeckAsk } from '../next/Needs';
import { useClock } from '../ui';
import { useFileUploads } from '../uploads';
import { ProjectMark, type ProjectTag } from './Home';
import { agoOf, type QuestionAsk } from './model';

export { wholeQuestion };

/**
 * A question as Needs you shows it (the owner, 2026-11-30, docs/design/mockups/question-cards.html, A): a small card
 * of one height, and the whole question in the side drawer. One question is answered by picking an answer, which
 * sends it at once, or in the owner's own words with their own Send; several asked together are a deck, each answer
 * kept, sent together with Send at the end (`session.answers`, as the chat's own deck sends them).
 */
export interface QuestionOf {
  key: string;
  /** "M1 · 02", or "Chat". */
  where: string;
  /** The slice's title, or the chat's. */
  title: string;
  /** Whose slice or chat: "slice" opens the slice, "chat" the chat. */
  from: 'slice' | 'chat';
  ask?: QuestionAsk;
  deck?: DeckAsk;
  project?: ProjectTag;
  open?(): void;
}

const whoOf = (question: QuestionOf) => question.ask?.who ?? question.deck?.who ?? 'An agent';
const atOf = (question: QuestionOf) => question.ask?.at ?? question.deck?.at;
const firstText = (question: QuestionOf) => question.ask?.text ?? question.deck?.questions[0]?.text ?? '';

/** The card: who asks, where, how long ago, its title, and the first two lines of the question. A click opens the whole of it. */
export function QuestionCard({ question, open, projects, now: given, onOpen }: { question: QuestionOf; open: boolean; projects?: boolean; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; onOpen(): void }) {
  const now = useClock(given);
  const at = atOf(question);
  const n = question.deck?.questions.length ?? 1;
  // (Dismiss sits beside the card, the kit's small quiet button: never its main action, which is opening it)
  const dismiss = question.ask?.dismiss ?? question.deck?.dismiss;
  const card = (
    <button type="button" className="k-acard k-act k-act-question q-card" aria-expanded={open} aria-label={`Question from ${whoOf(question)}: ${question.title}. Open the whole question.`} onClick={onOpen}>
      <span className="k-acard-head">
        <span className="k-actpill k-act-question">Question</span>
        {n > 1 ? <span className="q-n">{n} questions</span> : null}
        {projects && question.project ? (
          <span className="k-acard-proj">
            <ProjectMark project={question.project} size="sm" />
            {question.project.name}
          </span>
        ) : null}
        <span className="k-acard-where">
          {question.where}
          {at ? ` · ${agoOf(at, now)}` : ''}
        </span>
      </span>
      <b className="k-acard-title q-title">{question.title}</b>
      <span className="k-acard-q">
        <span className="k-acard-who">{whoOf(question)} asks</span> {firstText(question)}
      </span>
    </button>
  );
  return dismiss ? (
    <div className="q-wrap">
      {card}
      <Button variant="quiet" size="sm" className="q-dismiss" title={DISMISS.question} aria-label={DISMISS.question} onClick={dismiss}>
        {DISMISS.label}
      </Button>
    </div>
  ) : (
    card
  );
}

/** The drawer: where it was asked, the whole question, its answers full width, and the owner's own words with their own Send. */
export function QuestionDrawer({ question, projectId, now: given, onClose, onSent }: { question: QuestionOf; projectId?: string; /** The time now; left out, the shared clock's. */ now?: number; onClose(): void; onSent(): void }) {
  const now = useClock(given);
  const who = whoOf(question);
  const many = (question.deck?.questions.length ?? 0) > 1;
  const at = atOf(question);
  const targetProjectId = question.project?.id ?? projectId;
  return (
    <SlideOver label="Question" footActions onClose={onClose}>
      {(slots) => (
        <>
          {slots.title ? createPortal(<h2>{many ? `${question.deck?.questions.length} questions from ${who}` : `Question from ${who}`}</h2>, slots.title) : null}
          {slots.actions && question.open
            ? createPortal(
                <Button variant="quiet" size="sm" onClick={() => (onClose(), question.open?.())}>
                  {question.from === 'slice' ? 'Open the slice' : 'Open the chat'}
                </Button>,
                slots.actions,
              )
            : null}
          <div className="q-from">
            <span className="k-actpill k-act-question">Question</span>
            <span className="q-where">{question.where}</span>
            <b>{question.title}</b>
            {at ? <span>asked {agoOf(at, now)}</span> : null}
          </div>
          {many && question.deck ? (
            <DeckAsked deck={question.deck} projectId={targetProjectId} footSlot={slots.foot} onClose={onClose} onSent={onSent} />
          ) : question.ask ? (
            <OneAsked ask={question.ask} projectId={targetProjectId} footSlot={slots.foot} onClose={onClose} onSent={onSent} />
          ) : question.deck ? (
            <DeckAsked deck={question.deck} projectId={targetProjectId} footSlot={slots.foot} onClose={onClose} onSent={onSent} />
          ) : null}
        </>
      )}
    </SlideOver>
  );
}

/** One question: picking an answer sends it at once; the owner's own words (and/or uploaded files) go with Send in the drawer footer. */
function OneAsked({ ask, projectId, footSlot, onClose, onSent }: { ask: QuestionAsk; projectId?: string; footSlot: HTMLElement | null; onClose(): void; onSent(): void }) {
  const [own, setOwn] = useState('');
  const [sending, setSending] = useState(false);
  const canUpload = Boolean(ask.say) && Boolean(projectId) && hostCapabilities().usesBrowserFileUpload;
  const uploads = useFileUploads(canUpload ? projectId : undefined);
  const busy = sending || uploads.uploading;
  const submit = (run: () => void | Promise<boolean | void>) => {
    if (busy) {
      return;
    }
    setSending(true);
    void Promise.resolve(run()).then(
      (ok) => {
        setSending(false);
        if (ok !== false) {
          uploads.clearAfterSend();
          onSent();
        }
      },
      () => setSending(false),
    );
  };
  const pick = (optionId: string) => submit(() => ask.pick(optionId, uploads.readyFiles.length ? uploads.readyFiles : undefined));
  const canSendOwn = Boolean(ask.say) && (Boolean(own.trim()) || uploads.readyFiles.length > 0);
  const send = () => (canSendOwn && ask.say ? submit(() => ask.say?.(own.trim(), uploads.readyFiles.length ? uploads.readyFiles : undefined)) : undefined);
  useEffect(() => {
    if (!ask.options.length || busy) {
      return;
    }
    const press = (event: KeyboardEvent) => {
      if (hasBlockingOverlay()) {
        return;
      }
      const typing = event.target instanceof HTMLElement && event.target.closest('textarea, input, select, [contenteditable="true"]') !== null;
      const index = Number(event.key) - 1;
      if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && index >= 0 && index < Math.min(9, ask.options.length)) {
        event.preventDefault();
        pick(ask.options[index].id);
      }
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [ask, busy, uploads.readyFiles]);
  const footContent = (
    <>
      <Button variant="quiet" disabled={sending} onClick={onClose}>
        Not now
      </Button>
      {ask.say ? (
        <Button variant="primary" disabled={busy || !canSendOwn} onClick={send}>
          {uploads.uploading ? `Uploading… ${uploads.percent}%` : sending ? 'Sending…' : 'Send'}
        </Button>
      ) : null}
    </>
  );
  return (
    <>
      {footSlot ? createPortal(footContent, footSlot) : null}
      <div className="k-ask k-deck q-ask" role="group" aria-label={`${ask.who} asks`}>
        <div className="k-ask-head k-deck-head">
          <span>{ask.who} asks</span>
        </div>
        <div className="k-ask-q q-full">{wholeQuestion(ask.text)}</div>
        {ask.options.length ? (
          <div className="k-ask-opts" role="radiogroup" aria-label={`${ask.who} asks`}>
            {ask.options.map((option) => (
              <button key={option.id} type="button" role="radio" aria-checked="false" className="k-ask-opt" disabled={busy} onClick={() => pick(option.id)}>
                <span className="k-ask-rad" aria-hidden="true" />
                <span>
                  {option.label}
                  {option.description ? <small>{option.description}</small> : null}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {canUpload ? (
          <UploadTray
            entries={uploads.entries}
            notice={uploads.notice}
            upload={ask.upload}
            mode={ask.upload ? 'dropzone' : 'compact'}
            disabled={sending}
            onAddFiles={uploads.addFiles}
            onRetry={uploads.retry}
            onRemove={(id) => uploads.remove(id, true)}
          />
        ) : null}
        {ask.say ? (
          <>
            <label className="q-own-l" htmlFor="q-own">
              {ask.options.length ? 'Or write your own answer' : 'Write your answer'}
            </label>
            <div className="k-own q-own">
              <textarea
                className="k-input k-ask-own"
                id="q-own"
                rows={2}
                placeholder={ask.options.length ? 'Something else…' : 'Your answer'}
                value={own}
                disabled={sending}
                onChange={(event) => setOwn(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
              {!footSlot ? (
                <Button variant="primary" disabled={busy || !canSendOwn} onClick={send}>
                  {uploads.uploading ? `Uploading… ${uploads.percent}%` : sending ? 'Sending…' : 'Send'}
                </Button>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      <p className="q-hint">{ask.options.length ? `Choosing an answer sends it to ${ask.who} straight away.` : `Your answer goes to ${ask.who} when you send it.`}</p>
    </>
  );
}

/** Several questions asked together: one at a time, each answer kept (also while the drawer is closed), sent together at the end. */
function DeckAsked({ deck, projectId, footSlot, onClose, onSent }: { deck: DeckAsk; projectId?: string; footSlot: HTMLElement | null; onClose(): void; onSent(): void }) {
  const ids = deck.questions.map((question) => question.id);
  const key = deckKeptKey(ids);
  const [state, setState] = useState<DeckState>(() => KEPT.get(key) ?? DECK_START);
  const [sending, setSending] = useState(false);
  const at = Math.min(state.at, ids.length);
  const question = deck.questions[at];
  const kept = question ? state.answers[question.id] : undefined;
  const [typed, setTyped] = useState(kept && 'text' in kept ? kept.text : '');
  const [stateOf, setStateOf] = useState(key);
  const canUpload = Boolean(projectId) && hostCapabilities().usesBrowserFileUpload;
  const uploads = useFileUploads(canUpload ? projectId : undefined, kept?.files);
  const busy = sending || uploads.uploading;

  if (stateOf !== key) {
    const now = KEPT.get(key) ?? DECK_START;
    const shown = deck.questions[now.at] ? now.answers[deck.questions[now.at].id] : undefined;
    setStateOf(key);
    setState(now);
    setTyped(shown && 'text' in shown ? shown.text : '');
    uploads.syncReady(shown?.files ?? []);
  }
  const move = (next: DeckState) => {
    KEPT.set(key, next);
    setState(next);
    const shown = deck.questions[next.at] ? next.answers[deck.questions[next.at].id] : undefined;
    setTyped(shown && 'text' in shown ? shown.text : '');
    uploads.syncReady(shown?.files ?? []);
  };
  const keyPickRef = useRef<(optionId: string) => void>(() => undefined);
  keyPickRef.current = (optionId: string) => move(deckPick({ ...state, at }, ids, optionId, uploads.readyFiles));
  useEffect(() => {
    if (!question || !question.options.length || busy) {
      return;
    }
    const press = (event: KeyboardEvent) => {
      if (hasBlockingOverlay()) {
        return;
      }
      const typing = event.target instanceof HTMLElement && event.target.closest('textarea, input, select, [contenteditable="true"]') !== null;
      const index = Number(event.key) - 1;
      if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && index >= 0 && index < Math.min(9, question.options.length)) {
        event.preventDefault();
        keyPickRef.current(question.options[index].id);
      }
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [question, busy]);
  const answered = ids.filter((id) => state.answers[id]).length;
  const saidOf = (index: number) => {
    const answer = state.answers[ids[index]];
    if (!answer) {
      return undefined;
    }
    const base = 'text' in answer ? answer.text : (deck.questions[index].options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId);
    return formatDeckAnswer(base, answer.files);
  };
  const jump = (index: number) => {
    if (busy) {
      return;
    }
    const saved = at < ids.length ? deckNext({ ...state, at }, ids, typed, uploads.readyFiles) : state;
    move(deckGo(saved, index));
  };
  const dots = (
    <div className="deck-dots" aria-label="Questions in this deck">
      {deck.questions.map((one, index) => {
        const current = index === at;
        const isAnswered = Boolean(state.answers[one.id]);
        return (
          <button
            key={one.id}
            type="button"
            className={isAnswered ? 'done' : undefined}
            aria-current={current ? 'step' : undefined}
            aria-label={`Question ${index + 1}${isAnswered ? ' (answered)' : ''}`}
            title={`Question ${index + 1}`}
            disabled={busy}
            onClick={() => jump(index)}
          />
        );
      })}
    </div>
  );
  if (!question) {
    const submit = () => {
      if (sending) {
        return;
      }
      setSending(true);
      void Promise.resolve(deck.send(deckSent(state, ids))).then(
        (ok) => {
          setSending(false);
          if (ok !== false) {
            KEPT.delete(key);
            onSent();
          }
        },
        () => setSending(false),
      );
    };
    const sendLabel = sending ? 'Sending…' : `Send ${answered} answer${answered === 1 ? '' : 's'}`;
    const reviewFoot = (
      <>
        <Button variant="quiet" disabled={sending} onClick={() => move(deckBack({ ...state, at }))}>
          Back
        </Button>
        <Button variant="primary" disabled={sending} onClick={submit}>
          {sendLabel}
        </Button>
      </>
    );
    return (
      <>
        {footSlot ? createPortal(reviewFoot, footSlot) : null}
        <div className="k-ask k-deck q-ask" role="group" aria-label={`${deck.who} asks, your answers`}>
          <div className="k-ask-head k-deck-head">
            <span>{deck.who} asks</span>
            <span className="k-deck-n">
              Your answers · {answered} of {ids.length}
            </span>
          </div>
          {dots}
          <div className="k-rev">
            {deck.questions.map((one, index) => (
              <button key={one.id} type="button" className="k-rev-row" title="Change this answer" disabled={sending} onClick={() => move(deckGo(state, index))}>
                <span className="k-rev-n">{index + 1}</span>
                <span className="k-rev-q">{one.text}</span>
                <span className="k-rev-a">{saidOf(index) ?? <span className="k-chip">Skipped</span>}</span>
              </button>
            ))}
          </div>
          {!footSlot ? (
            <div className="k-deck-nav">
              <Button size="sm" disabled={sending} onClick={() => move(deckBack({ ...state, at }))}>
                Back
              </Button>
              <span className="k-grow" />
              <Button variant="primary" size="sm" disabled={sending} onClick={submit}>
                {sendLabel}
              </Button>
            </div>
          ) : null}
        </div>
        <p className="q-hint">Click an answer to change it. Nothing has been sent yet.</p>
      </>
    );
  }
  const has = !!typed.trim() || uploads.readyFiles.length > 0 || (!!kept && 'optionId' in kept);
  const next = () => {
    if (!busy) {
      move(deckNext({ ...state, at }, ids, typed, uploads.readyFiles));
    }
  };
  const back = () => {
    if (!busy) {
      move(deckBack({ ...deckNext({ ...state, at }, ids, typed, uploads.readyFiles), at }));
    }
  };
  const questionFoot = (
    <>
      {at > 0 ? (
        <Button variant="quiet" disabled={busy} onClick={back}>
          Back
        </Button>
      ) : (
        <Button variant="quiet" disabled={sending} onClick={onClose}>
          Not now
        </Button>
      )}
      {uploads.uploading ? (
        <Button variant="primary" disabled>
          Uploading… {uploads.percent}%
        </Button>
      ) : has ? (
        <Button variant="primary" onClick={next}>
          Next
        </Button>
      ) : (
        <Button onClick={next}>Skip</Button>
      )}
    </>
  );
  return (
    <>
      {footSlot ? createPortal(questionFoot, footSlot) : null}
      <div className="k-ask k-deck q-ask" role="group" aria-label={`${deck.who} asks, question ${at + 1} of ${ids.length}`}>
        <div className="k-ask-head k-deck-head">
          <span>{deck.who} asks</span>
          <span className="k-deck-n">
            {at + 1} of {ids.length}
            {answered ? ` · ${answered} answered` : ''}
          </span>
        </div>
        {dots}
        <div className="k-ask-q q-full">{wholeQuestion(question.text)}</div>
        {question.options.length ? (
          <div className="k-ask-opts" role="radiogroup" aria-label={question.text}>
            {question.options.map((option) => {
              const selected = kept && 'optionId' in kept && kept.optionId === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={Boolean(selected)}
                  className="k-ask-opt"
                  disabled={busy}
                  aria-pressed={selected ? true : undefined}
                  onClick={() => move(deckPick({ ...state, at }, ids, option.id, uploads.readyFiles))}
                >
                  <span className="k-ask-rad" aria-hidden="true" />
                  <span>
                    {option.label}
                    {option.description ? <small>{option.description}</small> : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
        {canUpload ? (
          <UploadTray
            entries={uploads.entries}
            notice={uploads.notice}
            upload={question.upload}
            mode={question.upload ? 'dropzone' : 'compact'}
            disabled={sending}
            onAddFiles={uploads.addFiles}
            onRetry={uploads.retry}
            onRemove={(id) => uploads.remove(id, true)}
          />
        ) : null}
        <label className="q-own-l" htmlFor="q-own">
          {question.options.length ? 'Or write your own answer' : 'Write your answer'}
        </label>
        <div className="k-own q-own">
          <textarea
            className="k-input k-ask-own"
            id="q-own"
            rows={2}
            placeholder={question.options.length ? 'Something else…' : 'Your answer'}
            value={typed}
            disabled={sending}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                next();
              }
            }}
          />
        </div>
        {!footSlot ? (
          <div className="k-deck-nav">
            {at > 0 ? (
              <Button size="sm" disabled={busy} onClick={back}>
                Back
              </Button>
            ) : null}
            <span className="k-grow" />
            {uploads.uploading ? (
              <Button variant="primary" size="sm" disabled>
                Uploading… {uploads.percent}%
              </Button>
            ) : has ? (
              <Button variant="primary" size="sm" onClick={next}>
                Next
              </Button>
            ) : (
              <Button size="sm" onClick={next}>
                Skip
              </Button>
            )}
          </div>
        ) : null}
      </div>
      <p className="q-hint">Your answers are held and sent together at the end.</p>
    </>
  );
}
