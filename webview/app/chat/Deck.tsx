import { useEffect, useState, type ReactNode } from 'react';
import type { Item } from '../../../src/shared/contracts/journal';
import { Button, coded } from '../kit';

/** Whether any overlay (drawer, dialog, lightbox, command bar, file modal) is open over the chat. */
export const hasOverlay = (): boolean => typeof document !== 'undefined' && document.querySelector('.k-slide, .k-dialog, .k-lightbox, .cmd-wrap, .k-modal, .k-fmodal') !== null;

/** Whether a modal overlay is open over a drawer (dialog, lightbox, command bar, file modal). */
export const hasBlockingOverlay = (): boolean => typeof document !== 'undefined' && document.querySelector('.k-dialog, .k-lightbox, .cmd-wrap, .k-modal, .k-fmodal') !== null;

/** A question as it was written: its paragraphs, inline code, and its lines that start "- " or "1. " as lists. Nothing is cut. */
export function wholeQuestion(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  text.split(/\n\s*\n+/).forEach((block, b) => {
    const lines = block.split('\n');
    let at = 0;
    while (at < lines.length) {
      const kind = /^\s*[-*] /.test(lines[at]) ? 'ul' : /^\s*\d+[.)] /.test(lines[at]) ? 'ol' : '';
      if (!kind) {
        if (lines[at].trim()) {
          out.push(<p key={`${b}:${at}`}>{coded(lines[at])}</p>);
        }
        at += 1;
        continue;
      }
      const test = kind === 'ul' ? /^\s*[-*] / : /^\s*\d+[.)] /;
      const items: string[] = [];
      const start = at;
      while (at < lines.length && test.test(lines[at])) {
        items.push(lines[at].replace(test, ''));
        at += 1;
      }
      const list = items.map((item, index) => <li key={index}>{coded(item)}</li>);
      out.push(kind === 'ul' ? <ul key={`${b}:${start}`}>{list}</ul> : <ol key={`${b}:${start}`}>{list}</ol>);
    }
  });
  return out;
}

/**
 * Several questions an agent asks at once, as one deck (the owner, 2026-11-29, docs/design/mockups/first-use-fixes.html,
 * screens B): one question at a time, each answer kept as the owner goes, a last step that lists the answers, and one
 * Send that gives them to the agent together. Nothing is sent before that Send: answering one question never starts
 * the agent, and never loses the others.
 */
export type DeckAnswer = { optionId: string } | { text: string };

/** Where the owner is in a deck: the question shown (`at` equal to how many there are: the list of answers), and each answer kept so far. */
export interface DeckState {
  at: number;
  answers: Record<string, DeckAnswer>;
}

export const DECK_START: DeckState = { at: 0, answers: {} };

/** An answer picked from the question's own: kept, and the deck moves on by itself. */
export function deckPick(state: DeckState, ids: string[], optionId: string): DeckState {
  return { at: Math.min(ids.length, state.at + 1), answers: { ...state.answers, [ids[state.at]]: { optionId } } };
}

/**
 * Next (or Enter, or Skip): what is typed in the box is kept as the answer; an empty box keeps an answer that was
 * picked, and takes back one that was typed before (the question is then skipped).
 */
export function deckNext(state: DeckState, ids: string[], typed: string): DeckState {
  const id = ids[state.at];
  const answers = { ...state.answers };
  if (typed.trim()) {
    answers[id] = { text: typed.trim() };
  } else if (answers[id] && 'text' in answers[id]) {
    delete answers[id];
  }
  return { at: Math.min(ids.length, state.at + 1), answers };
}

/** Back: to the question before (from the list of answers, to the last question). Every answer is kept. */
export const deckBack = (state: DeckState): DeckState => ({ ...state, at: Math.max(0, state.at - 1) });

/** From the list of answers: to one question, to change its answer. */
export const deckGo = (state: DeckState, index: number): DeckState => ({ ...state, at: index });

/** What Send gives the engine: every question, with its answer or as skipped. */
export function deckSent(state: DeckState, ids: string[]): { questionId: string; answer: DeckAnswer | { skip: true } }[] {
  return ids.map((questionId) => ({ questionId, answer: state.answers[questionId] ?? { skip: true } }));
}

type Option = { id: string; label: string; description?: string };
const optionsOf = (item: Item): Option[] => (Array.isArray(item.payload.options) ? (item.payload.options as Option[]) : []);
const idOf = (item: Item) => String(item.payload.questionId ?? item.itemId);
/** An answer in words: the picked answer's own, or what the owner typed. */
export const answerSaid = (item: Item, answer: DeckAnswer | undefined): string | undefined => (!answer ? undefined : 'text' in answer ? answer.text : (optionsOf(item).find((option) => option.id === answer.optionId)?.label ?? answer.optionId));

/**
 * Decks under way, by the set of their questions (`deckKeptKey`): what was answered so far is kept while the owner
 * looks elsewhere in Relay (the chat's deck and the question drawer's are one). A deck whose questions change is
 * another deck: its answers start again, never placed on questions they were not given to.
 */
export const KEPT = new Map<string, DeckState>();

/** A deck's key in `KEPT`: its question ids, in any order. */
export const deckKeptKey = (ids: string[]): string => [...ids].sort().join('\n');

export function Deck({ questions, agent, onSend, initial }: { questions: Item[]; agent: string; onSend(answers: ReturnType<typeof deckSent>): void | Promise<boolean | void>; /** Where it starts (a test, the gallery); left out, where the owner left it. */ initial?: DeckState }) {
  const ids = questions.map(idOf);
  const key = deckKeptKey(ids);
  const [state, setState] = useState<DeckState>(() => initial ?? KEPT.get(key) ?? DECK_START);
  const [sending, setSending] = useState(false);
  const at = Math.min(state.at, ids.length);
  const question = questions[at];
  const kept = question ? state.answers[idOf(question)] : undefined;
  // What is in the box: the owner's own words for this question, as typed so far
  const [typed, setTyped] = useState(kept && 'text' in kept ? kept.text : '');
  const [stateOf, setStateOf] = useState(key);
  if (stateOf !== key) {
    // (its questions changed while shown: the answers kept for this set of them, or none)
    const now = KEPT.get(key) ?? DECK_START;
    const shown = questions[now.at] ? now.answers[idOf(questions[now.at])] : undefined;
    setStateOf(key);
    setState(now);
    setTyped(shown && 'text' in shown ? shown.text : '');
  }
  const move = (next: DeckState) => {
    KEPT.set(key, next);
    setState(next);
    const shown = questions[next.at] ? next.answers[idOf(questions[next.at])] : undefined;
    setTyped(shown && 'text' in shown ? shown.text : '');
  };
  const options = question ? optionsOf(question) : [];
  // 1 to 9 pick an answer of the question shown, as on a question by itself (never behind an open overlay)
  useEffect(() => {
    if (!options.length || sending) {
      return;
    }
    const press = (event: KeyboardEvent) => {
      if (hasOverlay()) {
        return;
      }
      const typing = event.target instanceof HTMLElement && event.target.closest('textarea, input, select, [contenteditable="true"]') !== null;
      const index = Number(event.key) - 1;
      if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && index >= 0 && index < Math.min(9, options.length)) {
        event.preventDefault();
        move(deckPick({ ...state, at }, ids, options[index].id));
      }
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  });
  const answered = ids.filter((id) => state.answers[id]).length;
  if (!question) {
    // The last step: every answer, each to change with a click, and the one Send
    const submit = () => {
      if (sending) {
        return;
      }
      setSending(true);
      void Promise.resolve(onSend(deckSent(state, ids))).then(
        (ok) => {
          setSending(false);
          if (ok !== false) {
            KEPT.delete(key);
          }
        },
        () => setSending(false),
      );
    };
    return (
      <div className="k-ask k-deck" role="group" aria-label={`${agent} asks, your answers`}>
        <div className="k-ask-head k-deck-head">
          <span>{agent} asks</span>
          <span className="k-deck-n">
            Your answers · {answered} of {ids.length}
          </span>
        </div>
        <div className="k-rev">
          {questions.map((one, index) => {
            const said = answerSaid(one, state.answers[idOf(one)]);
            return (
              <button key={idOf(one)} type="button" className="k-rev-row" title="Change this answer" disabled={sending} onClick={() => move(deckGo(state, index))}>
                <span className="k-rev-n">{index + 1}</span>
                <span className="k-rev-q">{String(one.payload.title ?? '')}</span>
                <span className="k-rev-a">{said ?? <span className="k-chip">Skipped</span>}</span>
              </button>
            );
          })}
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
    );
  }
  const has = !!typed.trim() || (!!kept && 'optionId' in kept);
  const next = () => move(deckNext({ ...state, at }, ids, typed));
  // (Back keeps what is in the box too: nothing typed is lost by looking at the question before)
  const back = () => move(deckBack({ ...deckNext({ ...state, at }, ids, typed), at }));
  return (
    <div className="k-ask k-deck" role="group" aria-label={`${agent} asks, question ${at + 1} of ${ids.length}`}>
      <div className="k-ask-head k-deck-head">
        <span>{agent} asks</span>
        <span className="k-deck-n">
          {at + 1} of {ids.length}
          {answered ? ` · ${answered} answered` : ''}
        </span>
      </div>
      <div className="k-ask-q q-full">{wholeQuestion(String(question.payload.title ?? ''))}</div>
      <div className="k-ask-opts">
        {options.map((option, index) => (
          <button key={option.id} type="button" className="k-ask-opt" aria-pressed={kept && 'optionId' in kept && kept.optionId === option.id ? true : undefined} onClick={() => move(deckPick({ ...state, at }, ids, option.id))}>
            {index < 9 ? <kbd>{index + 1}</kbd> : <span />}
            <span>
              {option.label}
              {option.description ? <small>{option.description}</small> : null}
            </span>
          </button>
        ))}
        <input
          className="k-input k-ask-own"
          type="text"
          placeholder={options.length ? 'Something else…' : 'Your answer'}
          aria-label="Your own answer"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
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
          <Button variant="primary" size="sm" title="Keeps your answer and goes on (Enter)" onClick={next}>
            Next
          </Button>
        ) : (
          <Button size="sm" onClick={next}>
            Skip
          </Button>
        )}
      </div>
    </div>
  );
}
