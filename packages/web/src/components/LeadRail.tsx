import { canDismiss, INBOX_ANSWERED_CAP, type InboxCursor, type InboxItem, type ProjectInbox, type RpcOutput, type RunId, type SessionId, type SliceId } from '@relay-v3/contract';
import { lazy, Suspense, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useRightRailSlot } from '../layouts/header-slot';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useRetryView, useView } from '../transport/react';
import { useMediaQuery, XL_UP } from '../ui/use-media-query';
import { ActiveWork, QueuedWork, useRailWork, type RailWork } from './LeadRailWork';
import { useInboxActions, type InboxActions } from './inbox-actions';
import { OlderItems } from './InboxOlder';
import { HighCount } from './relay/Badge';
import { InboxPanel, type InboxView } from './InboxPanel';
import type { InboxRowData } from './InboxRow';
import { projectFromHost } from './home/global-inbox-model';
import { byPriority, messageTargetOf } from './inbox-model';
import type { RunningAgent } from './lead-chat-state';
import { EmptyState } from './relay/Panel';
import { StatusDot } from './relay/Status';
import { Rail, Sheet } from './relay/Templates';
import { SegmentedControl } from './relay/SegmentedControl';
import { Button, IconButton } from './relay/Button';
import { Icon } from './relay/Icon';
import { Skeleton } from './relay/Extras';
import { ExitPresence } from '../ui/presence';

const LeadTerminal = lazy(() => import('./LeadTerminal'));

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];

const LEAD_TABS = ['inbox', 'agents', 'terminal'] as const;
type LeadTab = (typeof LEAD_TABS)[number];

/**
 * The panel tab the address names (`?panel=`), null when it names none. Docked, that is Inbox; below `xl` the sheet is
 * open exactly while one is named, so a link can open it.
 */
export function useLeadPanel(projectId: string) {
  const { params } = useLocation();
  const named = params.get('panel');
  const go = (tab: LeadTab | null) => {
    const next = new URLSearchParams(params);
    if (tab === null) next.delete('panel');
    else next.set('panel', tab);
    navigate(projectHref(projectId, 'lead', Object.fromEntries(next)), { replace: true });
  };
  return { tab: LEAD_TABS.find((tab) => tab === named) ?? null, show: (tab: LeadTab) => go(tab), close: () => go(null) };
}

interface LeadRailProps {
  readonly projectId: string;
  /** The active Lead chats: a card about a message in one of them goes to it. */
  readonly leadChats: readonly ChatSummary[];
  readonly runningAgents: readonly RunningAgent[];
  /** Goes to the message at `ordinal` of a Lead chat. */
  readonly onOpenMessage: (sessionId: SessionId, ordinal: number) => void;
  /** Opens an agent's transcript, read-only, in the screen's agent slide-over. */
  readonly onOpenAgent: (agent: RunningAgent) => void;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
  /** Opens that slide-over on the slice's changes. */
  readonly onViewCode: (sliceId: SliceId) => void;
  /** Opens a playbook run in the screen's live playbook slide-over. */
  readonly onOpenPlaybook: (runId: RunId) => void;
}

/**
 * Inbox, Agents and Terminal, docked beside the chat from `xl` up.
 * Narrower screens mount nothing, so no live `workRail` subscription or timer runs for a rail nobody sees;
 * they open the same tabs in `LeadActivity`.
 */
export function LeadRail(props: LeadRailProps) {
  if (!useMediaQuery(XL_UP)) return null;
  return <DockedRail {...props} />;
}

function DockedRail(props: LeadRailProps) {
  const view = useRailView(props);
  const slot = useRightRailSlot();
  const rail = <ResizableRail {...view} />;
  // In the shell the rail takes the full-height column beside the top bar; standalone it stays inline.
  return slot === null ? rail : createPortal(rail, slot);
}

const WIDTH_KEY = 'relay.leadRail.width';
const MIN_WIDTH = 340;
const MAX_WIDTH = 720;
const clampWidth = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));

function initialWidth() {
  try {
    const stored = localStorage.getItem(WIDTH_KEY);
    if (stored && /^\d+$/.test(stored) && Number.isSafeInteger(Number(stored))) return clampWidth(Number(stored));
  } catch {
    // Storage may be blocked by browser policy. Keep resizing available in memory.
  }
  return null;
}

// Numeric equivalent of clamp(340px, 28vw, 416px) for Rail, drag origins and aria-valuenow.
const defaultWidth = () => Math.min(416, Math.max(340, Math.round(window.innerWidth * 0.28)));
function watchWidth(update: () => void) {
  window.addEventListener('resize', update);
  return () => window.removeEventListener('resize', update);
}

function ResizableRail({ header, panel }: ReturnType<typeof useRailView>) {
  const [saved, setWidth] = useState(initialWidth);
  const [collapsed, setCollapsed] = useState(false);
  const responsive = useSyncExternalStore(watchWidth, defaultWidth);
  const width = saved ?? responsive;
  const drag = useRef<{ id: number; right: number; latest: number } | null>(null);
  const commit = (next: number | null) => {
    const value = next === null ? null : clampWidth(next);
    setWidth(value);
    try {
      if (value === null) localStorage.removeItem(WIDTH_KEY);
      else localStorage.setItem(WIDTH_KEY, String(value));
    } catch {
      // A denied write should not undo the user's resize.
    }
  };
  const finish = (event: PointerEvent) => {
    const capture = drag.current;
    if (!capture || capture.id !== event.pointerId) return;
    drag.current = null;
    // React can batch the last move with pointerup before the new width renders.
    commit(capture.latest);
  };
  const handle = (
    <div role="separator" tabIndex={0} aria-label="Lead panel width" aria-orientation="vertical"
      aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH} aria-valuenow={width} aria-valuetext={`${width} pixels`}
      className="group absolute inset-y-0 -left-[5px] z-10 flex w-[9px] cursor-col-resize touch-none select-none items-center justify-center focus-visible:outline-none"
      onDoubleClick={() => commit(null)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        commit(width + (event.key === 'ArrowLeft' ? 8 : -8));
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, right: width + event.clientX, latest: width };
      }}
      onPointerMove={(event) => {
        const capture = drag.current;
        if (!capture || capture.id !== event.pointerId) return;
        capture.latest = clampWidth(capture.right - event.clientX);
        setWidth(capture.latest);
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    >
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 w-px group-hover:bg-foreground/20 group-active:bg-foreground/20" />
      <span aria-hidden="true" className="pointer-events-none relative flex h-7 w-[7px] items-center justify-center rounded-full border border-edge bg-card group-focus-visible:ring-2 group-focus-visible:ring-primary">
        <span className="h-3 w-[1.5px] rounded-full bg-muted-foreground group-hover:bg-foreground group-active:bg-foreground group-focus-visible:bg-foreground" />
      </span>
    </div>
  );
  if (collapsed) return (
    <div className="p-2">
      <IconButton variant="toolbar" icon="panel-right" label="Show inspector" onClick={() => setCollapsed(false)} />
    </div>
  );
  const toolbar = (
    <div className="flex w-full min-w-0 items-center gap-2 px-2.5">
      <div className="flex min-w-0 flex-1 items-center [&_button]:gap-1 [&_button]:px-0.5">{header}</div>
      <IconButton variant="toolbar" size="sm" icon="panel-right" label="Collapse inspector" onClick={() => setCollapsed(true)} />
    </div>
  );
  return (
    <div className="flex min-h-0 shrink-0 bg-background">
      <Rail width="lead" side="right" resize={{ width, handle }} topBarAligned aria-label="Lead panel" header={toolbar}>
        {panel}
      </Rail>
    </div>
  );
}

interface LeadActivityProps extends LeadRailProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** Below `xl`: the rail's tabs in an inspector Sheet, opened by the header's shortcuts. Closed, it subscribes to nothing. */
export function LeadActivity({ open, ...props }: LeadActivityProps) {
  return <ExitPresence value={open || null}>{() => <OpenActivity {...props} />}</ExitPresence>;
}

function OpenActivity({ onOpenChange, onOpenMessage, onOpenAgent, onOpenSlice, onViewCode, onOpenPlaybook, ...rail }: Omit<LeadActivityProps, 'open'>) {
  const closeThen =
    <A extends unknown[]>(act: (...args: A) => void) =>
    (...args: A) => {
      onOpenChange(false);
      act(...args);
    };
  const view = useRailView({
    ...rail, onOpenMessage: closeThen(onOpenMessage), onOpenAgent: closeThen(onOpenAgent), onOpenSlice: closeThen(onOpenSlice),
    onViewCode: closeThen(onViewCode), onOpenPlaybook: closeThen(onOpenPlaybook),
  });
  return (
    <Sheet
      open
      onOpenChange={onOpenChange}
      onEscapeKeyDown={event => {
        // Radix listens on document capture, before xterm can handle the key.
        if (event.target instanceof HTMLTextAreaElement && event.target.matches('[data-relay-terminal-input]:enabled')) {
          event.preventDefault();
        }
      }}
      kind="inspector"
      title="Lead panel"
      below={<div className="px-4 pb-2">{view.header}</div>}
      className="bg-background md:w-rail-lead max-md:h-[88%]"
    >
      <div className="flex h-full min-h-full flex-1 flex-col gap-0.5 p-2">{view.panel}</div>
    </Sheet>
  );
}

/** The rail's facts: what runs and what is queued. */
function useRailFacts(projectId: string, agents: readonly RunningAgent[]) {
  const work = useRailWork(projectId);
  const { running, queued, playbooks, abTests, architecture, otherAgents } = useLiveWork(work, agents);
  const activeCount = running.length + playbooks.length + abTests.length + Number(architecture !== null) + otherAgents.length;
  return { loading: work === null, running, queued, playbooks, abTests, architecture, otherAgents, activeCount, liveCount: activeCount + queued.length };
}

const NONE: readonly never[] = [];

/** The live work, with the running agents that are not already a card (a playbook step, the Architecture review, an A/B trial). */
function useLiveWork(work: RailWork | null, agents: readonly RunningAgent[]) {
  // The chats view keeps each worker until its run closes, even after its own dispatch ends: only the running ones are live.
  const otherAgents = useMemo(() => agents.filter((agent) => agent.state === 'running' && !work?.shownSessions.has(agent.sessionId)), [agents, work]);
  return {
    running: work?.running ?? NONE, queued: work?.queued ?? NONE, playbooks: work?.playbooks ?? NONE,
    abTests: work?.abTests ?? NONE, architecture: work?.architecture ?? null, otherAgents,
  };
}

type RailFacts = ReturnType<typeof useRailFacts>;

const GLOBAL_INBOX_VIEW = { name: 'globalInbox' } as const;

/** The project's `inbox` view, what the host adds to it, and how many High items wait. */
function useRailInbox(projectId: string) {
  const view = { name: 'inbox', projectId } as const;
  const entry = useView(view);
  const inbox = useLastReady(entry);
  const global = useLastReady(useView(GLOBAL_INBOX_VIEW));
  const host = useMemo(() => (global === null ? null : projectFromHost(global, projectId)), [global, projectId]);
  // until the project has reported to the host, only its own count and the host's items are known
  const high = host?.high ?? (inbox?.counts.high ?? 0) + (host?.rows.filter(({ item }) => item.priority === 'high').length ?? 0);
  return { inbox, host, high, error: entry.status === 'error' ? entry.message : null, retry: useRetryView(view) };
}

function RunningCount({ count }: { readonly count: number }) {
  if (count === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
      <StatusDot tone="building" className="animate-pulse motion-reduce:animate-none" />
      {count}<span className="sr-only"> running</span>
    </span>
  );
}

interface LeadShortcutsProps {
  readonly projectId: string;
  readonly runningAgents: readonly RunningAgent[];
  readonly onPick: (tab: LeadTab) => void;
}

/** Below `xl`, in the header: one button for each of the sheet's tabs. */
export function LeadShortcuts({ projectId, runningAgents, onPick }: LeadShortcutsProps) {
  const { activeCount } = useRailFacts(projectId, runningAgents);
  const { high } = useRailInbox(projectId);
  return (
    <>
      <Button variant="toolbar" icon="inbox" title="Inbox" aria-label={high ? `Inbox, ${high} high priority` : 'Inbox'} onClick={() => onPick('inbox')}>
        <HighCount count={high} />
      </Button>
      <Button variant="toolbar" icon="users" title="Agents" aria-label={activeCount ? `Agents, ${activeCount} running` : 'Agents'} onClick={() => onPick('agents')}>
        <RunningCount count={activeCount} />
      </Button>
      <IconButton variant="toolbar" icon="terminal" label="Terminal" onClick={() => onPick('terminal')} />
    </>
  );
}

/** The tabs and the open tab's panel, shared by the docked rail and the sheet. */
function useRailView(props: LeadRailProps) {
  const facts = useRailFacts(props.projectId, props.runningAgents);
  const inbox = useRailInbox(props.projectId);
  const actions = useInboxActions();
  const panel = useLeadPanel(props.projectId);
  const tab = panel.tab ?? 'inbox';
  return {
    header: <SegmentedControl block aria-label="Inspector" size="slim" value={tab} onValueChange={(next) => panel.show(next as LeadTab)} items={[
      { value: 'inbox', label: <><Icon name="inbox" />Inbox<HighCount count={inbox.high} /></> },
      { value: 'agents', label: <><Icon name="users" />Agents<RunningCount count={facts.activeCount} /></> },
      { value: 'terminal', label: <><Icon name="terminal" />Terminal</> },
    ]} />,
    panel: tab === 'terminal' ? (
      <Suspense fallback={<Skeleton className="flex-1" />}>
        <LeadTerminal key={props.projectId} projectId={props.projectId} />
      </Suspense>
    ) : tab === 'agents' ? <Agents {...props} facts={facts} /> : <Inbox {...props} state={inbox} actions={actions} />,
  };
}

/** The sources that hold the older items of one of the panel's views. */
const olderCursors = (more: readonly InboxCursor[], view: InboxView): readonly InboxCursor[] =>
  more.filter(({ source }) => (source === 'snoozed' ? 'snoozed' : source === 'archived' ? 'done' : 'todo') === view);

/** `actions` with a playbook opened in its slide-over over Lead: its address is Lead's own, so going there would show nothing. */
function withPlaybooks(actions: InboxActions, onOpenPlaybook: LeadRailProps['onOpenPlaybook']): InboxActions {
  const opens = (item: InboxItem) => {
    if (item.kind !== 'playbook' || item.runId === undefined) return false;
    onOpenPlaybook(item.runId);
    return true;
  };
  return {
    ...actions,
    open: (target, item) => void (opens(item) || actions.open(target, item)),
    act: (target, item, button) => void (opens(item) || actions.act(target, item, button)),
  };
}

type RailInbox = ReturnType<typeof useRailInbox>;

interface InboxTabProps extends LeadRailProps {
  readonly state: RailInbox;
  readonly actions: InboxActions;
}

const NO_INBOX: Pick<ProjectInbox, 'items' | 'snoozed' | 'done'> = { items: [], snoozed: [], done: [] };
const NO_HOST: Pick<NonNullable<RailInbox['host']>, 'rows' | 'snoozed' | 'done'> = { rows: [], snoozed: [], done: [] };

/** The project's own items, then the host's that name it, as the panel lists them. */
function listsOf(projectId: string, inbox: RailInbox['inbox'], host: RailInbox['host']) {
  const { items, snoozed, done } = inbox ?? NO_INBOX;
  const added = host ?? NO_HOST;
  const own = <T extends object>(entry: T) => ({ projectId, ...entry });
  const hosted = <T extends object>(entry: T) => ({ ...entry, projectId, host: true });
  return {
    rows: [...items.map((item) => own({ item })), ...added.rows.map(({ item }) => hosted({ item }))],
    snoozed: [...snoozed.map(own), ...added.snoozed.map(({ item, until }) => hosted({ item, until }))],
    done: [...done.map(own), ...added.done.map(({ item, at, how }) => hosted({ item, at, how }))],
  };
}

/** The panel's exact totals: the project's own counts, from the same read as its rows, and the host's items beside them. */
function totalsOf(inbox: RailInbox['inbox'], host: RailInbox['host']) {
  if (inbox === null) return undefined;
  const hosted = byPriority((host ?? NO_HOST).rows, (row) => row.item);
  const { high, normal, low } = inbox.counts;
  return { high: high + hosted.high.length, normal: normal + hosted.normal.length, low: low + hosted.low.length };
}

/** Whether Done leaves out older items: archives have a further page, or the answered cards fill their share. */
const doneCapped = ({ more, done }: ProjectInbox): boolean =>
  more.some(({ source }) => source === 'archived') || done.filter(({ how }) => how === 'answered').length >= INBOX_ANSWERED_CAP;

function Inbox({ projectId, leadChats, onOpenMessage, onOpenPlaybook, state: { inbox, host, error, retry }, actions }: InboxTabProps) {
  const lists = useMemo(() => listsOf(projectId, inbox, host), [projectId, inbox, host]);
  const jumpOf = ({ item }: InboxRowData) => {
    const target = messageTargetOf(item);
    if (target === null || !leadChats.some((chat) => chat.sessionId === target.sessionId)) return undefined;
    return () => onOpenMessage(target.sessionId, target.ordinal);
  };
  const shown = withPlaybooks(actions, onOpenPlaybook);
  const older = (view: InboxView) => <OlderItems projectId={projectId} cursors={olderCursors(inbox?.more ?? [], view)} actions={shown} />;
  const clear = (priority: 'normal' | 'low') => {
    const hosted = (host ?? NO_HOST).rows.map(({ item }) => item).filter((item) => item.priority === priority && canDismiss(item));
    actions.clear(priority, inbox && inbox.counts[priority] > 0 ? [projectId] : [], hosted);
  };
  return (
    <div className="p-1">
      <InboxPanel {...lists} totals={totalsOf(inbox, host)} doneHasMore={inbox !== null && doneCapped(inbox)} onClearPriority={clear} actions={shown} loading={inbox === null} error={error} onRetry={retry} older={older} jumpOf={jumpOf} />
    </div>
  );
}

function Agents({ projectId, facts, onOpenAgent, onOpenSlice, onViewCode, onOpenPlaybook }: LeadRailProps & { facts: RailFacts }) {
  const onOpenWork = () => navigate(projectHref(projectId, 'work'));
  return (
    <>
      <div key={`${projectId}-${facts.loading}`} aria-label="Agents" role="region" className="flex shrink-0 flex-col px-1 tabular-nums empty:hidden">
        <ActiveWork running={facts.running} playbooks={facts.playbooks} agents={facts.otherAgents} architecture={facts.architecture} abTests={facts.abTests} projectId={projectId} ticking={facts.activeCount > 0}
          onOpenSlice={onOpenSlice} onViewCode={onViewCode} onOpenPlaybook={onOpenPlaybook} onOpenAgent={onOpenAgent} />
        <QueuedWork queued={facts.queued} onOpenSlice={onOpenSlice} />
      </div>
      {!facts.liveCount && (facts.loading ? <Skeleton className="h-20 w-full" /> : (
        <EmptyState size="page" icon="users" title="All quiet"
          description="Active slices, playbooks, and agents appear here while they run."
          action={<Button size="sm" variant="outline" iconRight="arrow-right" onClick={onOpenWork}>Open Work</Button>} />
      ))}
    </>
  );
}
