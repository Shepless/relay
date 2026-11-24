import { askKey, workToAdd } from '../../../src/shared/needs';
import { Button } from '../Button';
import type { ChatCopy, Dashboard, NeedsYou } from '../../../src/shared/contracts/dashboard';
import { Mark, Pip, type Status, type Step } from './status';

/** One thing that needs the owner, as a row: what it is, how it stands, and what can be done about it right there. */
export interface InboxRow {
  key: string;
  status: Status;
  title: string;
  meta?: string;
  pip?: Step[];
  /** The buttons on the row, the main one first. */
  actions: { label: string; run(): void }[];
  /** A click on the row itself: the chat, or the slice. */
  open?(): void;
  /** Waits on something else first. */
  locked?: boolean;
  /** Work in a job's own copy to add or throw away: the job, so its changes can be shown where it is decided. */
  job?: string;
  /** A question: the chat it was asked in and its id there, so it can be shown whole (the list has a short form). */
  chat?: { sessionId: string; questionId: string | null; /** The chat the question belongs to (the owner's own chat with the agent in charge). */ chatId?: string; /** The job it was asked in, when it was asked in one. */ runId?: string | null; /** A question or a decision to answer (not a chat that was cut off or failed). */ asks?: boolean };
}

/** What those rows can do. Each is one request to the host or the engine. */
export interface InboxActions {
  openChat(sessionId: string): void;
  answer(need: NeedsYou, optionId: string): void;
  decide(need: NeedsYou, option: string): void;
  carryOn(need: NeedsYou): void;
  /** Adds a plain chat's work, from its job's own copy, to the project: combined with it as it is now and tested first. */
  addCopy(copy: ChatCopy): void;
  /** Throws that work away, with its copy and branch (asked first). */
  discardCopy(copy: ChatCopy): void;
}

const NEEDS_LEAD: Record<NeedsYou['kind'], string> = { answer: 'asks', decision: 'needs your decision', cut_off: 'was cut off', failed: 'has a problem' };

/**
 * What needs the owner besides slices: what an agent asks (a question, a decision, a chat that was cut off or has
 * a problem), and work a plain chat's job finished in its own copy, for the owner to add to the project or throw
 * away (which copies those are is the one rule workToAdd). A slice's work is merged by Relay, and what a job writes
 * under .relay/ is added by itself. Problems first.
 */
export function chatNeeds(input: { dashboard?: Dashboard }, act: InboxActions): InboxRow[] {
  const rows: InboxRow[] = [];
  const { dashboard } = input;
  for (const need of dashboard?.needsYou ?? []) {
    rows.push({
      key: askKey(need),
      status: need.kind === 'failed' || need.kind === 'cut_off' ? 'prob' : 'needs',
      title: `${need.agent} ${NEEDS_LEAD[need.kind]}`,
      meta: need.text,
      actions:
        need.kind === 'answer'
          ? need.options.map((option) => ({ label: option.label, run: () => act.answer(need, option.id) }))
          : need.kind === 'decision'
            ? need.options.map((option) => ({ label: option.label, run: () => act.decide(need, option.id) }))
            : [{ label: 'Carry on', run: () => act.carryOn(need) }],
      open: () => act.openChat(need.chatId),
      chat: { sessionId: need.sessionId, questionId: need.questionId, chatId: need.chatId, runId: need.runId, asks: need.kind === 'answer' || need.kind === 'decision' },
    });
  }
  for (const copy of workToAdd(dashboard)) {
    rows.push({
      key: `add:${copy.runId}`,
      status: 'needs',
      title: `Work to add: ${copy.title}`,
      meta: `${copy.agent} changed ${copy.files} file${copy.files === 1 ? '' : 's'} in its own copy, on the branch ${copy.branch}. It reaches your project only when you add it.`,
      actions: [
        { label: 'Add to project', run: () => act.addCopy(copy) },
        { label: 'Throw away', run: () => act.discardCopy(copy) },
      ],
      open: () => act.openChat(copy.chatId),
      job: copy.runId,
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
            <Button key={action.label} variant={index === 0 && (row.status === 'needs' || row.status === 'prob' || row.status === 'idle') ? 'primary' : 'secondary'} onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </span>
      ) : null}
    </div>
  );
}
