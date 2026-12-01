import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, SlideOver } from '../kit';
import { DISMISS } from '../../../src/shared/needs';
import { DECK_START, KEPT, deckBack, deckGo, deckKeptKey, deckNext, deckPick, deckSent, hasBlockingOverlay, wholeQuestion, type DeckState } from '../chat/Deck';
import type { DeckAsk } from '../next/Needs';
import { useClock } from '../ui';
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
export function QuestionDrawer({ question, now: given, onClose, onSent }: { question: QuestionOf; /** The time now; left out, the shared clock's. */ now?: number; onClose(): void; onSent(): void }) {
  const now = useClock(given);
  const who = whoOf(question);
  const many = (question.deck?.questions.length ?? 0) > 1;
  const at = atOf(question);
  return (
    <SlideOver label="Question" onClose={onClose}>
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
          {many && question.deck ? <DeckAsked deck={question.deck} onSent={onSent} /> : question.ask ? <OneAsked ask={question.ask} onSent={onSent} /> : question.deck ? <DeckAsked deck={question.deck} onSent={onSent} /> : null}
        </>
      )}
    </SlideOver>
  );
}

/** One question: picking an answer sends it at once; the owner's own words go with their own Send. */
function OneAsked({ ask, onSent }: { ask: QuestionAsk; onSent(): void }) {
  const [own, setOwn] = useState('');
  const [sending, setSending] = useState(false);
  const submit = (run: () => void | Promise<boolean | void>) => {
    if (sending) {
      return;
    }
    setSending(true);
    void Promise.resolve(run()).then(
      (ok) => {
        setSending(false);
        if (ok !== false) {
          onSent();
        }
      },
      () => setSending(false),
    );
  };
  const pick = (optionId: string) => submit(() => ask.pick(optionId));
  const send = () => (own.trim() && ask.say ? submit(() => ask.say?.(own.trim())) : undefined);
  useEffect(() => {
    if (!ask.options.length || sending) {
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
  }, [ask, sending]);
  return (
    <>
      <div className="k-ask k-deck q-ask" role="group" aria-label={`${ask.who} asks`}>
        <div className="k-ask-head k-deck-head">
          <span>{ask.who} asks</span>
        </div>
        <div className="k-ask-q q-full">{wholeQuestion(ask.text)}</div>
        {ask.options.length ? (
          <div className="k-ask-opts">
            {ask.options.map((option, index) => (
              <button key={option.id} type="button" className="k-ask-opt" disabled={sending} onClick={() => pick(option.id)}>
                {index < 9 ? <kbd>{index + 1}</kbd> : <span />}
                <span>
                  {option.label}
                  {option.description ? <small>{option.description}</small> : null}
                </span>
              </button>
            ))}
          </div>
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
              <Button variant="primary" disabled={sending || !own.trim()} onClick={send}>
                {sending ? 'Sending…' : 'Send'}
              </Button>
            </div>
          </>
        ) : null}
      </div>
      <p className="q-hint">{ask.options.length ? `Choosing an answer sends it to ${ask.who} straight away.` : `Your answer goes to ${ask.who} when you send it.`}</p>
    </>
  );
}

/** Several questions asked together: one at a time, each answer kept (also while the drawer is closed), sent together at the end. */
function DeckAsked({ deck, onSent }: { deck: DeckAsk; onSent(): void }) {
  const ids = deck.questions.map((question) => question.id);
  const key = deckKeptKey(ids);
  const [state, setState] = useState<DeckState>(() => KEPT.get(key) ?? DECK_START);
  const [sending, setSending] = useState(false);
  const at = Math.min(state.at, ids.length);
  const question = deck.questions[at];
  const kept = question ? state.answers[question.id] : undefined;
  const [typed, setTyped] = useState(kept && 'text' in kept ? kept.text : '');
  const [stateOf, setStateOf] = useState(key);
  if (stateOf !== key) {
    const now = KEPT.get(key) ?? DECK_START;
    const shown = deck.questions[now.at] ? now.answers[deck.questions[now.at].id] : undefined;
    setStateOf(key);
    setState(now);
    setTyped(shown && 'text' in shown ? shown.text : '');
  }
  const move = (next: DeckState) => {
    KEPT.set(key, next);
    setState(next);
    const shown = deck.questions[next.at] ? next.answers[deck.questions[next.at].id] : undefined;
    setTyped(shown && 'text' in shown ? shown.text : '');
  };
  useEffect(() => {
    if (!question || !question.options.length || sending) {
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
        move(deckPick({ ...state, at }, ids, question.options[index].id));
      }
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  });
  const answered = ids.filter((id) => state.answers[id]).length;
  const saidOf = (index: number) => {
    const answer = state.answers[ids[index]];
    return !answer ? undefined : 'text' in answer ? answer.text : (deck.questions[index].options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId);
  };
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
    return (
      <>
        <div className="k-ask k-deck q-ask" role="group" aria-label={`${deck.who} asks, your answers`}>
          <div className="k-ask-head k-deck-head">
            <span>{deck.who} asks</span>
            <span className="k-deck-n">
              Your answers · {answered} of {ids.length}
            </span>
          </div>
          <div className="k-rev">
            {deck.questions.map((one, index) => (
              <button key={one.id} type="button" className="k-rev-row" title="Change this answer" disabled={sending} onClick={() => move(deckGo(state, index))}>
                <span className="k-rev-n">{index + 1}</span>
                <span className="k-rev-q">{one.text}</span>
                <span className="k-rev-a">{saidOf(index) ?? <span className="k-chip">Skipped</span>}</span>
              </button>
            ))}
          </div>
          <div className="k-deck-nav">
            <Button size="sm" disabled={sending} onClick={() => move(deckBack({ ...state, at }))}>
              Back
            </Button>
            <span className="k-grow" />
            <Button variant="primary" size="sm" disabled={sending} onClick={submit}>
              {sending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </div>
        <p className="q-hint">Click an answer to change it. Nothing has been sent yet.</p>
      </>
    );
  }
  const has = !!typed.trim() || (!!kept && 'optionId' in kept);
  const next = () => move(deckNext({ ...state, at }, ids, typed));
  const back = () => move(deckBack({ ...deckNext({ ...state, at }, ids, typed), at }));
  return (
    <>
      <div className="k-ask k-deck q-ask" role="group" aria-label={`${deck.who} asks, question ${at + 1} of ${ids.length}`}>
        <div className="k-ask-head k-deck-head">
          <span>{deck.who} asks</span>
          <span className="k-deck-n">
            {at + 1} of {ids.length}
            {answered ? ` · ${answered} answered` : ''}
          </span>
        </div>
        <div className="k-ask-q q-full">{wholeQuestion(question.text)}</div>
        {question.options.length ? (
          <div className="k-ask-opts">
            {question.options.map((option, index) => (
              <button key={option.id} type="button" className="k-ask-opt" aria-pressed={kept && 'optionId' in kept && kept.optionId === option.id ? true : undefined} onClick={() => move(deckPick({ ...state, at }, ids, option.id))}>
                {index < 9 ? <kbd>{index + 1}</kbd> : <span />}
                <span>
                  {option.label}
                  {option.description ? <small>{option.description}</small> : null}
                </span>
              </button>
            ))}
          </div>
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
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                next();
              }
            }}
          />
        </div>
        <div className="k-deck-nav">
          {at > 0 ? (
            <Button size="sm" onClick={back}>
              Back
            </Button>
          ) : null}
          <span className="k-grow" />
          {has ? (
            <Button variant="primary" size="sm" onClick={next}>
              Next
            </Button>
          ) : (
            <Button size="sm" onClick={next}>
              Skip
            </Button>
          )}
        </div>
      </div>
      <p className="q-hint">Your answers are held and sent together at the end.</p>
    </>
  );
}
