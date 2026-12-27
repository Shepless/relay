import { canDismiss, type InboxItem } from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../ui/cn';
import { InboxAttachmentSheet } from './InboxAttachmentSheet';
import { moveKey, type InboxActions, type InboxButton, type InboxTarget } from './inbox-actions';
import { answersInline, InlineAnswer } from './inbox-item-parts';
import { backAt, inboxKey } from './inbox-model';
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

const noteOf = (state: InboxRowState): string | null => {
  if (state.view === 'todo') return null;
  if (state.view === 'snoozed') return backAt(state.until);
  const how = state.how === 'done' ? 'Dismissed' : state.answer === undefined ? 'You answered' : `You answered: ${state.answer}`;
  return `${how} · ${ago(state.at)}`;
};

/** The line under the title: what was done with the item, or what it says where that adds to its badge. */
function detailOf({ subtitle, badge }: InboxItem, state: InboxRowState): string {
  const repeats = subtitle.trim().toLowerCase() === badge.trim().toLowerCase();
  return noteOf(state) ?? (repeats ? '' : subtitle);
}

interface PartProps {
  readonly row: InboxRowData;
  readonly state: InboxRowState;
  /** Home's rows, where the host is marked as such. */
  readonly message: boolean;
}

function UnreadDot({ row: { item }, state }: PartProps) {
  if (state.view !== 'todo' || item.readAt !== null) return null;
  return <span aria-label="Unread" role="img" className="size-1.5 shrink-0 rounded-full bg-primary" />;
}

/** Where the item is from, what it is and, while it waits, how old it is: elsewhere its note says when. */
function Tags({ row: { item, project, iconUrl, projectId }, state, message }: PartProps) {
  return (
    <>
      {project !== undefined && (
        <span data-project className="inline-flex h-[22px] max-w-32 min-w-0 items-center gap-1 rounded-sm bg-secondary pr-1.5 pl-1 font-semibold">
          {message && projectId === null ? <Icon name="server" size={14} /> : <Monogram name={project} iconUrl={iconUrl ?? null} />}
          <span className="truncate">{project}</span>
        </span>
      )}
      <span className="inline-flex h-[22px] max-w-full min-w-0 items-center rounded-full border border-edge bg-secondary px-1.5 font-medium"><span className="truncate">{item.badge}</span></span>
      {state.view === 'todo' && <span className="shrink-0 text-xs tabular-nums whitespace-nowrap text-muted-foreground">{ago(item.occurredAt)}</span>}
    </>
  );
}

function Title({ row, state, message, clip }: PartProps & { readonly clip: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <UnreadDot row={row} state={state} message={message} />
      <h4 className={cn('m-0 min-w-0 text-[13px] leading-[18px]', clip ? 'truncate' : 'wrap-anywhere', state.view === 'todo' ? 'font-semibold' : 'font-medium text-muted-foreground')}>{row.item.title}</h4>
    </div>
  );
}

const Stale = () => <span className="text-warning">May be out of date</span>;

interface InboxRowProps {
  readonly row: InboxRowData;
  readonly actions: InboxActions;
  readonly state?: InboxRowState;
  /** Home's message-inbox rows. */
  readonly message?: boolean;
  /** The card is about a message beside this list: pressing it goes there, so no button to open it is drawn. */
  readonly onJump?: (() => void) | undefined;
}

/**
 * The one Inbox row, the same wherever it is listed: it draws what the item declares (priority, badge, buttons, what it
 * can open, whether it can be put away), never what kind of item it is. What waits at High is a raised card with its
 * buttons spelled out; everything else is two lines that open when pressed. A waiting row leaves as soon as it is dealt with.
 */
export function InboxRow({ row, actions, state = TODO, message = false, onJump }: InboxRowProps) {
  const [answering, setAnswering] = useState<number | null>(null);
  const { item, projectId } = row;
  if (state.view === 'todo' && actions.moves.has(moveKey(row, item))) return null;
  const shape = state.view === 'todo' && item.priority === 'high' ? 'card' : 'compact';
  const { Body, row: frame, body } = SHAPE[shape];
  // a card's own button opens it, unless there is a message to go to; a compact row is opened by pressing it
  const opensByPress = onJump !== undefined || shape === 'compact';
  return (
    <FlatListRow data-item={[projectId, inboxKey(item)].filter((part) => part !== null).join('/')} className={frame}>
      <div className={cn('@container relative flex min-w-0 flex-col gap-1.5 px-3', body)}>
        {opensByPress && <RowPress title={item.title} jumps={onJump !== undefined} onPress={onJump ?? (() => actions.open(row, item))} />}
        <Body row={row} actions={actions} state={state} message={message} answering={answering} onAnswering={setAnswering} opensByPress={opensByPress} />
        <Answering row={row} actions={actions} cardId={answering} />
      </div>
    </FlatListRow>
  );
}

/** The question's choices, open under its row. */
function Answering({ row, actions, cardId }: { readonly row: InboxRowData; readonly actions: InboxActions; readonly cardId: number | null }) {
  const { item, projectId } = row;
  if (cardId === null || projectId === null) return null;
  return (
    <div className="relative min-w-0">
      <InlineAnswer projectId={projectId} item={item} cardId={cardId} onAnswered={(answer) => actions.answered(row, item, answer)} />
    </div>
  );
}

/** Under the buttons, over the words: the whole row is the way to what it is about. */
function RowPress({ title, jumps, onPress }: { readonly title: string; readonly jumps: boolean; readonly onPress: () => void }) {
  return <button type="button" aria-label={`${jumps ? 'Show in chat' : 'Open'}: ${title}`} onClick={onPress} className="absolute inset-0 cursor-pointer rounded-xl outline-none hover:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" />;
}

interface BodyProps extends PartProps {
  readonly actions: InboxActions;
  readonly answering: number | null;
  readonly onAnswering: (cardId: number | null) => void;
  /** Pressing the row opens it, so no button does, and what lies over that press lets it through. */
  readonly opensByPress: boolean;
}

/** Lets a press on anything but a button reach the row underneath. */
const THROUGH = 'pointer-events-none relative [&_button]:pointer-events-auto';

function CardBody(props: BodyProps) {
  const { row, state, message, opensByPress } = props;
  const detail = detailOf(row.item, state);
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px]"><Tags row={row} state={state} message={message} /></div>
      <Title row={row} state={state} message={message} clip={false} />
      {(detail !== '' || row.stale) && (
        <p className="m-0 text-xs leading-[18px] text-muted-foreground tabular-nums wrap-anywhere">{detail}{detail !== '' && row.stale && ' · '}{row.stale && <Stale />}</p>
      )}
      <div className={cn('flex min-w-0 flex-wrap items-center gap-1.5', opensByPress && THROUGH)}>
        <Buttons {...props} />
        <Attachment row={row} />
        <PutAway row={row} actions={props.actions} />
      </div>
    </>
  );
}

/** Whether a compact row draws a button of its own on its second line. */
const hasButton = ({ item, projectId }: InboxRowData): boolean => item.actions.some(({ verb }) => verb !== 'open') || attachmentOf(item, projectId) !== undefined;

/** What a compact row says after its tags, on what is left of the line. */
function CompactDetail({ row, state, className }: Pick<PartProps, 'row' | 'state'> & { readonly className: string | false }) {
  const detail = detailOf(row.item, state);
  if (detail === '' && !row.stale) return null;
  return <p className={cn('m-0 flex-1 truncate text-xs text-muted-foreground tabular-nums', state.view === 'todo' ? 'min-w-0' : 'min-w-24', className)}>{row.stale && <Stale />}{row.stale && detail !== '' && ' · '}{detail}</p>;
}

/**
 * Two lines at every width: the second never wraps, its project and badge give way first. What puts the item away or
 * brings it back stands beside both lines; where it is narrow and the second line is full, beside the title alone.
 */
function CompactBody(props: BodyProps) {
  const { row, actions, state, message } = props;
  const todo = state.view === 'todo';
  const buttoned = todo && hasButton(row);
  const full = !todo || buttoned;
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
      <Title row={row} state={state} message={message} clip />
      <div className={cn('row-start-2 flex min-w-0 items-center gap-1.5 text-[11px] [&_button]:shrink-0', full && 'col-span-2 @lg:col-span-1', THROUGH)}>
        <Tags row={row} state={state} message={message} />
        <CompactDetail row={row} state={state} className={buttoned && 'hidden @lg:block'} />
        {todo && <><Buttons {...props} /><Attachment row={row} /></>}
      </div>
      <span className={cn('relative col-start-2 row-start-1 flex', full ? '@lg:row-span-2' : 'row-span-2')}>
        {todo ? <PutAway row={row} actions={actions} /> : <AsideButtons row={row} actions={actions} state={state} />}
      </span>
    </div>
  );
}

/** How the two shapes of a row are framed: a raised card, or a plain line in the list. */
const SHAPE = {
  card: { Body: CardBody, row: 'rounded-xl bg-card ring-1 ring-edge ring-inset before:hidden md:rounded-xl', body: 'py-2.5' },
  compact: { Body: CompactBody, row: undefined, body: 'min-h-14 justify-center py-2' },
} as const;

/** The file a row offers to open, if it offers one. The host has no files of its own to open. */
function attachmentOf({ attachment, priority }: InboxItem, projectId: string | null) {
  // Low history stays uncluttered: its code is a press away once the item is open
  return projectId === null || (attachment?.kind === 'code' && priority === 'low') ? undefined : attachment;
}

/** What the item can open, with its drawer. */
function Attachment({ row: { projectId, item } }: { readonly row: InboxRowData }) {
  const [viewing, setViewing] = useState(false);
  const attachment = attachmentOf(item, projectId);
  if (attachment === undefined || projectId === null) return null;
  return (
    <>
      <Button variant="ghost" size="sm" className="max-w-full min-w-0" onClick={() => setViewing(true)}><span className="truncate">{attachment.label}</span></Button>
      {viewing && <InboxAttachmentSheet projectId={projectId} attachment={attachment} releaseId={item.releaseId} title={item.title} onClose={() => setViewing(false)} />}
    </>
  );
}

function Buttons({ row, actions, answering, onAnswering, opensByPress }: BodyProps) {
  const { item } = row;
  return item.actions.filter((button) => !opensByPress || button.verb !== 'open').map((button: InboxButton, at) => {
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
}

function AsideButtons({ row, actions, state }: AsideButtonsProps) {
  if (state.view === 'snoozed') return <Button variant="ghost" size="sm" onClick={() => actions.bringBack(row, row.item)}>Bring back now</Button>;
  return state.how === 'done' && <Button variant="ghost" size="sm" onClick={() => actions.moveBack(row, row.item)}>Move back</Button>;
}

function PutAway({ row, actions }: { readonly row: InboxRowData; readonly actions: InboxActions }) {
  const { item } = row;
  return (
    <span className="ml-auto flex items-center gap-1">
      {item.canSnooze && <IconButton icon="clock" size="sm" label="Snooze until tomorrow 9:00 AM" onClick={() => actions.snooze(row, item)} />}
      {canDismiss(item) && <IconButton icon="check" size="sm" label="Dismiss" onClick={() => actions.done(row, item)} />}
    </span>
  );
}
