import { asksOf, chatNeedKind, DISMISS } from '../../../src/shared/needs';
import { Button } from '../Button';
import type { Dashboard, NeedsYou } from '../../../src/shared/contracts/dashboard';
import { Mark, Pip, type Status, type Step } from './status';

/** One thing that needs the owner, as a row: what it is, how it stands, and what can be done about it right there. */
export interface InboxRow {
  key: string;
  status: Status;
  title: string;
  meta?: string;
  pip?: Step[];
  /** The buttons on the row, the main one first. A quiet one (Dismiss) is never the main one, and says on hover what it does. */
  actions: { label: string; run(): void; quiet?: boolean; title?: string }[];
  /** A click on the row itself: the chat, or the slice. */
  open?(): void;
  /** Waits on something else first. */
  locked?: boolean;
  /**
   * What is asked, to be answered in place: who asks, the question whole, its answers (each with a line on what it
   * means, when the agent gave one), and, for an agent's own question, the owner's own words.
   */
  ask?: { who: string; text: string; options: { id: string; label: string; description?: string }[]; pick(optionId: string): void; say?(text: string): void; /** When it was asked. */ at?: number; /** Dismissed without an answer (`DISMISS`). */ dismiss?(): void };
  /** Several questions of one agent's, open at once: how many. They are answered together, in its chat. */
  deck?: number;
  /** Those questions, each whole, answered together with one Send (`session.answers`, as the chat's own deck sends them). */
  deckAsk?: DeckAsk;
  /** More to read, folded under it: a release's notes. */
  fold?: { title: string; text: string };
  /** The chat it was asked in, by its name, where the row is not a slice's. */
  chatTitle?: string;
  /** A question: the chat it was asked in and its id there, so it can be shown whole (the list has a short form). */
  chat?: { sessionId: string; questionId: string | null; /** The chat the question belongs to (the owner's own chat with the agent in charge). */ chatId?: string; /** The job it was asked in, when it was asked in one. */ runId?: string | null; /** A question or a decision to answer (not a chat that was cut off or failed). */ asks?: boolean; /** The slice the chat builds, when it builds one (`NeedsYou.specPath`). */ specPath?: string };
}

/** Several questions of one agent's, each whole, and how they are sent: together, each answered or skipped. */
export interface DeckAsk {
  who: string;
  at?: number;
  questions: { id: string; text: string; options: { id: string; label: string; description?: string }[] }[];
  send(answers: { questionId: string; answer: { optionId: string } | { text: string } | { skip: true } }[]): void;
  /** Every one of them dismissed without an answer (`DISMISS`). */
  dismiss?(): void;
}

/** What those rows can do. Each is one request to the host or the engine. */
export interface InboxActions {
  openChat(sessionId: string): void;
  answer(need: NeedsYou, optionId: string): void;
  /** An answer in the owner's own words, to an agent's own question. */
  say?(need: NeedsYou, text: string): void;
  decide(need: NeedsYou, option: string): void;
  /** Answers to several of one agent's questions, sent together. */
  answerAll?(sessionId: string, answers: Parameters<DeckAsk['send']>[0]): void;
  carryOn(need: NeedsYou): void;
  /** The card dismissed (`DISMISS`): a question cancelled and its agent told so; a chat with a problem left as it is. */
  dismiss?(need: NeedsYou): void;
  /** Carries on the chats a usage limit stopped, on one AI tool. */
  carryOnLimit?(runnerKind: string): void;
  /** Opens Subscriptions, where each AI tool's usage is. */
  openUsage?(): void;
}

const NEEDS_LEAD: Record<NeedsYou['kind'], string> = { answer: 'asks', decision: 'needs your decision', cut_off: 'was cut off', failed: 'has a problem' };

/**
 * What needs the owner besides slices: what an agent asks (a question, a decision, a chat that was cut off or has
 * a problem). Work reaches the project only as a slice, merged by Relay. Problems first.
 */
export function chatNeeds(input: { dashboard?: Dashboard }, act: InboxActions): InboxRow[] {
  const rows: InboxRow[] = [];
  const { dashboard } = input;
  const titles = new Map([...(dashboard?.now ?? []), ...(dashboard?.yourTurn ?? [])].map((work) => [work.sessionId, work.title]));
  // (which things are asked, and which questions are one deck, is the one rule: asksOf. What the agent in charge asks
  // in the project's own chat is answered in that conversation: never a row)
  for (const { key, ask: need, deck } of asksOf(dashboard)) {
    const chat = { sessionId: need.sessionId, questionId: deck ? null : need.questionId, chatId: need.chatId, runId: need.runId, asks: need.kind === 'answer' || need.kind === 'decision', ...(need.specPath ? { specPath: need.specPath } : {}) };
    const chatTitle = titles.get(need.chatId);
    if (deck) {
      // Several questions at once: one row, answered together in the chat they were asked in
      const deckAsk: DeckAsk | undefined = act.answerAll
        ? { who: need.agent, at: need.at, questions: deck.map((one) => ({ id: one.questionId ?? '', text: one.question ?? one.text, options: one.options })), send: (answers) => act.answerAll?.(need.sessionId, answers), ...(act.dismiss ? { dismiss: () => deck.forEach((one) => act.dismiss?.(one)) } : {}) }
        : undefined;
      rows.push({ key, status: 'needs', title: `${need.agent} asks`, meta: `${deck.length} questions from ${need.agent}.`, deck: deck.length, ...(deckAsk ? { deckAsk } : {}), actions: [{ label: 'Answer', run: () => act.openChat(need.sessionId) }], open: () => act.openChat(need.sessionId), chat, ...(chatTitle ? { chatTitle } : {}) });
      continue;
    }
    const pick = (optionId: string) => (need.kind === 'decision' ? act.decide(need, optionId) : act.answer(need, optionId));
    const say = act.say;
    const dismiss = act.dismiss;
    rows.push({
      key,
      status: chatNeedKind(need.kind) === 'failed' ? 'prob' : 'needs',
      title: `${need.agent} ${NEEDS_LEAD[need.kind]}`,
      meta: need.text,
      actions:
        need.kind === 'answer' || need.kind === 'decision'
          ? need.options.map((option) => ({ label: option.label, run: () => pick(option.id) }))
          : [{ label: 'Carry on', run: () => act.carryOn(need) }, ...(dismiss ? [{ label: DISMISS.label, quiet: true, title: DISMISS.problem, run: () => dismiss(need) }] : [])],
      ...(need.kind === 'answer' || need.kind === 'decision' ? { ask: { ...(need.questionId ? { id: need.questionId } : {}), who: need.agent, text: need.question ?? need.text, options: need.options, pick, at: need.at, ...(need.own && need.kind === 'answer' && say ? { say: (text: string) => say(need, text) } : {}), ...(dismiss ? { dismiss: () => dismiss(need) } : {}) } } : {}),
      ...(chatTitle ? { chatTitle } : {}),
      open: () => act.openChat(need.chatId),
      chat,
    });
  }
  return [...rows.filter((row) => row.status === 'prob'), ...rows.filter((row) => row.status !== 'prob')];
}

/** One row: its mark, title, what it is about, and its buttons right there. */
export function Row({ row }: { row: InboxRow }) {
  return (
    <div className={`in-row in-${row.status}${row.locked ? ' locked' : ''}`}>
      <Mark of={row.status} />
      <button type="button" className="in-main" onClick={row.open} disabled={!row.open} title={row.open ? 'Open' : undefined}>
        <span className="in-title">{row.title}</span>
        {row.meta || row.pip ? (
          <span className="in-meta">
            {row.pip ? <Pip steps={row.pip} /> : null} {row.meta}
          </span>
        ) : null}
      </button>
      {row.actions.length ? (
        <span className="in-actions">
          {row.actions.map((action, index) => (
            <Button key={action.label} variant={action.quiet ? 'quiet' : index === 0 && (row.status === 'needs' || row.status === 'prob' || row.status === 'idle') ? 'primary' : 'secondary'} size={action.quiet ? 'sm' : undefined} title={action.title} onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </span>
      ) : null}
    </div>
  );
}
