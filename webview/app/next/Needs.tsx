import { Button } from '../Button';
import type { Dashboard, NeedsYou } from '../../../src/shared/contracts/dashboard';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Worktree } from '../../../src/shared/contracts/worktrees';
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
  /** A question: the chat it was asked in and its id there, so it can be shown whole (the list has a short form). */
  chat?: { sessionId: string; questionId: string | null };
}

/** What those rows can do. Each is one request to the host or the engine. */
export interface InboxActions {
  openChat(sessionId: string): void;
  answer(need: NeedsYou, optionId: string): void;
  decide(need: NeedsYou, option: string): void;
  carryOn(need: NeedsYou): void;
  addCopy(worktree: Worktree): void;
  discardCopy(worktree: Worktree): void;
}

const NEEDS_LEAD: Record<NeedsYou['kind'], string> = { answer: 'asks', decision: 'needs your decision', cut_off: 'was cut off', failed: 'has a problem' };
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * What needs the owner besides slices: what an agent asks (a question, a decision, a chat that was cut off
 * or has a problem), and code a job outside the roadmap built in its own copy, to add or throw away. A
 * slice's work is merged by Relay, and what a job writes under .relay/ is added by itself: neither is here.
 * Changes a chat made in the project's own folder are kept or undone in that chat. Problems first.
 */
export function chatNeeds(input: { dashboard?: Dashboard; copies: { worktree: Worktree; files: FileChange[] }[]; /** Jobs that are a slice's: their work is not offered here. */ sliceRuns?: ReadonlySet<string> }, act: InboxActions): InboxRow[] {
  const rows: InboxRow[] = [];
  const { dashboard } = input;
  for (const need of dashboard?.needsYou ?? []) {
    rows.push({
      key: `need:${need.sessionId}:${need.questionId ?? need.gateId ?? need.kind}`,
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
      chat: { sessionId: need.sessionId, questionId: need.questionId },
    });
  }
  for (const { worktree, files } of input.copies.filter((copy) => copy.files.some((file) => !file.path.startsWith('.relay/')) && !(copy.worktree.runId && input.sliceRuns?.has(copy.worktree.runId)))) {
    rows.push({ key: `copy:${worktree.id}`, status: 'needs', title: `Add a job's work to your project?`, meta: `${plural(files.length, 'file')} in its own copy: ${files.slice(0, 3).map((file) => file.path).join(', ')}${files.length > 3 ? '…' : ''}`, actions: [{ label: 'Add to project', run: () => act.addCopy(worktree) }, { label: 'Throw away', run: () => act.discardCopy(worktree) }] });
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
