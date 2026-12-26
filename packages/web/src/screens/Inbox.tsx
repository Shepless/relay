import type { InboxCursor, InboxItem, ProjectInbox, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApprovalCard, asQuestionKind } from '../components/ApprovalCard';
import {
  activityOf, activitySections, backAt, grouped, inboxHref, inboxKey, inboxRefOf, inboxTab, needsOf, olderLabel, olderOf, tomorrow9am,
  type ActivityEntry, type InboxTab,
} from '../components/inbox-model';
import { Button, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Icon, type IconName } from '../components/relay/Icon';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';
import { ago } from '../components/work-index';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import { uploadFile } from '../transport/uploads';
import { cn } from '../ui/cn';
import { BELOW_DESKTOP, useMediaQuery } from '../ui/use-media-query';

/**
 * Inbox (`#/p/<id>/inbox[?tab=activity|done]`): what waits on the owner, what happened and what they dealt with, over
 * the live project `inbox` view, which every device shares.
 */
export function Inbox({ projectId }: { readonly projectId: string }) {
  const tab = inboxTab(useLocation().params.get('tab'));
  const { inbox, failed, retry } = useInbox(projectId);
  const phone = useMediaQuery(BELOW_DESKTOP);
  const actions = useInboxActions(projectId);
  const needs = inbox === null ? undefined : needsOf(inbox.items).length;
  const tabs = (
    <SegmentedControl
      size={phone ? 'touch' : 'sm'}
      block={phone}
      aria-label="Show"
      items={[{ value: 'needs', label: 'Needs you', ...(needs ? { count: needs } : {}) }, { value: 'activity', label: 'Activity' }, { value: 'done', label: 'Done' }]}
      value={tab}
      onValueChange={(next) => navigate(projectHref(projectId, 'inbox', next === 'needs' ? undefined : { tab: next }), { replace: true })}
    />
  );
  return (
    <>
      <PageHeader title="Inbox" tabs={phone ? undefined : tabs} />
      <Page>
        {phone && tabs}
        {actions.error !== null && <p role="alert" className="caption text-destructive wrap-anywhere">{actions.error}</p>}
        {failed !== null && <Failed message={failed} stale={inbox !== null} onRetry={retry} />}
        {inbox !== null ? <Tab tab={tab} inbox={inbox} actions={actions} /> : failed === null && <Loading />}
      </Page>
    </>
  );
}

/** The project's Inbox, or its page after `after`: the last value read, and why it is no longer kept up to date, if so. */
function useInbox(projectId: string, after?: InboxCursor) {
  const view = { name: 'inbox', projectId, ...(after === undefined ? {} : { after }) } as const;
  const entry = useView(view);
  return { inbox: useLastReady(entry), failed: entry.status === 'error' ? entry.message : null, retry: useRetryView(view) };
}

/** A failed read. With a `stale` value still shown beneath, it is one line that says so. */
function Failed({ message, stale, onRetry }: { readonly message: string; readonly stale: boolean; readonly onRetry: () => void }) {
  const again = <Button variant={stale ? 'outline' : 'primary'} size="sm" icon="rotate-cw" onClick={onRetry}>Retry</Button>;
  if (!stale) return <EmptyState tone="error" icon="circle-alert" title="Couldn't load the Inbox" description={message} action={again} />;
  return (
    <div role="alert" className="flex min-w-0 flex-wrap items-center gap-3">
      <p className="caption min-w-0 flex-1 text-destructive wrap-anywhere">Couldn't update the Inbox, so this may be out of date. {message}</p>
      {again}
    </div>
  );
}

function Loading() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading inbox" className="flex flex-col gap-3">
      {['w-1/2', 'w-1/3', 'w-3/5', 'w-2/5'].map((width) => <Skeleton key={width} className={cn('h-10', width)} />)}
    </div>
  );
}

/** Each thing the owner can do with an item. A refusal (it changed meanwhile) is shown, and nothing is offered to undo. */
function useInboxActions(projectId: string) {
  const socket = useTransport();
  const [error, setError] = useState<string | null>(null);
  const undoToast = useRef<string | null>(null);
  const run = (call: Promise<unknown>, then?: () => void) => {
    setError(null);
    call.then(then, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const act = (op: 'archive' | 'unarchive' | 'unsnooze', item: InboxItem, then?: () => void) =>
    run(socket.call('chat.inbox', { op, ...inboxRefOf(item) }, projectId), then);
  /** Undo is for the last change only, in the app's one toast stack, so no notification covers it. */
  const offerUndo = (title: string, body: string, undo: () => void) => {
    if (undoToast.current !== null) socket.dismissToast(undoToast.current);
    undoToast.current = socket.pushToast({ tone: 'success', title, body, action: { label: 'Undo', run: undo } });
  };
  return {
    projectId, error,
    moveBack: (item: InboxItem) => act('unarchive', item),
    bringBack: (item: InboxItem) => act('unsnooze', item),
    done: (item: InboxItem) => act('archive', item, () => offerUndo('Marked done', item.title, () => act('unarchive', item))),
    snooze(item: InboxItem) {
      const until = tomorrow9am(Date.now());
      run(socket.call('chat.inbox', { op: 'snooze', until, ...inboxRefOf(item) }, projectId),
        () => offerUndo('Snoozed', backAt(until), () => act('unsnooze', item)));
    },
    markRead(item: InboxItem) {
      run(socket.call('chat.inbox', { op: 'markRead', read: item.readAt === null, ...inboxRefOf(item) }, projectId));
    },
  };
}

type Actions = ReturnType<typeof useInboxActions>;

function Tab({ tab, inbox, actions }: { readonly tab: InboxTab; readonly inbox: ProjectInbox; readonly actions: Actions }) {
  const older = olderOf(inbox.more, tab);
  if (tab === 'done') {
    if (!inbox.done.length && !older.length) return <EmptyState icon="inbox" title="Nothing done yet" description="Items you mark done and questions you answer will show up here." />;
    return <><Done entries={inbox.done} actions={actions} /><Older cursors={older} actions={actions} /></>;
  }
  return tab === 'activity' ? <Activity items={inbox.items} older={older} actions={actions} /> : <Needs inbox={inbox} older={older} actions={actions} />;
}

interface ListProps {
  /** Where the tab's sources carry on; one not read to its end may still hold items, so an empty list is not "all caught up". */
  readonly older: readonly InboxCursor[];
  readonly actions: Actions;
}

function Needs({ inbox, older, actions }: ListProps & { readonly inbox: ProjectInbox }) {
  const needs = needsOf(inbox.items);
  if (needs.length === 0 && inbox.snoozed.length === 0 && older.length === 0) {
    return (
      <EmptyState icon="inbox" title="All caught up" description="Questions, approvals and finished work will show up here."
        action={<Button size="sm" onClick={() => navigate(projectHref(actions.projectId, 'work'))}>See work</Button>} />
    );
  }
  return (
    <div className="flex flex-col">
      {needs.length > 0 && <FlatList aria-label="Needs you">{needs.map((item) => <ItemRow key={inboxKey(item)} item={item} actions={actions} />)}</FlatList>}
      {needs.length === 0 && older.length > 0 && <NothingRecent />}
      <Older cursors={older.filter(({ source }) => source !== 'snoozed')} actions={actions} />
      <Snoozed entries={inbox.snoozed} actions={actions} />
      <Older cursors={older.filter(({ source }) => source === 'snoozed')} actions={actions} />
    </div>
  );
}

function Snoozed({ entries, actions }: { readonly entries: ProjectInbox['snoozed']; readonly actions: Actions }) {
  if (!entries.length) return null;
  return (
    <FlatGroup label="Snoozed" count={entries.length} icon="clock">
      <FlatList>
        {entries.map(({ item, until }) => (
          <SetAsideRow key={inboxKey(item)} icon="clock" title={item.title} note={backAt(until)}>
            <Button variant="ghost" size="sm" onClick={() => actions.bringBack(item)}>Bring back now</Button>
          </SetAsideRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

const NothingRecent = () => <p className="caption py-2 text-muted-foreground">Nothing among the newest items. There may be older ones.</p>;

/** One button for each source with older items; each press reads one more bounded page of it. */
function Older({ cursors, actions }: { readonly cursors: readonly InboxCursor[]; readonly actions: Actions }) {
  return cursors.map((cursor) => <OlderSource key={cursor.source} cursor={cursor} actions={actions} />);
}

function OlderSource({ cursor, actions }: { readonly cursor: InboxCursor; readonly actions: Actions }) {
  const [open, setOpen] = useState(false);
  if (open) return <PageWindow key={JSON.stringify(cursor)} first={cursor} actions={actions} close={() => setOpen(false)} />;
  return <Button variant="ghost" size="sm" className="my-1 self-start" onClick={() => setOpen(true)}>{olderLabel(cursor.source)}</Button>;
}

// Keep only cursor history, never previous subscriptions. A changed first boundary resets this whole window.
function PageWindow({ first, actions, close }: { readonly first: InboxCursor; readonly actions: Actions; readonly close: () => void }) {
  const [history, setHistory] = useState([first]);
  const cursor = history.at(-1)!;
  return (
    <OlderPage key={JSON.stringify(cursor)} cursor={cursor} actions={actions}
      previous={history.length === 1 ? close : () => setHistory(history.slice(0, -1))}
      next={(after) => setHistory([...history, after].slice(-32))} />
  );
}

interface PageProps {
  readonly cursor: InboxCursor;
  readonly actions: Actions;
  readonly previous: () => void;
  readonly next: (after: InboxCursor) => void;
}

function OlderPage({ cursor, actions, previous, next }: PageProps) {
  const { inbox, failed, retry } = useInbox(actions.projectId, cursor);
  const after = inbox?.more[0];
  return (
    <>
      {failed !== null && <Failed message={failed} stale={inbox !== null} onRetry={retry} />}
      {inbox === null ? failed === null && <Loading /> : <PageRows inbox={inbox} actions={actions} />}
      <div className="flex flex-wrap gap-2">
        <Button variant="ghost" size="sm" onClick={previous}>Previous</Button>
        {after && <Button variant="ghost" size="sm" onClick={() => next(after)}>Next</Button>}
      </div>
    </>
  );
}

function PageRows({ inbox, actions }: { readonly inbox: ProjectInbox; readonly actions: Actions }) {
  if (inbox.done.length) return <Done entries={inbox.done} actions={actions} />;
  if (inbox.snoozed.length) return <Snoozed entries={inbox.snoozed} actions={actions} />;
  return inbox.items.length > 0 ? <FlatList aria-label="Older"><Entries entries={grouped(inbox.items)} actions={actions} /></FlatList>
    : <p className="caption py-2 text-muted-foreground">No current items on this page.</p>;
}

function Entries({ entries, actions }: { readonly entries: readonly ActivityEntry[]; readonly actions: Actions }) {
  return entries.map((entry) => (entry.type === 'item'
    ? <ItemRow key={inboxKey(entry.item)} item={entry.item} actions={actions} />
    : <GroupRow key={entry.key} group={entry} actions={actions} />));
}

function Activity({ items, older, actions }: ListProps & { readonly items: readonly InboxItem[] }) {
  const empty = activityOf(items).length === 0;
  if (empty && older.length === 0) return <EmptyState icon="inbox" title="No activity yet" description="Finished work and new replies will show up here." />;
  return (
    <div className="flex flex-col">
      {empty && <NothingRecent />}
      {activitySections(items, Date.now()).map((section) => (
        <FlatGroup key={section.label} label={section.label}>
          <FlatList aria-label={section.label}><Entries entries={section.entries} actions={actions} /></FlatList>
        </FlatGroup>
      ))}
      <Older cursors={older} actions={actions} />
    </div>
  );
}

function GroupRow({ group, actions }: { readonly group: Extract<ActivityEntry, { type: 'group' }>; readonly actions: Actions }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <FlatListRow>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-4 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:min-h-10 md:px-3">
          <Icon name="circle-check" className="text-success" />
          <span className="min-w-0 flex-1 text-[13px] font-medium tabular-nums wrap-anywhere">{group.title}</span>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{ago(group.occurredAt)}</span>
          <Icon name="chevron-down" size={14} className={cn('text-muted-foreground transition-transform duration-150', !open && '-rotate-90')} />
        </button>
      </FlatListRow>
      {open && group.items.map((item) => <ItemRow key={inboxKey(item)} item={item} actions={actions} />)}
    </>
  );
}

const KIND_ICON: Readonly<Record<string, { readonly name: IconName; readonly tone: string }>> = {
  question: { name: 'message-circle-question', tone: 'text-warning' },
  approval: { name: 'message-circle-question', tone: 'text-warning' },
  slice: { name: 'triangle-alert', tone: 'text-warning' },
  release: { name: 'rocket', tone: 'text-muted-foreground' },
  train: { name: 'rocket', tone: 'text-muted-foreground' },
  completion: { name: 'circle-check', tone: 'text-success' },
  chat: { name: 'message-square', tone: 'text-muted-foreground' },
  trigger: { name: 'zap', tone: 'text-muted-foreground' },
  playbook: { name: 'workflow', tone: 'text-muted-foreground' },
};
const OTHER_KIND = { name: 'inbox', tone: 'text-muted-foreground' } as const;

const OPEN_LABEL: Readonly<Record<string, string>> = { release: 'Open release', train: 'Open releases', slice: 'Open build', completion: 'Open build' };

function ItemRow({ item, actions }: { readonly item: InboxItem; readonly actions: Actions }) {
  const [answering, setAnswering] = useState(false);
  const icon = KIND_ICON[item.kind] ?? OTHER_KIND;
  const asks = (item.kind === 'question' || item.kind === 'approval') && item.sessionId !== undefined;
  const unread = item.readAt === null;
  return (
    <FlatListRow data-item={inboxKey(item)}>
      <div className="flex min-w-0 flex-col gap-2 px-4 py-2 md:px-3">
        <div className="flex min-w-0 flex-col gap-2 md:flex-row md:items-center md:gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Icon name={icon.name} className={cn('mt-0.5', icon.tone)} />
            <div className="min-w-0 flex-1">
              <h3 className={cn('text-[13px] leading-[18px] wrap-anywhere', unread ? 'font-semibold' : 'font-medium text-muted-foreground')}>{item.title}</h3>
              <p className="mt-0.5 text-xs tabular-nums text-muted-foreground wrap-anywhere">{item.subtitle} · {ago(item.occurredAt)}</p>
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-7 md:pl-0">
            {asks && <Button variant="outline" size="sm" aria-expanded={answering} onClick={() => setAnswering(!answering)}>{answering ? 'Close' : item.kind === 'approval' ? 'Review' : 'Answer'}</Button>}
            <Button variant="ghost" size="sm" onClick={() => navigate(inboxHref(actions.projectId, item))}>{OPEN_LABEL[item.kind] ?? 'Open'}</Button>
            <Button variant="ghost" size="sm" onClick={() => actions.markRead(item)}>{unread ? 'Mark read' : 'Mark unread'}</Button>
            <IconButton icon="clock" size="sm" label="Snooze until tomorrow 9:00 AM" onClick={() => actions.snooze(item)} />
            <IconButton icon="check" size="sm" label="Done" onClick={() => actions.done(item)} />
          </div>
        </div>
        {answering && <InlineAnswer item={item} actions={actions} />}
      </div>
    </FlatListRow>
  );
}

type Question = Extract<NonNullable<RpcOutput<'chat.transcript'>['items']>[number], { kind: 'question' }>;

/** The very card an item stands for, read from its chat when opened, so an answer is bound to its own id. */
function InlineAnswer({ item, actions }: { readonly item: InboxItem; readonly actions: Actions }) {
  const socket = useTransport();
  const { projectId } = actions;
  const sessionId = item.sessionId!;
  const [card, setCard] = useState<{ readonly question: Question | null } | { readonly failure: string } | null>(null);
  const [sent, setSent] = useState<string | undefined>(undefined);
  useEffect(() => {
    let current = true;
    socket.call('chat.transcript', { sessionId }, projectId).then(
      ({ items = [] }) => {
        const found = items.find((each): each is Question => each.kind === 'question' && String(each.id) === item.entityId);
        if (current) setCard({ question: found ?? null });
      },
      (failure: unknown) => current && setCard({ failure: failure instanceof Error ? failure.message : String(failure) }),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, sessionId, item.entityId, item.occurrence]);
  const upload = useCallback((file: File) => uploadFile(projectId, file), [projectId]);
  if (card === null) return <Skeleton className="h-16 w-full" />;
  if ('failure' in card) return <p role="alert" className="caption text-destructive wrap-anywhere">{card.failure}</p>;
  const question = card.question;
  // A release is decided on its own live card, and a card further back than the latest page is answered in its chat.
  if (question === null || question.binding?.kind === 'release') return <p className="caption text-muted-foreground">Open the chat to answer this one.</p>;
  const key = question.title || String(question.id);
  return (
    <div className="min-w-0 md:pl-7">
      <ApprovalCard
        questions={[{ key, title: question.title, options: question.options.map((option) => ({ label: option.label, description: '' })), questionKind: asQuestionKind(question.questionKind) }]}
        open={question.state === 'open' && question.answer === null}
        resolved={sent ?? question.answer ?? undefined}
        onResolved={setSent}
        answer={(answers) => socket.call('chat.send', { kind: 'answer', sessionId, answers: { ...answers }, cardIds: [question.id], leaveOthers: true }, projectId)}
        upload={upload}
      />
    </div>
  );
}

type DoneEntry = ProjectInbox['done'][number];

const doneNote = ({ how, answer }: DoneEntry): string => (how === 'done' ? 'Marked done' : answer === undefined ? 'You answered' : `You answered: ${answer}`);

function Done({ entries, actions }: { readonly entries: readonly DoneEntry[]; readonly actions: Actions }) {
  if (!entries.length) return null;
  return (
    <FlatGroup label="Dealt with">
      <FlatList aria-label="Dealt with">
        {entries.map((entry) => (
          <SetAsideRow key={inboxKey(entry.item)} icon="circle-check" title={entry.item.title} note={`${doneNote(entry)} · ${ago(entry.at)}`}>
            <Button variant="ghost" size="sm" onClick={() => navigate(inboxHref(actions.projectId, entry.item))}>Open</Button>
            {entry.how === 'done' && <Button variant="ghost" size="sm" onClick={() => actions.moveBack(entry.item)}>Move back</Button>}
          </SetAsideRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

function SetAsideRow({ icon, title, note, children }: { readonly icon: IconName; readonly title: string; readonly note: string; readonly children: ReactNode }) {
  return (
    <FlatListRow>
      <div className="flex min-w-0 flex-col gap-2 px-4 py-2 md:flex-row md:items-center md:gap-3 md:px-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Icon name={icon} className="mt-0.5 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <h3 className="text-[13px] leading-[18px] font-medium text-muted-foreground wrap-anywhere">{title}</h3>
            <p className="mt-0.5 text-xs tabular-nums text-muted-foreground wrap-anywhere">{note}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pl-7 md:pl-0">{children}</div>
      </div>
    </FlatListRow>
  );
}
