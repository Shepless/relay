import { canDismiss, type InboxItem, type InboxPriority } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { InboxAttachmentSheet } from './InboxAttachmentSheet';
import { moveKey, type InboxActions, type InboxButton, type InboxTarget } from './inbox-actions';
import { answersInline, buttonsOf, InlineAnswer } from './inbox-item-parts';
import { backAt, inboxKey, priorityOf } from './inbox-model';
import { Monogram } from './relay/Badge';
import { Button, IconButton } from './relay/Button';
import { Icon } from './relay/Icon';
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

interface HeadingProps {
  readonly row: InboxRowData;
  readonly state: InboxRowState;
  /** The airy message form: the dot says unread, since priority heads the group it is in. */
  readonly message: boolean;
}

function Dot({ row: { item }, state, message }: HeadingProps) {
  if (message) {
    const unread = state.view === 'todo' && item.readAt === null;
    return unread ? <span aria-label="Unread" role="img" className="size-2 shrink-0 rounded-full bg-primary" /> : <span aria-hidden="true" className="size-2 shrink-0" />;
  }
  const priority = priorityOf(item);
  return <span data-priority={priority} aria-label={`${PRIORITY[priority].label} priority`} role="img" className={cn('size-2 shrink-0 rounded-full border-[1.5px]', PRIORITY[priority].dot)} />;
}

function Heading({ row, state, message }: HeadingProps) {
  const { item, project, iconUrl, projectId } = row;
  return (
    // a message's parts sit in the row's own grid, so its time reaches the far edge above the buttons
    <div className={message ? 'contents' : 'flex min-w-0 flex-col gap-1'}>
      <div className={cn('flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]', message && '@lg:col-span-2')}>
        <Dot row={row} state={state} message={message} />
        {project !== undefined && (
          <span data-project className="inline-flex h-[22px] max-w-full min-w-0 items-center gap-1.5 rounded-sm bg-secondary pr-2 pl-1 font-semibold">
            {message && projectId === null ? <Icon name="server" size={14} /> : <Monogram name={project} iconUrl={iconUrl ?? null} />}
            <span className="truncate">{project}</span>
          </span>
        )}
        {item.badge !== undefined && <span className="inline-flex h-[22px] items-center rounded-full border border-edge bg-secondary px-2 font-medium whitespace-nowrap">{item.badge}</span>}
        <span className="ml-auto text-xs tabular-nums whitespace-nowrap text-muted-foreground">{ago(item.occurredAt)}</span>
      </div>
      <Words row={row} state={state} message={message} />
    </div>
  );
}

/** What the item says, or what was done with it. */
function Words({ row: { item, stale }, state, message }: HeadingProps) {
  const note = noteOf(state);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h4 className={cn('m-0 wrap-anywhere', message ? 'text-[15px] leading-5' : 'text-[13px] leading-[18px]', state.view === 'todo' ? 'font-semibold' : 'font-medium text-muted-foreground')}>{item.title}</h4>
      <p className={cn('m-0 text-muted-foreground tabular-nums wrap-anywhere', message ? 'text-[13px] leading-5' : 'text-xs leading-[18px]')}>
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
  /** Home's message-inbox rows: more air, an unread dot, and the buttons beside the message where there is room. */
  readonly message?: boolean;
  /** The card is about a message beside this list: pressing it goes there, so no button to open it is drawn. */
  readonly onJump?: (() => void) | undefined;
}

/**
 * The one Inbox card, the same wherever it is listed: it draws what the item declares (priority, badge, buttons, what it
 * can open, whether it can be put away), never what kind of item it is. A waiting card leaves as soon as it is dealt with.
 */
export function InboxRow({ row, actions, state = TODO, message = false, onJump }: InboxRowProps) {
  const [answering, setAnswering] = useState<number | null>(null);
  const { item, projectId } = row;
  if (state.view === 'todo' && actions.moves.has(moveKey(row, item))) return null;
  return (
    <FlatListRow data-item={projectId === null ? inboxKey(item) : `${projectId}/${inboxKey(item)}`}>
      <div className={cn('@container relative flex min-w-0 flex-col gap-2 px-3', message ? 'py-4' : 'py-3')}>
        {/* under the buttons, over the words: the whole card is the way to its message */}
        {onJump && <button type="button" aria-label={`Show in chat: ${item.title}`} onClick={onJump} className="absolute inset-0 cursor-pointer rounded-xl outline-none hover:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" />}
        <div className={cn('flex min-w-0 flex-col gap-2', message && '@lg:grid @lg:grid-cols-[minmax(0,1fr)_auto] @lg:items-end @lg:gap-x-3')}>
          <Heading row={row} state={state} message={message} />
          <Controls row={row} actions={actions} state={state} message={message} answering={answering} onAnswering={setAnswering} jumps={onJump !== undefined} />
        </div>
        {answering !== null && projectId !== null && (
          <div className="relative min-w-0">
            <InlineAnswer projectId={projectId} item={item} cardId={answering} onAnswered={(answer) => actions.answered(row, item, answer)} />
          </div>
        )}
      </div>
    </FlatListRow>
  );
}

function Controls({ state, message, ...buttons }: ButtonsProps & { readonly state: InboxRowState; readonly message: boolean }) {
  const { row, actions } = buttons;
  return (
    <div className={cn('flex min-w-0 flex-wrap items-center gap-1.5', message && '@lg:max-w-80 @lg:justify-end', buttons.jumps && 'pointer-events-none relative [&_button]:pointer-events-auto')}>
      {state.view === 'todo' ? <Buttons {...buttons} /> : <AsideButtons row={row} actions={actions} state={state} jumps={buttons.jumps} />}
      <Attachment row={row} />
      {state.view === 'todo' && <PutAway row={row} actions={actions} />}
    </div>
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
  readonly jumps: boolean;
}

function Buttons({ row, actions, answering, onAnswering, jumps }: ButtonsProps) {
  const { item } = row;
  return buttonsOf(item).filter((button) => !jumps || button.verb !== 'open').map((button: InboxButton, at) => {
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

interface AsideButtonsProps {
  readonly row: InboxRowData;
  readonly actions: InboxActions;
  readonly state: Exclude<InboxRowState, { view: 'todo' }>;
  readonly jumps: boolean;
}

function AsideButtons({ row, actions, state, jumps }: AsideButtonsProps): ReactNode {
  if (state.view === 'snoozed') return <Button variant="ghost" size="sm" onClick={() => actions.bringBack(row, row.item)}>Bring back now</Button>;
  return (
    <>
      {!jumps && <Button variant="ghost" size="sm" onClick={() => actions.open(row, row.item)}>Open</Button>}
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
