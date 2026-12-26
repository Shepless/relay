import type { InboxItem, ProjectInbox, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApprovalCard, asQuestionKind } from '../components/ApprovalCard';
import {
  activityOf, activitySections, forgetDealt, inboxHref, inboxKey, inboxRefOf, inboxTab, needsOf, parseDealt, rememberDealt, standingDealt, tomorrow9am,
  type ActivityEntry, type Dealt, type InboxTab,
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
import { UndoToast } from '../ui/undo-toast';
import { BELOW_DESKTOP, useMediaQuery } from '../ui/use-media-query';

/**
 * Inbox (`#/p/<id>/inbox[?tab=activity|done]`): what waits on the owner, what happened and what they dealt with, over
 * the live project `inbox` view.
 */
export function Inbox({ projectId }: { readonly projectId: string }) {
  const tab = inboxTab(useLocation().params.get('tab'));
  const view = { name: 'inbox', projectId } as const;
  const entry = useView(view);
  const retry = useRetryView(view);
  const inbox = useLastReady(entry);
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
        {inbox !== null ? <Tab tab={tab} inbox={inbox} actions={actions} />
          : entry.status === 'error' ? (
            <EmptyState tone="error" icon="circle-alert" title="Couldn't load the Inbox" description={entry.message}
              action={<Button variant="primary" size="sm" icon="rotate-cw" onClick={retry}>Retry</Button>} />
          ) : <Loading />}
      </Page>
      {actions.undo !== null && (
        <UndoToast key={actions.undo.at} text={actions.undo.how === 'done' ? 'Marked done' : 'Snoozed until 9:00 AM tomorrow'}
          onUndo={actions.undoLast} onExpire={actions.expireUndo} className="fixed right-3 bottom-3 z-50" />
      )}
    </>
  );
}

function Loading() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading inbox" className="flex flex-col gap-3">
      {['w-1/2', 'w-1/3', 'w-3/5', 'w-2/5'].map((width) => <Skeleton key={width} className={cn('h-10', width)} />)}
    </div>
  );
}

const storageKey = (projectId: string): string => `relay.inbox.dealt.${projectId}`;

/** The items this device dealt with, kept in local storage; a full or blocked store only loses the list. */
function useDealt(projectId: string) {
  const [dealt, setDealt] = useState(() => parseDealt(localStorage.getItem(storageKey(projectId))));
  useEffect(() => {
    try {
      localStorage.setItem(storageKey(projectId), JSON.stringify(dealt));
    } catch (failure) {
      console.warn('Inbox: could not keep the Done list', failure);
    }
  }, [projectId, dealt]);
  const remember = useCallback((entry: Dealt) => setDealt((list) => rememberDealt(list, entry)), []);
  const forget = useCallback((item: InboxItem) => setDealt((list) => forgetDealt(list, item)), []);
  return { dealt, remember, forget };
}

/** Each thing the owner can do with an item. A refusal (it changed meanwhile) is shown, and nothing is recorded. */
function useInboxActions(projectId: string) {
  const socket = useTransport();
  const { dealt, remember, forget } = useDealt(projectId);
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<Dealt | null>(null);
  const expireUndo = useCallback(() => setUndo(null), []);
  const run = (call: Promise<unknown>, then?: () => void) => {
    setError(null);
    call.then(then, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const settle = (entry: Dealt) => {
    remember(entry);
    setUndo(entry);
  };
  const takeBack = (entry: Dealt) => {
    setUndo((current) => (current !== null && inboxKey(current.item) === inboxKey(entry.item) ? null : current));
    run(socket.call('chat.inbox', { op: entry.how === 'snoozed' ? 'unsnooze' : 'unarchive', ...inboxRefOf(entry.item) }, projectId), () => forget(entry.item));
  };
  return {
    projectId, dealt, error, undo, expireUndo, takeBack,
    undoLast: () => undo !== null && takeBack(undo),
    done(item: InboxItem) {
      run(socket.call('chat.inbox', { op: 'archive', ...inboxRefOf(item) }, projectId), () => settle({ item, how: 'done', at: Date.now() }));
    },
    snooze(item: InboxItem) {
      const at = Date.now();
      const until = tomorrow9am(at);
      run(socket.call('chat.inbox', { op: 'snooze', until, ...inboxRefOf(item) }, projectId), () => settle({ item, how: 'snoozed', at, until }));
    },
    markRead(item: InboxItem) {
      run(socket.call('chat.inbox', { op: 'markRead', read: item.readAt === null, ...inboxRefOf(item) }, projectId));
    },
    answered(item: InboxItem, answer: string) {
      remember({ item, how: 'answered', at: Date.now(), answer });
    },
  };
}

type Actions = ReturnType<typeof useInboxActions>;

function Tab({ tab, inbox, actions }: { readonly tab: InboxTab; readonly inbox: ProjectInbox; readonly actions: Actions }) {
  const standing = standingDealt(actions.dealt, inbox.items, Date.now());
  if (tab === 'done') return <Done entries={standing.filter((entry) => entry.how !== 'snoozed')} actions={actions} />;
  // A source not read to its end may still hold items, so an empty page of it is not "all caught up".
  const partial = inbox.more.length > 0;
  if (tab === 'activity') return <Activity items={inbox.items} partial={partial} actions={actions} />;
  const needs = needsOf(inbox.items);
  const snoozed = standing.filter((entry) => entry.how === 'snoozed');
  if (needs.length === 0 && snoozed.length === 0 && !partial) {
    return (
      <EmptyState icon="inbox" title="All caught up" description="Questions, approvals and finished work will show up here."
        action={<Button size="sm" onClick={() => navigate(projectHref(actions.projectId, 'work'))}>See work</Button>} />
    );
  }
  return (
    <div className="flex flex-col">
      {needs.length > 0 && <FlatList aria-label="Needs you">{needs.map((item) => <ItemRow key={inboxKey(item)} item={item} actions={actions} />)}</FlatList>}
      {partial && <More />}
      {snoozed.length > 0 && (
        <FlatGroup label="Snoozed" count={snoozed.length} icon="clock">
          <FlatList>
            {snoozed.map((entry) => (
              <DealtRow key={inboxKey(entry.item)} icon="clock" title={entry.item.title} note="Back at 9:00 AM tomorrow">
                <Button variant="ghost" size="sm" onClick={() => actions.takeBack(entry)}>Bring back now</Button>
              </DealtRow>
            ))}
          </FlatList>
        </FlatGroup>
      )}
    </div>
  );
}

const More = () => <p className="caption py-2 text-muted-foreground">Showing the newest items. Older ones appear as you clear these.</p>;

function Activity({ items, partial, actions }: { readonly items: readonly InboxItem[]; readonly partial: boolean; readonly actions: Actions }) {
  if (activityOf(items).length === 0 && !partial) return <EmptyState icon="inbox" title="No activity yet" description="Finished work and new replies will show up here." />;
  return (
    <div className="flex flex-col">
      {activitySections(items, Date.now()).map((section) => (
        <FlatGroup key={section.label} label={section.label}>
          <FlatList aria-label={section.label}>
            {section.entries.map((entry) => (entry.type === 'item'
              ? <ItemRow key={inboxKey(entry.item)} item={entry.item} actions={actions} />
              : <GroupRow key={entry.key} group={entry} actions={actions} />))}
          </FlatList>
        </FlatGroup>
      ))}
      {partial && <More />}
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
          <span className="min-w-0 flex-1 text-[13px] font-medium tabular-nums">{group.title}</span>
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
  if ('failure' in card) return <p role="alert" className="caption text-destructive">{card.failure}</p>;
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
        onResolved={(summary) => {
          setSent(summary);
          actions.answered(item, summary);
        }}
        answer={(answers) => socket.call('chat.send', { kind: 'answer', sessionId, answers: { ...answers }, cardIds: [question.id] }, projectId)}
        upload={upload}
      />
    </div>
  );
}

function Done({ entries, actions }: { readonly entries: readonly Dealt[]; readonly actions: Actions }) {
  if (entries.length === 0) return <EmptyState icon="inbox" title="Nothing done yet" description="Items you mark done or answer here will show up on this device." />;
  return (
    <FlatGroup label="Dealt with">
      <FlatList aria-label="Dealt with">
        {entries.map((entry) => (
          <DealtRow key={inboxKey(entry.item)} icon="circle-check" title={entry.item.title}
            note={`${entry.how === 'answered' ? `You answered: ${entry.answer ?? ''}` : 'Marked done'} · ${ago(entry.at)}`}>
            <Button variant="ghost" size="sm" onClick={() => navigate(inboxHref(actions.projectId, entry.item))}>Open</Button>
            {entry.how === 'done' && <Button variant="ghost" size="sm" onClick={() => actions.takeBack(entry)}>Move back</Button>}
          </DealtRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

function DealtRow({ icon, title, note, children }: { readonly icon: IconName; readonly title: string; readonly note: string; readonly children: ReactNode }) {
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
