import { type InboxCursor, type InboxItem, type RpcOutput, type RunId, type SessionId, type SliceId } from '@relay-v3/contract';
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useRightRailSlot } from '../layouts/header-slot';
import { navigate, projectHref, settingsOverlayHref, useLocation } from '../layouts/nav';
import { useLastReady, useRetryView, useView } from '../transport/react';
import { useMediaQuery, XL_UP } from '../ui/use-media-query';
import { ActiveWork, QueuedWork, useRailWork, type RailWork } from './LeadRailWork';
import { useInboxActions, type InboxActions } from './inbox-actions';
import { OlderItems } from './InboxOlder';
import { HighCount } from './relay/Badge';
import { InboxPanel, type InboxView } from './InboxPanel';
import type { InboxRowData } from './InboxRow';
import { projectPanel, titleOf } from './home/global-inbox-model';
import { messageTargetOf } from './inbox-model';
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

const LEAD_TABS = ['agents', 'inbox', 'terminal'] as const;
type LeadTab = (typeof LEAD_TABS)[number];
const PANEL_TITLES = { agents: 'Agents', inbox: 'Inbox', terminal: 'Terminal' } as const;

/**
 * The panel tab the address names (`?panel=`), null when it names none. Docked, that is Agents; below `xl` the sheet is
 * open exactly while one is named, so a link can open it.
 */
export function useLeadPanel(projectId: string) {
  const location = useLocation();
  const { params, settings } = location;
  const named = params.get('panel');
  const active = LEAD_TABS.find(tab => tab === named) ?? null;
  const go = (tab: LeadTab | null) => {
    if (tab === null && active === null) return;
    const next = new URLSearchParams(params);
    if (tab === null) next.delete('panel');
    else next.set('panel', tab);
    const href = settings
      ? settingsOverlayHref({ ...location, params: next }, settings.section, settings.tab)
      : projectHref(projectId, 'lead', Object.fromEntries(next));
    navigate(href, { replace: true });
  };
  return { tab: active, show: (tab: LeadTab) => go(tab), close: () => go(null) };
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
 * Agents, Inbox and Terminal, docked beside the chat from `xl` up.
 * Narrower screens mount nothing, so no live `workRail` subscription or timer runs for a rail nobody sees;
 * they open individual panels in `LeadActivity`.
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
const MIN_WIDTH = 400;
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

// Numeric equivalent of clamp(400px, 28vw, 440px) for Rail, drag origins and aria-valuenow.
const defaultWidth = () => Math.min(440, Math.max(400, Math.round(window.innerWidth * 0.28)));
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

/** Below `xl`: each header shortcut opens its own panel. Closed, it subscribes to nothing. */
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
  // Inbox navigates first. Close against the new location so we keep any Settings overlay.
  const [navigated, setNavigated] = useState(false);
  useLayoutEffect(() => {
    if (!navigated) return;
    setNavigated(false);
    onOpenChange(false);
  }, [navigated, onOpenChange]);
  const view = useRailView({
    ...rail, onOpenMessage: closeThen(onOpenMessage), onOpenAgent: closeThen(onOpenAgent), onOpenSlice: closeThen(onOpenSlice),
    onViewCode: closeThen(onViewCode), onOpenPlaybook: closeThen(onOpenPlaybook),
  }, () => setNavigated(true));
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
      title={view.title}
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
  const host = useView(GLOBAL_INBOX_VIEW);
  const inbox = entry.status === 'ready' ? entry.value : null;
  const global = useLastReady(host);
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find(each => each.projectId === projectId);
  const label = useMemo(() => ({
    project: project ? titleOf(project) : projectId, iconUrl: project?.iconUrl ?? null,
  }), [project, projectId]);
  const panel = useMemo(() => projectPanel(projectId, inbox, global, label), [projectId, inbox, global, label]);
  const failed = entry.status === 'error' ? entry : host.status === 'error' ? host : null;
  const retry = useRetryView(failed === host ? GLOBAL_INBOX_VIEW : view);
  return { inbox, panel, label, high: panel.high, error: failed?.message ?? null, retry };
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
  readonly inbox: ReactNode;
  readonly projectId: string;
  readonly runningAgents: readonly RunningAgent[];
  readonly onPick: (tab: LeadTab) => void;
}

/** Below `xl`, in the header: one button for each panel. */
export function LeadShortcuts({ inbox, projectId, runningAgents, onPick }: LeadShortcutsProps) {
  const { activeCount } = useRailFacts(projectId, runningAgents);
  return (
    <>
      <Button variant="toolbar" icon="bot" title={PANEL_TITLES.agents} aria-label={`Agents, ${activeCount} running`} onClick={() => onPick('agents')}>
        <span className="rounded-full bg-info/15 px-1.5 text-xs text-info tabular-nums">{activeCount}</span>
      </Button>
      {inbox ?? <ProjectInboxShortcut projectId={projectId} onPick={onPick} />}
      <IconButton variant="toolbar" icon="terminal" label={PANEL_TITLES.terminal} onClick={() => onPick('terminal')} />
    </>
  );
}

function ProjectInboxShortcut({ projectId, onPick }: Pick<LeadShortcutsProps, 'projectId' | 'onPick'>) {
  const { high } = useRailInbox(projectId);
  return (
    <Button variant="toolbar" icon="inbox" title={PANEL_TITLES.inbox} aria-label={high ? `Inbox, ${high} high priority` : 'Inbox'} onClick={() => onPick('inbox')}>
      <HighCount count={high} />
    </Button>
  );
}

/** The selected panel, its sheet title and the docked rail's tabs. */
function useRailView(props: LeadRailProps, onNavigate?: () => void) {
  const facts = useRailFacts(props.projectId, props.runningAgents);
  const inbox = useRailInbox(props.projectId);
  const actions = useInboxActions(onNavigate);
  const panel = useLeadPanel(props.projectId);
  const tab = panel.tab ?? 'agents';
  return {
    title: PANEL_TITLES[tab],
    header: <SegmentedControl block aria-label="Inspector" size="slim" value={tab} onValueChange={(next) => panel.show(next as LeadTab)} items={[
      { value: 'agents', label: <><Icon name="bot" />{PANEL_TITLES.agents}<RunningCount count={facts.activeCount} /></> },
      { value: 'inbox', label: <><Icon name="inbox" />{PANEL_TITLES.inbox}<HighCount count={inbox.high} /></> },
      { value: 'terminal', label: <><Icon name="terminal" />{PANEL_TITLES.terminal}</> },
    ]} />,
    panel: tab === 'terminal' ? (
      <Suspense fallback={<Skeleton className="flex-1" />}>
        <LeadTerminal key={props.projectId} projectId={props.projectId} />
      </Suspense>
    ) : tab === 'agents' ? <Agents {...props} facts={facts} /> : <Inbox {...props} state={inbox} actions={actions} />,
  };
}

const olderCursors = (more: readonly InboxCursor[], view: InboxView): readonly InboxCursor[] =>
  more.filter(({ source }) => (source === 'snoozed') === (view === 'snoozed'));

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

function Inbox({ projectId, leadChats, onOpenMessage, onOpenPlaybook, state: { inbox, panel, label, error, retry }, actions }: InboxTabProps) {
  const jumpOf = ({ item }: InboxRowData) => {
    const target = messageTargetOf(item);
    if (target === null || !leadChats.some((chat) => chat.sessionId === target.sessionId)) return undefined;
    return () => onOpenMessage(target.sessionId, target.ordinal);
  };
  const shown = withPlaybooks(actions, onOpenPlaybook);
  const older = (view: InboxView) => <OlderItems projectId={projectId} label={label} cursors={olderCursors(inbox?.more ?? [], view)} actions={shown} jumpOf={jumpOf} />;
  return (
    <div className="flex min-h-full flex-1 flex-col p-1">
      <InboxPanel rows={panel.rows} snoozed={panel.snoozed} uncarried={panel.uncarried} actions={shown} loading={inbox === null} error={error} onRetry={retry} older={older} jumpOf={jumpOf} />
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
        <EmptyState size="page" icon="bot" title="All quiet"
          description="Active slices, playbooks, and agents appear here while they run."
          action={<Button size="sm" variant="outline" iconRight="arrow-right" onClick={onOpenWork}>Open Work</Button>} />
      ))}
    </>
  );
}
