import { canDismiss, compareInboxItems, inboxSenderOf, type GlobalInbox, type InboxItem } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { pillActive, pillControl } from '../ui/pill';
import { InboxAttachmentSheet } from './InboxAttachmentSheet';
import { GITHUB_REACTIONS, moveKey, pullOfAlert, refreshMessages, type InboxActions, type InboxButton, type InboxTarget } from './inbox-actions';
import { answersInline, InlineAnswer, inlineCardIdOf } from './inbox-item-parts';
import { backAt, inboxKey, INBOX_FILTERS, inboxType } from './inbox-model';
import { Monogram } from './relay/Badge';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button, IconButton } from './relay/Button';
import { Icon } from './relay/Icon';
import { Select } from './relay/Form';
import { EmptyState, FlatList, FlatListRow } from './relay/Panel';
import { ago } from './work-index';

type PullEntry = NonNullable<GlobalInbox['host']>['items'][number];
type Evidence = NonNullable<PullEntry['evidence']>;

/** One Inbox item and where it is from. */
export interface InboxRowData extends InboxTarget, Pick<PullEntry, 'url' | 'prNumber' | 'evidence'> {
  readonly item: InboxItem;
  /** Named on the card where several projects share a list. */
  readonly project?: string | undefined;
  readonly iconUrl?: string | null | undefined;
  /** Its project stopped without reporting its last changes. */
  readonly stale?: boolean | undefined;
}

/** Which list the row is in: what waits, or what comes back later. */
export type InboxRowState =
  | { readonly view: 'todo' }
  | { readonly view: 'snoozed'; readonly until: number };

const TODO: InboxRowState = { view: 'todo' };

/** The line under the title: when a snoozed item comes back, or what the item says where that adds to its badge. */
function detailOf({ subtitle, badge }: InboxItem, state: InboxRowState): string {
  if (state.view === 'snoozed') return backAt(state.until);
  return subtitle.trim().toLowerCase() === badge.trim().toLowerCase() ? '' : subtitle;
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

/** Sender, project and alert type stay visible even when the subject is clipped. */
function Tags({ row: { item, project, iconUrl, projectId, prNumber }, message }: PartProps) {
  return (
    <>
      <span className="text-xs font-semibold text-foreground">From {inboxSenderOf({ ...item, prNumber }).label}</span>
      {project !== undefined && (
        <span data-project className="inline-flex max-w-32 min-w-0 items-center gap-1 font-medium">
          {message && projectId === null ? <Icon name="server" size={14} /> : <Monogram name={project} iconUrl={iconUrl ?? null} />}
          <span className="truncate">{project}</span>
        </span>
      )}
      <span className="inline-flex max-w-full min-w-0 items-center"><span className="truncate">{item.badge}</span></span>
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

const rowId = ({ projectId, item }: InboxRowData) => [projectId, inboxKey(item)].filter(part => part !== null).join('/');

interface InboxListProps {
  readonly rows: readonly InboxRowData[];
  readonly actions: InboxActions;
  readonly message: boolean;
  readonly showScope: boolean;
  readonly jumpOf: ((row: InboxRowData) => (() => void) | undefined) | undefined;
  readonly older: ReactNode;
}

function inboxProjects(rows: readonly InboxRowData[]) {
  const projects = new Map<string, string>();
  for (const row of rows) {
    if (row.projectId !== null) projects.set(row.projectId, row.project ?? row.projectId);
  }
  return projects;
}

/** The drawer supplies all scopes at once. Keep the selection by identity so live changes replace the reading copy. */
export function InboxList({ rows, actions, message, showScope, jumpOf, older }: InboxListProps) {
  const [scope, setScope] = useState('all');
  const [type, setType] = useState<typeof INBOX_FILTERS[number]>('All');
  const [selected, select] = useState<string | null>(null);
  const projects = inboxProjects(showScope ? rows : []);
  const current = scope === 'global' || projects.has(scope) ? scope : 'all';
  const visible = rows.filter(row =>
    (current === 'all' || current === (row.projectId ?? 'global')) && (type === 'All' || type === inboxType(row.item)));
  const reading = selected ? visible.find(row => rowId(row) === selected) : undefined;
  if (selected && !reading) select(null);
  return (
    <>
      {reading ? (
        <FlatList aria-label="Reading" className="md:mx-0">
          <InboxRow key={moveKey(reading, reading.item)} row={reading} actions={actions} message={message} onBack={() => select(null)} />
        </FlatList>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center justify-between gap-2">
            {showScope && <Select aria-label="Inbox scope" size="sm" value={current} onValueChange={setScope} className="min-w-0 truncate"
              options={[{ value: 'all', label: 'All' }, ...Array.from(projects, ([value, label]) => ({ value, label })), { value: 'global', label: 'Global' }]} />}
            <span className="caption shrink-0">Newest first</span>
          </div>
          <div role="group" aria-label="Inbox type" className="flex flex-wrap gap-1 border-b border-hairline pb-2">
            {INBOX_FILTERS.map(label => <Button key={label} size="sm" variant="ghost" aria-pressed={type === label}
              className={cn(pillControl, 'px-2.5', type === label ? pillActive : 'text-muted-foreground')} onClick={() => setType(label)}>{label}</Button>)}
          </div>
          {visible.length === 0 ? <EmptyState size="panel" icon="inbox" title="No matching items" description="Choose another scope or type." /> : (
            <FlatList aria-label="Inbox" className="md:mx-0">
              {visible.sort((a, b) => b.item.occurredAt - a.item.occurredAt || compareInboxItems(a.item, b.item)).map(row =>
                <InboxRow key={moveKey(row, row.item)} row={row} actions={actions} message={message} onJump={jumpOf?.(row)} onRead={() => select(rowId(row))} />)}
            </FlatList>
          )}
        </div>
      )}
      <div hidden={!!reading || type !== 'All' || current !== 'all'} className="flex flex-col gap-2">{older}</div>
    </>
  );
}

interface InboxRowProps {
  readonly row: InboxRowData;
  readonly actions: InboxActions;
  readonly state?: InboxRowState;
  readonly message?: boolean;
  readonly onJump?: (() => void) | undefined;
  readonly onRead?: () => void;
  readonly onBack?: () => void;
}

function useRowNavigation({ row, actions, state, onJump, onRead, onBack }: InboxRowProps) {
  const [expanded, expand] = useState(false);
  const back = onBack ?? (expanded ? () => expand(false) : undefined);
  const direct = row.item.kind === 'slice' || state?.view === 'snoozed';
  const press = onJump ?? (direct ? () => actions.open(row, row.item) : onRead ?? (() => expand(true)));
  return { back, press };
}

export function InboxRow(input: InboxRowProps) {
  const { row, actions, state = TODO, message = false, onJump } = input;
  const { back, press } = useRowNavigation(input);
  const [answering, setAnswering] = useState<number | null>(null);
  const { item } = row;
  if (state.view === 'todo' && actions.moves.has(moveKey(row, item))) return null;
  const snoozed = state.view === 'snoozed';
  const cardId = back && row.projectId !== null ? inlineCardIdOf(item) : null;
  const props = { row, actions, state, message, cardId, answering, onAnswering: setAnswering, opensByPress: !!onJump };
  return (
    <FlatListRow data-item={rowId(row)}>
      <div className="relative flex min-w-0 flex-col gap-1 px-3 py-2 text-[13px]">
        {!back && <RowPress title={item.title} jumps={!!onJump} onPress={press} />}
        {snoozed ? <SnoozedBody {...props} /> : <Mail {...props} back={back} />}
        <Answering row={row} actions={actions} cardId={cardId ?? answering} />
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
      <InlineAnswer key={moveKey(row, item)} projectId={projectId} item={item} cardId={cardId} onAnswered={(summary) => actions.answered(row, item, summary)} />
    </div>
  );
}

/** Under the buttons, over the words: the whole row is the way to what it is about. */
function RowPress({ title, jumps, onPress }: { readonly title: string; readonly jumps: boolean; readonly onPress: () => void }) {
  return <button type="button" aria-label={`${jumps ? 'Show in chat' : 'Open'}: ${title}`} onClick={onPress} className="absolute inset-0 cursor-pointer rounded-xl outline-none hover:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" />;
}

interface BodyProps extends PartProps {
  readonly actions: InboxActions;
  readonly cardId: number | null;
  readonly answering: number | null;
  readonly onAnswering: (cardId: number | null) => void;
  /** Pressing the row opens it, so no button does, and what lies over that press lets it through. */
  readonly opensByPress: boolean;
}

/** Lets a press on anything but a button reach the row underneath. */
const THROUGH = 'pointer-events-none relative [&_button]:pointer-events-auto';

function MailContent({ row, state, reading }: PartProps & { reading: boolean }) {
  const { evidence } = row;
  const detail = detailOf(row.item, state);
  const preview = evidence?.kind === 'github_ci' ? evidence.failedChecks[0]?.annotations[0]?.message : undefined;
  return (
    <>
      {detail && <p className={cn('m-0 text-xs text-muted-foreground', reading ? 'whitespace-pre-wrap' : 'truncate')}>{detail}{!reading && preview && ' — ' + preview}</p>}
      {reading && evidence && <div className="flex min-w-0 flex-col gap-4 py-3"><PullDetails evidence={evidence} /></div>}
    </>
  );
}

function Mail(props: BodyProps & { back: (() => void) | undefined }) {
  const { row, actions, back } = props;
  const { item, url } = row;
  const compact = (props.message && item.kind !== 'slice') || !!pullOfAlert(item);
  const recovery = actions.recovery(row, item);
  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        {back ? <Button size="sm" variant="ghost" icon="arrow-left" onClick={back}>Inbox</Button> : <Title {...props} clip />}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{ago(item.occurredAt)}</span>
        <PutAway row={row} actions={actions} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        <Tags {...props} />
        {row.stale && <Stale />}
        {back && url && <GithubLink url={url}>{recovery ? 'Open on GitHub' : '#' + row.prNumber + ' on GitHub'}</GithubLink>}
      </div>
      {back && <Title {...props} clip={false} />}
      <MailContent {...props} reading={!!back} />
      {(back || !compact) && (
        <div className="relative flex min-w-0 flex-wrap items-center gap-1.5">
          <Buttons {...props} />
          <Attachment row={row} />
        </div>
      )}
    </>
  );
}

/** Let the sender and return time wrap beside the action on narrow screens. */
function SnoozedBody({ row, actions, state, message }: BodyProps) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
      <Title row={row} state={state} message={message} clip />
      <div className={cn('row-start-2 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]', THROUGH)}>
        <Tags row={row} state={state} message={message} />
        <p className="m-0 min-w-24 flex-1 truncate text-xs text-muted-foreground tabular-nums">{row.stale && <Stale />}{row.stale && ' · '}{detailOf(row.item, state)}</p>
      </div>
      <Button variant="ghost" size="sm" className="relative col-start-2 row-span-2 row-start-1" onClick={() => actions.bringBack(row, row.item)}>Bring back now</Button>
    </div>
  );
}

/** What the item can open, with its drawer. The host has no files of its own to open. */
function Attachment({ row: { projectId, item } }: { readonly row: InboxRowData }) {
  const [viewing, setViewing] = useState(false);
  const { attachment } = item;
  if (item.kind === 'slice' || attachment === undefined || projectId === null) return null;
  return (
    <>
      <Button variant="ghost" size="sm" className="max-w-full min-w-0" onClick={() => setViewing(true)}><span className="truncate">{attachment.label}</span></Button>
      {viewing && <InboxAttachmentSheet projectId={projectId} attachment={attachment} releaseId={item.releaseId} title={item.title} onClose={() => setViewing(false)} />}
    </>
  );
}

function Buttons({ row, actions, cardId, answering, onAnswering, opensByPress }: BodyProps) {
  const { item } = row;
  if (cardId !== null) {
    return <Button variant="outline" size="sm" onClick={() => actions.open(row, item)}>Show in chat</Button>;
  }
  // a pull-request alert's work is its reactions; the host's own `open` would only reach Lead with nothing to fix
  const reacts = row.projectId !== null && pullOfAlert(item) !== null;
  const declared = item.actions.filter((button) => !(opensByPress || reacts) || button.verb !== 'open').map((button: InboxButton, at) => {
    const inline = row.projectId !== null && answersInline(item, button);
    const open = inline && answering === button.cardId;
    return (
      <Button key={button.verb} variant={at === 0 ? 'outline' : 'ghost'} size="sm" className="max-w-full min-w-0" aria-expanded={inline ? open : undefined}
        onClick={() => (inline ? onAnswering(open ? null : button.cardId!) : actions.act(row, item, button))}>
        <span className="truncate">{open && at === 0 ? 'Close' : button.label}</span>
      </Button>
    );
  });
  return <>{declared}{reacts && <Reactions row={row} actions={actions} />}</>;
}

/** What a GitHub pull-request alert can be handed to, the first as its main button; one at a time, the one sending shows busy. */
function Reactions({ row, actions }: { readonly row: InboxRowData; readonly actions: InboxActions }) {
  const recovery = actions.recovery(row, row.item);
  if (recovery) {
    const { state, message, refresh } = recovery;
    if (state === 'failed') return <OwnerSurface variant="inline" prefix="Couldn’t refresh the Inbox" surface={{ code: 'problem.relay_unreachable' }} onRetry={refresh} />;
    return (
      <>
        <p role="status" className="basis-full">{state === 'stale' ? message : refreshMessages[state]}</p>
        <Button size="sm" icon="rotate-cw" loading={state === 'reading'} onClick={refresh}>Refresh</Button>
      </>
    );
  }
  return GITHUB_REACTIONS.map(({ action, label }, at) => (
    <Button key={action} variant={at === 0 ? 'outline' : 'ghost'} size="sm" className="max-w-full min-w-0" disabled={actions.reacting !== null}
      loading={actions.reacting === `${moveKey(row, row.item)}:${action}`} onClick={() => actions.react(row, row.item, action)}>
      <span className="truncate">{label}</span>
    </Button>
  ));
}

function PutAway({ row, actions }: { readonly row: InboxRowData; readonly actions: InboxActions }) {
  const { item } = row;
  return (
    <span className="relative flex shrink-0 items-center gap-1">
      {item.canSnooze && <IconButton icon="clock" size="sm" label="Snooze until tomorrow 9:00 AM" onClick={() => actions.snooze(row, item)} />}
      {canDismiss(item) && <IconButton icon="x" size="sm" label="Dismiss" onClick={() => actions.done(row, item)} />}
    </span>
  );
}

function GithubLink({ url, children }: { readonly url: string; readonly children: string }) {
  return <a className="inline-flex items-center gap-1 text-xs font-medium tabular-nums hover:underline" href={url} target="_blank" rel="noopener noreferrer">{children}<Icon name="external-link" size={12} /></a>;
}

function locationOf({ path, line, startLine }: { path?: string; line?: number; startLine?: number }) {
  if (!path || !line) return path;
  return path + ':' + (startLine && startLine !== line ? startLine + '–' : '') + line;
}

function Review({ evidence }: { readonly evidence: Extract<Evidence, { kind: 'github_review' }> }) {
  const { groups, items, focusId } = evidence;
  const focus = items.find(item => item.id === focusId);
  const ordered = groups.map((group, index) => ({ group, index })).sort((a, b) => Number(b.index === focus?.g) - Number(a.index === focus?.g));
  return (
    <>
      {ordered.map(({ group, index }) => {
        const comments = items.filter(item => item.g === index);
        const partial = group.partial || (group.totalMessages ?? 0) > comments.length;
        const first = group.kind === 'thread' && !partial
          ? comments.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0] : undefined;
        return (
          <article key={index} className="flex min-w-0 flex-col gap-2">
            <div className="caption flex flex-wrap gap-2 tabular-nums">
              <code>{locationOf(group)}</code>
              {group.outdated && <span>Outdated</span>}
              {partial && <span>Partial thread</span>}
            </div>
            {comments.sort((a, b) => Number(b === focus) - Number(a === focus)).map(comment => (
              <div key={comment.id} className={cn(first && comment !== first && 'border-l border-hairline pl-3')}>
                <div className="caption flex flex-wrap items-center gap-x-2 tabular-nums">
                  <strong className="text-foreground">{comment.author.login}</strong>
                  {comment.author.role} {comment.verdict} {first && comment !== first && 'Reply'}
                  {Number.isFinite(Date.parse(comment.at)) && <time dateTime={comment.at}>{ago(Date.parse(comment.at))}</time>}
                  {comment.editedAt && 'Edited'} {comment.excerpted && 'Excerpt'}
                </div>
                <p className="m-0 whitespace-pre-wrap">{comment.body}</p>
              </div>
            ))}
          </article>
        );
      })}
      {(evidence.partial || evidence.activityPartial || (evidence.totalGroups ?? 0) > groups.length || (evidence.totalItems ?? 0) > items.length) &&
        <p className="caption">Only part of the discussion is shown.</p>}
    </>
  );
}

function PullDetails({ evidence }: { readonly evidence: Evidence }) {
  if (evidence.kind === 'github_review') return <Review evidence={evidence} />;
  if (evidence.kind === 'github_conflict') return evidence.conflictCertain ? null : <p>GitHub is rechecking this conflict.</p>;
  return (
    <>
      {evidence.failedChecks.map((check, index) => (
        <article key={index} className="flex min-w-0 flex-col gap-2">
          <strong>{check.name}</strong>
          {check.annotations.map((annotation, at) => (
            <div key={at}>
              <div className="caption tabular-nums">{locationOf(annotation)} {annotation.level} {annotation.excerpted && 'Excerpt'}</div>
              <pre className="m-0 rounded-md bg-secondary p-2 text-xs whitespace-pre-wrap wrap-anywhere">{annotation.message}</pre>
            </div>
          ))}
          {(check.truncated || (check.totalAnnotations ?? 0) > check.annotations.length) && <span className="caption">Some annotations are omitted.</span>}
          {check.url && <GithubLink url={check.url}>View run in GitHub Actions</GithubLink>}
        </article>
      ))}
      {(evidence.partial || evidence.checksPartial || (evidence.totalFailedChecks ?? 0) > evidence.failedChecks.length) &&
        <p className="caption">Only some failed checks are shown.</p>}
    </>
  );
}
