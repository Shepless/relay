import { describeSurface } from '../transport/error';
import { type InboxCursor, type InboxItem, type RpcOutput, type RunId, type SessionId, type SliceId } from '@relay-v3/contract';
import { lazy, Suspense, useMemo, useSyncExternalStore, type ReactNode } from 'react';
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
import { ResizableSidePane, Sheet } from './relay/Templates';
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
  /** Opens a playbook run in the screen's live playbook slide-over. */
  readonly onOpenPlaybook: (runId: RunId) => void;
}

/**
 * Agents and Terminal, docked beside the chat from `xl` up.
 * Narrower screens mount nothing, so no live `workRail` subscription or timer runs for a rail nobody sees;
 * they open individual panels in `LeadActivity`.
 */
export function LeadRail(props: LeadRailProps) {
  if (!useMediaQuery(XL_UP)) return null;
  return <DockedRail {...props} />;
}

function DockedRail(props: LeadRailProps) {
  const panel = useLeadPanel(props.projectId);
  const tab = panel.tab === 'terminal' ? 'terminal' : 'agents';
  const facts = useRailFacts(props.projectId, props.runningAgents);
  const header = (
    <SegmentedControl block aria-label="Inspector" size="slim" value={tab} onValueChange={(next) => panel.show(next as LeadTab)} items={[
      { value: 'agents', label: <><Icon name="bot" />{PANEL_TITLES.agents}<RunningCount count={facts.activeCount} /><span className="sr-only"> running</span></> },
      { value: 'terminal', label: <><Icon name="terminal" />{PANEL_TITLES.terminal}</> },
    ]} />
  );
  const slot = useRightRailSlot();
  const width = useSyncExternalStore(watchWidth, defaultWidth);
  const rail = (
    <ResizableSidePane storageKey="relay.leadRail.width" minWidth={400} maxWidth={720} defaultWidth={width}
      ariaLabel="Lead panel" collapseLabel="Collapse inspector" expandLabel="Show inspector"
      header={<div className="w-full [&_button]:gap-1 [&_button]:px-0.5">{header}</div>}>
      <div className="chat-scroll flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
        {tab === 'terminal' ? <Terminal projectId={props.projectId} /> : <Agents {...props} facts={facts} />}
      </div>
    </ResizableSidePane>
  );
  // In the shell the rail takes the full-height column beside the top bar; standalone it stays inline.
  return slot === null ? rail : createPortal(rail, slot);
}

// Numeric equivalent of clamp(400px, 28vw, 440px) for the unresized inspector.
const defaultWidth = () => Math.min(440, Math.max(400, Math.round(window.innerWidth * 0.28)));
function watchWidth(update: () => void) {
  window.addEventListener('resize', update);
  return () => window.removeEventListener('resize', update);
}

interface LeadActivityProps extends LeadRailProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** Header shortcuts and explicit project Inbox links open a sheet. */
export function LeadActivity({ open, ...props }: LeadActivityProps) {
  return <ExitPresence value={open || null}>{() => <OpenActivity {...props} />}</ExitPresence>;
}

function OpenActivity({ onOpenChange, onOpenMessage, onOpenAgent, onOpenSlice, onOpenPlaybook, ...rail }: Omit<LeadActivityProps, 'open'>) {
  const closeThen =
    <A extends unknown[]>(act: (...args: A) => void) =>
    (...args: A) => {
      onOpenChange(false);
      act(...args);
    };
  const tab = useLeadPanel(rail.projectId).tab ?? 'agents';
  const props = {
    ...rail, onOpenMessage: closeThen(onOpenMessage), onOpenAgent: closeThen(onOpenAgent), onOpenSlice: closeThen(onOpenSlice),
    onOpenPlaybook: closeThen(onOpenPlaybook),
  };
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
      title={PANEL_TITLES[tab]}
      className="bg-background md:w-rail-lead max-md:h-[88%]"
    >
      <div className="flex h-full min-h-full flex-1 flex-col gap-0.5 p-2">
        {tab === 'inbox' ? <Inbox {...props} onNavigate={() => onOpenChange(false)} />
          : tab === 'terminal' ? <Terminal projectId={rail.projectId} /> : <AgentSheet {...props} />}
      </div>
    </Sheet>
  );
}

/** The rail's facts: what runs and what is queued. */
function useRailFacts(projectId: string, agents: readonly RunningAgent[]) {
  const work = useRailWork(projectId);
  const { running, queued, queuedTotal, playbooks, abTests, architecture, otherAgents } = useLiveWork(work, agents);
  const activeCount = running.length + playbooks.length + abTests.length + Number(architecture !== null) + otherAgents.length;
  return { loading: work === null, running, queued, queuedTotal, playbooks, abTests, architecture, otherAgents, activeCount, liveCount: activeCount + queuedTotal };
}

/** What the rail shows until the `workRail` view arrives. */
const NO_WORK: RailWork = { owner: [], queued: [], queuedTotal: 0, running: [], playbooks: [], architecture: null, abTests: [], shownSessions: new Set() };

/** The live work, with the running agents that are not already a card (a playbook step, the Architecture review, an A/B trial). */
function useLiveWork(work: RailWork | null, agents: readonly RunningAgent[]) {
  // The chats view keeps each worker until its run closes, even after its own dispatch ends: only the running ones are live.
  const { running, queued, queuedTotal, playbooks, abTests, architecture, shownSessions } = work ?? NO_WORK;
  const otherAgents = useMemo(() => agents.filter((agent) => agent.state === 'running' && !shownSessions.has(agent.sessionId)), [agents, shownSessions]);
  return { running, queued, queuedTotal, playbooks, abTests, architecture, otherAgents };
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
  return { inbox, panel, label, high: panel.high, error: failed && describeSurface(failed.failure), retry };
}

function RunningCount({ count }: { readonly count: number }) {
  return <span className="rounded-full bg-info/15 px-1.5 text-xs text-info tabular-nums">{count}</span>;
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
      <Button variant="toolbar" size="sm" icon="bot" title={PANEL_TITLES.agents} aria-label={`Agents, ${activeCount} running`} onClick={() => onPick('agents')}>
        <RunningCount count={activeCount} />
      </Button>
      {inbox ?? <ProjectInboxShortcut projectId={projectId} onPick={onPick} />}
      <IconButton variant="toolbar" size="sm" icon="terminal" label={PANEL_TITLES.terminal} onClick={() => onPick('terminal')} />
    </>
  );
}

function ProjectInboxShortcut({ projectId, onPick }: Pick<LeadShortcutsProps, 'projectId' | 'onPick'>) {
  const { high } = useRailInbox(projectId);
  return (
    <Button variant="toolbar" size="sm" icon="inbox" title={PANEL_TITLES.inbox} aria-label={high ? `Inbox, ${high} high priority` : 'Inbox'} onClick={() => onPick('inbox')}>
      <HighCount count={high} />
    </Button>
  );
}

function AgentSheet(props: LeadRailProps) {
  const facts = useRailFacts(props.projectId, props.runningAgents);
  return <Agents {...props} facts={facts} />;
}

function Terminal({ projectId }: { projectId: string }) {
  return (
    <Suspense fallback={<Skeleton className="flex-1" />}>
      <LeadTerminal key={projectId} projectId={projectId} />
    </Suspense>
  );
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

function Inbox({ projectId, onOpenSlice, leadChats, onOpenMessage, onOpenPlaybook, onNavigate }: LeadRailProps & { onNavigate: () => void }) {
  const { inbox, panel, label, error, retry } = useRailInbox(projectId);
  const actions = useInboxActions(onNavigate, (_, sliceId) => onOpenSlice(sliceId));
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

function Agents({ projectId, facts, onOpenAgent, onOpenSlice, onOpenPlaybook }: LeadRailProps & { facts: RailFacts }) {
  const onOpenWork = () => navigate(projectHref(projectId, 'work'));
  return (
    <>
      <div key={`${projectId}-${facts.loading}`} aria-label="Agents" role="region" className="flex shrink-0 flex-col px-1 tabular-nums empty:hidden">
        <ActiveWork running={facts.running} playbooks={facts.playbooks} agents={facts.otherAgents} architecture={facts.architecture} abTests={facts.abTests} projectId={projectId} ticking={facts.activeCount > 0}
          onOpenSlice={onOpenSlice} onOpenPlaybook={onOpenPlaybook} onOpenAgent={onOpenAgent} />
        <QueuedWork queued={facts.queued} total={facts.queuedTotal} onOpenSlice={onOpenSlice} />
      </div>
      {!facts.liveCount && (facts.loading ? <Skeleton className="h-20 w-full" /> : (
        <EmptyState size="page" icon="bot" title="All quiet"
          description="Active slices, playbooks, and agents appear here while they run."
          action={<Button size="sm" variant="outline" iconRight="arrow-right" onClick={onOpenWork}>Open Work</Button>} />
      ))}
    </>
  );
}
