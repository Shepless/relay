import { canDismiss, type InboxItem, type InboxPriority } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { InboxAttachmentSheet } from './InboxAttachmentSheet';
import { moveKey, type InboxActions, type InboxButton, type InboxTarget } from './inbox-actions';
import { answersInline, buttonsOf, InlineAnswer } from './inbox-item-parts';
import { backAt, inboxKey, priorityOf } from './inbox-model';
import { Monogram } from './relay/Badge';
import { Button, IconButton } from './relay/Button';
import { FlatListRow } from './relay/Panel';
import { ago } from './work-index';

/** One Inbox item and where it is from. */
export interface InboxRowData extends InboxTarget {
  readonly item: InboxItem;
  /** Named on the card where several projects share a list. */
  readonly project?: string | undefined;
  readonly iconUrl?: string | null | undefined;
  /** Its project stopped without reporting its last changes. */
  readonly stale?: boolean | undefined;
}

/** Which list the row is in: what waits, what comes back later, or what was dealt with. */
export type InboxRowState =
  | { readonly view: 'todo' }
  | { readonly view: 'snoozed'; readonly until: number }
  | { readonly view: 'done'; readonly at: number; readonly how: 'done' | 'answered'; readonly answer?: string | undefined };

const TODO: InboxRowState = { view: 'todo' };

const PRIORITY: Readonly<Record<InboxPriority, { readonly label: string; readonly dot: string }>> = {
  high: { label: 'High', dot: 'border-warning bg-warning' },
  normal: { label: 'Normal', dot: 'border-muted-foreground' },
  low: { label: 'Low', dot: 'border-dotted border-muted-foreground' },
};

const noteOf = (state: InboxRowState): string | null => {
  if (state.view === 'todo') return null;
  if (state.view === 'snoozed') return backAt(state.until);
  const how = state.how === 'done' ? 'Dismissed' : state.answer === undefined ? 'You answered' : `You answered: ${state.answer}`;
  return `${how} · ${ago(state.at)}`;
};

function Heading({ row, state }: { readonly row: InboxRowData; readonly state: InboxRowState }) {
  const { item, project, iconUrl, stale } = row;
  const priority = priorityOf(item);
  const note = noteOf(state);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]">
        <span data-priority={priority} aria-label={`${PRIORITY[priority].label} priority`} role="img" className={cn('size-2 shrink-0 rounded-full border-[1.5px]', PRIORITY[priority].dot)} />
        {project !== undefined && (
          <span className="inline-flex h-[22px] max-w-full min-w-0 items-center gap-1.5 rounded-sm bg-secondary pr-2 pl-1 font-semibold">
            <Monogram name={project} iconUrl={iconUrl ?? null} /><span className="truncate">{project}</span>
          </span>
        )}
        {item.badge !== undefined && <span className="inline-flex h-[22px] items-center rounded-full border border-edge bg-secondary px-2 font-medium whitespace-nowrap">{item.badge}</span>}
        <span className="ml-auto text-xs tabular-nums whitespace-nowrap text-muted-foreground">{ago(item.occurredAt)}</span>
      </div>
      <h4 className={cn('m-0 text-[13px] leading-[18px] wrap-anywhere', state.view === 'todo' ? 'font-semibold' : 'font-medium text-muted-foreground')}>{item.title}</h4>
      <p className="m-0 text-xs leading-[18px] text-muted-foreground tabular-nums wrap-anywhere">
        {note ?? item.subtitle}
        {stale && <span className="text-warning"> · May be out of date</span>}
      </p>
    </div>
  );
}

interface InboxRowProps {
  readonly row: InboxRowData;
  readonly actions: InboxActions;
  readonly state?: InboxRowState;
}

/**
 * The one Inbox card, the same wherever it is listed: it draws what the item declares (priority, badge, buttons, what it
 * can open, whether it can be put away), never what kind of item it is. A waiting card leaves as soon as it is dealt with.
 */
export function InboxRow({ row, actions, state = TODO }: InboxRowProps) {
  const [answering, setAnswering] = useState<number | null>(null);
  const { item, projectId } = row;
  if (state.view === 'todo' && actions.moves.has(moveKey(row, item))) return null;
  return (
    <FlatListRow data-item={projectId === null ? inboxKey(item) : `${projectId}/${inboxKey(item)}`}>
      <div className="@container flex min-w-0 flex-col gap-2 px-3 py-3">
        <Heading row={row} state={state} />
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {state.view === 'todo' ? <Buttons row={row} actions={actions} answering={answering} onAnswering={setAnswering} /> : <AsideButtons row={row} actions={actions} state={state} />}
          <Attachment row={row} />
          {state.view === 'todo' && <PutAway row={row} actions={actions} />}
        </div>
        {answering !== null && projectId !== null && (
          <InlineAnswer projectId={projectId} item={item} cardId={answering} onAnswered={(answer) => actions.answered(row, item, answer)} />
        )}
      </div>
    </FlatListRow>
  );
}

/** What the item can open, with its drawer. The host has no files of its own to open. */
function Attachment({ row: { projectId, item } }: { readonly row: InboxRowData }) {
  const [viewing, setViewing] = useState(false);
  const { attachment } = item;
  if (attachment === undefined || projectId === null) return null;
  return (
    <>
      <Button variant="ghost" size="sm" className="max-w-full min-w-0" onClick={() => setViewing(true)}><span className="truncate">{attachment.label}</span></Button>
      {viewing && <InboxAttachmentSheet projectId={projectId} attachment={attachment} releaseId={item.releaseId} title={item.title} onClose={() => setViewing(false)} />}
    </>
  );
}

interface ButtonsProps {
  readonly row: InboxRowData;
  readonly actions: InboxActions;
  readonly answering: number | null;
  readonly onAnswering: (cardId: number | null) => void;
}

function Buttons({ row, actions, answering, onAnswering }: ButtonsProps) {
  const { item } = row;
  return buttonsOf(item).map((button: InboxButton, at) => {
    const inline = row.projectId !== null && answersInline(item, button);
    const open = inline && answering === button.cardId;
    return (
      <Button key={button.verb} variant={at === 0 ? 'outline' : 'ghost'} size="sm" className="max-w-full min-w-0" aria-expanded={inline ? open : undefined}
        onClick={() => (inline ? onAnswering(open ? null : button.cardId!) : actions.act(row, item, button))}>
        <span className="truncate">{open && at === 0 ? 'Close' : button.label}</span>
      </Button>
    );
  });
}

function AsideButtons({ row, actions, state }: { readonly row: InboxRowData; readonly actions: InboxActions; readonly state: Exclude<InboxRowState, { view: 'todo' }> }): ReactNode {
  if (state.view === 'snoozed') return <Button variant="ghost" size="sm" onClick={() => actions.bringBack(row, row.item)}>Bring back now</Button>;
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => actions.open(row, row.item)}>Open</Button>
      {state.how === 'done' && <Button variant="ghost" size="sm" onClick={() => actions.moveBack(row, row.item)}>Move back</Button>}
    </>
  );
}

function PutAway({ row, actions }: { readonly row: InboxRowData; readonly actions: InboxActions }) {
  const { item } = row;
  return (
    <span className="ml-auto flex items-center gap-1">
      {item.canSnooze !== false && <IconButton icon="clock" size="sm" label="Snooze until tomorrow 9:00 AM" onClick={() => actions.snooze(row, item)} />}
      {canDismiss(item) && <IconButton icon="check" size="sm" label="Dismiss" onClick={() => actions.done(row, item)} />}
    </span>
  );
}
