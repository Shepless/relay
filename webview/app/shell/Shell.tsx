import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MemoryRouter, useInRouterContext } from 'react-router';
import type { Bridge, HostResult } from '../bridge';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import type { AddingAction } from '../../../src/shared/contracts/adding';
import type { GitCommit } from '../../../src/shared/contracts/git';
import { addingShown } from '../../../src/shared/adding';
import { agentsAsking, chatsAtWork, needsOf } from '../../../src/shared/needs';
import { useView, useWantModels } from '../views';
import { useHealth } from '../cockpit/Health';
import { usePlan } from '../cockpit/Plan';
import { useSetup } from '../cockpit/Setup';
import { CommandBar } from '../next/CommandBar';
import { useGit } from '../next/GitPanel';
import { SubsList } from '../next/SubsDrawer';
import { AgentList, TopicList } from './Sections';
import { useTeam } from '../team/TeamTab';
import { ClockProvider } from '../ui';
import { Spinner } from '../kit';
import { hostCapabilities } from '../hostCapabilities';
import { initialsOf, projectsApi } from '../projects';
import { Num } from './Slices';
import { ProjectSwitch } from './ProjectSwitch';
import { PreviewSwitcher } from './PreviewSwitcher';
import { chatRows, entriesOf } from './model';
import { isProjectRoute, titleForRoute, urlForRoute } from './routes';
import { CANVASED, EVERY_PROJECT, GLOBAL_SECTIONS, HOME_ACROSS, LISTED, NARROW_PX, PROJECT_SECTIONS, SECTIONS, SHOWS_MODELS, SIDE_PX, routeFromOpen, type Section } from './shellSections';
import { ICONS, RailButton } from './shellIcons';
import { useWidth } from './shellStorage';
import { inApp, updateApi, useUpdate } from './useUpdate';
import { ShellEscGuard, Toast, commandsOf, moveOutcome, toastMs } from './shellParts';
import { crumbOf, pageDepth, useRouteCanon, useShellKeys, useShellRoute } from './useShellRoute';
import { commitOwnerOf, useDeviceEffects, useShellActs, useShellInside } from './useShellActs';
import { centreOf, mobileShellOf } from './shellSectionsView';
import { mobileSheetsOf, overlaysOf, sideColumnOf, type ShellView } from './shellDrawers';
import type { ReactNode } from 'react';
export { CANVASED, EVERY_PROJECT, GLOBAL_SECTIONS, HOME_ACROSS, LISTED, NARROW_PX, PROJECT_SECTIONS, SECTIONS, SHOWS_MODELS, SIDE_PX, routeFromOpen, type Section };
export { commandsOf, moveOutcome, toastMs };

/** Relay: the rail and the list of a section, the one thing being looked at, and its context. It fills the window, or sits beside the code. */
export { initialsOf };

interface RootProps {
  bridge: Bridge;
  popped?: boolean;
  /** Relay's own version, shown small at the foot of the rail. */
  version?: string;
  /** Where it opens ("product/how"), in development. */
  open?: string;
  /** The Relay app: the project shown (its id), and whether every project is shown together (A.12). */
  projectId?: string;
  everyProject?: boolean;
}

/** Relay's window, under the one clock its pages read the time from (so a tick draws those pages, not the window). */
export function RelayRoot(props: RootProps) {
  const inRouter = useInRouterContext();
  const content = (
    <ClockProvider>
      <Root {...props} />
    </ClockProvider>
  );
  if (inRouter) {
    return content;
  }
  const initial = urlForRoute(routeFromOpen(props.open, props.projectId, props.everyProject));
  return <MemoryRouter initialEntries={[initial]}>{content}</MemoryRouter>;
}

function Root({ bridge, version, open: opensAt, projectId, everyProject }: RootProps) {
  const every = everyProject === true;
  const isInApp = inApp();
  const update = useUpdate();
  const r = useShellRoute(every, projectId);
  const { route, location, projects, activeProjectId, inAllMode, activeSection, railWide, stripOpen, setMobileSheet, setRemoving, setEarlier, navigateToRoute, navigateToSection, openDrawer, switchTo } = r;
  const isProject = isProjectRoute(route);

  const [commanding, setCommanding] = useState(false);
  const [reading, setReading] = useState(false);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  const [graph, setGraph] = useState<GitCommit[]>([]);
  const width = useWidth();
  const narrow = width < NARROW_PX;

  // Views watched for the active route/project
  const hasProjectStream = Boolean(activeProjectId) && !inAllMode;
  const dashboard = useView<RuntimeResult<'dashboard.get'>>(bridge, 'dashboard');
  const rawProposals = useView<RuntimeResult<'proposals.list'>>(bridge, 'proposals');
  const proposals = rawProposals ?? [];
  const sessions = useView<RuntimeResult<'sessions.list'>>(bridge, 'sessions');
  const projectChat = useView<HostResult<'host.project.chat'>>(bridge, hasProjectStream ? 'projectChat' : 'none');
  const ownChat = useRef<string | undefined>(undefined);
  ownChat.current = projectChat?.sessionId ?? undefined;
  const subs = useView<HostResult<'host.subs.get'>>(bridge, route.kind === 'subscriptions' ? 'subs' : 'none');
  useWantModels(bridge, SHOWS_MODELS.includes(activeSection));
  const knowledge = useView<HostResult<'host.knowledge.get'>>(bridge, isProject && route.section === 'knowledge' ? 'knowledge' : 'none');
  const plan = usePlan(bridge);
  const adding = useView<HostResult<'host.adding.get'>>(bridge, hasProjectStream ? 'adding' : 'none');
  const [leftAdding, setLeftAdding] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const caps = hostCapabilities();
  useEffect(() => projectsApi()?.onAddRequested?.(() => setAddModalOpen(true)), []);
  useEffect(() => {
    if (r.removing && projects && !projects.projects.some((row) => row.id === r.removing)) {
      setRemoving(null);
    }
  }, [r.removing, projects]);
  useDeviceEffects(caps, projects?.projects.reduce((sum, p) => sum + (p.needs ?? 0), 0) ?? 0, r.setKeyboardOpen);

  const openServerLogs = useCallback(() => {
    navigateToRoute({ kind: 'globalSettings', tab: 'logs' });
  }, [navigateToRoute]);
  const addingAct = useCallback((action: AddingAction, input?: { start?: string; stop?: string; url?: string; command?: string }) => bridge.host('host.adding.act', { action, ...input }).then((answer) => (r.feedback.tell(answer), answer)), [bridge]);
  const setup = useSetup(bridge, (isProject && route.section === 'settings') || !isInApp);
  const currentProjectRow = projects?.projects.find((row) => row.id === activeProjectId);
  const projectRoot = setup.setup?.root ?? currentProjectRow?.root;
  /** The project this window shows, by its name or folder's name. */
  const projectName = currentProjectRow?.name ?? (projectRoot ? projectRoot.split(/[\\/]/).filter(Boolean).pop() : undefined);
  const health = useHealth(bridge, route.kind === 'globalSettings');
  const team = useTeam(bridge, route.kind === 'agents');
  const git = useGit(bridge, isProject && route.section === 'git');

  // Sync document.title with the active React Router route and drawer
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = titleForRoute(route, { projectName });
    }
  }, [route, projectName]);

  // Ensure at most one SlideOver drawer is open at a time
  const openEarlier = () => {
    setRemoving(null);
    openDrawer({ kind: 'earlier' });
  };
  const openRemoving = (id: string) => {
    setEarlier(false);
    openDrawer({ kind: 'remove', ...(id && id !== activeProjectId ? { projectId: id } : {}) });
  };

  // Close non-URL drawers and sheets on route changes
  useEffect(() => {
    setEarlier(false);
    setMobileSheet(null);
  }, [location.pathname, location.search]);

  // A file an agent showed while the owner was elsewhere
  const [shownIn, setShownIn] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ path: string; sessionId?: string } | null>(null);
  const onChat = useRef<string | undefined>(undefined);

  const planned = useMemo(() => entriesOf(plan.plan), [plan.plan]);
  const agents = team?.agents ?? [];
  const topics = knowledge?.topics ?? [];
  const needs = useMemo(() => needsOf(plan.plan, dashboard), [plan.plan, dashboard]);
  const chats = useMemo(() => chatRows(sessions ?? [], planned, dashboard, needs), [sessions, planned, dashboard, needs]);
  useShellKeys(projects, switchTo, setCommanding, caps.usesBrowserFileUpload);

  const d = { plan, setup, health, git, dashboard, proposals, planned, needs, chats, ownChat, onChat, shownIn, setShownIn, setNotice, setReading, projectRoot };
  const a = useShellActs(bridge, r, d);
  useRouteCanon(r, { every, opensAt, ownChat, plan: plan.plan, dashboard, others: a.others, sessions, knowledge, topics, rawProposals, runningView: a.running.view, team, agents, subs, entryOf: a.entryOf, projectActions: a.projectActions, keptSentNeeds: a.keptSentNeeds });
  const ins = useShellInside(bridge, r, d, a);

  const hasList = LISTED.includes(activeSection);
  // Selected item in list-based sections (explicit route or desktop default first item)
  const sortedSubs = useMemo(() => [...(subs ?? [])].sort((x, y) => Math.max(-1, ...y.limits.map((row) => row.usedPercent)) - Math.max(-1, ...x.limits.map((row) => row.usedPercent))), [subs]);
  const selectedSubName = route.kind === 'subscriptions' && route.subscriptions.view === 'sub' ? route.subscriptions.name : sortedSubs[0]?.name;
  const selectedAgentName = route.kind === 'agents' && (route.agents.view === 'agent' || route.agents.view === 'edit' || route.agents.view === 'map') ? route.agents.name : agents[0]?.name;
  const selectedTopicName = isProject && route.section === 'knowledge' ? (route.knowledge.view === 'topic' || route.knowledge.view === 'topicEdit' ? route.knowledge.name : route.knowledge.view === 'suggestions' ? '' : proposals.length ? '' : topics[0]?.name) : undefined;
  const selectedCommit = isProject && route.section === 'git' ? route.sha : undefined;

  const showAdding = !inAllMode && isProject && route.section === 'lead' && addingShown(adding, leftAdding);
  useEffect(() => {
    if (adding?.stage === 'proving' && (!isProject || route.section !== 'lead')) {
      setLeftAdding(true);
    }
  }, [isProject, route.kind === 'project' ? route.section : route.kind, adding?.stage]);

  // Canvased routes: AllHome, Lead, Roadmap, Board; SlideOver drawer opens over any route when ?slice=, ?need=, ?commit= (or legacy /git/:sha) is set
  const canvased = route.kind === 'all' || (isProject && CANVASED.includes(activeSection) && !pageDepth(route).isOver);
  const drawer = route.drawer;
  const panelOf = drawer && drawer.kind !== 'file' && drawer.kind !== 'earlier' && drawer.kind !== 'remove' && drawer.kind !== 'add' && !(drawer.kind === 'need' && (route.kind === 'all' || Boolean(a.matchedNeedQuestion))) ? drawer : undefined;
  const effectivePanel = panelOf ?? (selectedCommit ? ({ kind: 'commit', hash: selectedCommit } as const) : undefined);

  const fills = (canvased && !showAdding) || (hasList && !narrow) || (isProject && route.section === 'chat') || (isProject && route.section === 'terminal') || (route.kind === 'agents' && route.agents.view === 'map') || route.kind === 'efficiency';
  const centreClass = `rl-centre${fills ? ' rl-centre-fill' : ''}${showAdding ? ' add-centre' : ''}`;
  const said = r.feedback.said ?? plan.said ?? setup.said;
  const toast = <Toast said={said} others={[r.feedback.said, plan.said, setup.said]} onClose={r.feedback.clear} />;
  const setFull = (full: boolean) => void bridge.host('host.window.full', { full }).then((answer) => r.feedback.tell(answer));

  const commands = useMemo(
    () => commandsOf({ entries: inAllMode ? [] : a.entries, milestones: inAllMode ? [] : (plan.plan?.milestones ?? []), chats: inAllMode ? [] : chats, projectId: activeProjectId, go: navigateToRoute, full: narrow ? () => setFull(true) : () => setFull(false), narrow, inApp: isInApp, sections: inAllMode ? EVERY_PROJECT : undefined }),
    [inAllMode, a.entries, plan.plan, chats, activeProjectId, navigateToRoute, narrow, isInApp],
  );

  const v: ShellView = {
    ...r, ...d, ...a, ...ins, bridge, isInApp, narrow, hasList, caps, projectName, currentProjectRow, projectChat, adding, addingAct, showAdding, knowledge, topics, team, agents, subs, reading, notice, setGraph,
    setCommanding, actionsSlot, titleSlot, setActionsSlot, setTitleSlot, addModalOpen, setAddModalOpen, openServerLogs, openEarlier, openRemoving, setFull, selectedSubName, selectedAgentName, selectedTopicName, panelOf, effectivePanel,
    commitOwner: (hash) => commitOwnerOf(hash, graph, plan.plan?.milestones ?? [], a, openDrawer, r.openMilestone),
  };
  const sideColumn = sideColumnOf(v);
  const bar = <CommandBar open={commanding} onClose={() => setCommanding(false)} commands={commands} />;
  const escGuard = <ShellEscGuard commanding={commanding} mobileSheet={r.mobileSheet} onCloseCommanding={() => setCommanding(false)} onCloseSheet={() => setMobileSheet(null)} />;
  const switcherProjects = projects ? { ...projects, shown: inAllMode ? 'all' : (activeProjectId ?? projects.shown) } : undefined;
  const headerNeedsCount = a.counts.slices ?? 0;
  const runningState = a.running.now.state;
  const runningTone = runningState === 'running' ? 'done' : runningState === 'starting' || runningState === 'stopping' ? 'work' : runningState === 'failed' ? 'bad' : 'quiet';
  const runningWord = runningState === 'running' ? 'Running' : runningState === 'starting' ? 'Starting' : runningState === 'stopping' ? 'Stopping' : runningState === 'failed' ? 'Could not start' : 'Not running';
  const canvasClass = `sf-canvas ${centreClass}${!stripOpen && isProject && route.section === 'lead' ? ' sf-strip-hidden' : ''}`;

  if (narrow) {
    return mobileShellOf(v, { escGuard, switcherProjects, runningTone, runningWord, canvasClass, centre: centreOf(v), list: listOf(v), sideColumn: sideColumn && !fills ? sideColumn : null, toast, headerNeedsCount, after: (<>{mobileSheetsOf(v)}{bar}{overlaysOf(v)}</>) });
  }

  const activeBuildsCount = inAllMode ? (projects?.projects ?? []).reduce((sum, row) => sum + (row.working ?? 0), 0) : a.entries.filter((entry) => entry.group === 'active').length + chatsAtWork(dashboard).length;
  const centre = centreOf(v);
  return (
    <div className={`rl sf-app${railWide ? ' sf-wide' : ''}`}>
      {escGuard}
      <nav className="sf-rail rl-rail" aria-label="Relay sections">
        <div className="sf-logo">
          <span className="sf-logo-m" aria-hidden="true">R</span>
          <span className="sf-rl">Relay</span>
        </div>
        <div className="rl-rail-group" data-rail-group="project">
          {inAllMode ? (
            <RailButton key="slices" sectionId="slices" icon="home" label={HOME_ACROSS} current={route.kind === 'all'} count={a.counts.slices} onClick={() => navigateToSection('slices')} />
          ) : (
            <>
              {PROJECT_SECTIONS.map(([id, label]) => (
                <RailButton key={id} sectionId={id} icon={id} label={label} current={isProject && (activeSection === id || (id === 'slices' && activeSection === 'needs'))} count={a.counts[id]} onClick={() => navigateToSection(id)} />
              ))}
            </>
          )}
        </div>
        <span className="k-grow" />
        <hr className="rl-rail-sep" aria-hidden="true" />
        {caps.hasServerStatus && railWide ? <PreviewSwitcher projectsVersion={projects?.projects.length ?? 0} /> : null}
        <div className="rl-rail-group" data-rail-group="global">
          <RailButton sectionId="agents" icon="agents" label="Agents" current={route.kind === 'agents'} onClick={() => navigateToSection('agents')} />
          <RailButton sectionId="usage" icon="usage" label="Subscriptions" current={route.kind === 'subscriptions'} counted={subs} onClick={() => navigateToSection('usage')} />
          {caps.hasHostTerminal && activeProjectId ? <RailButton sectionId="terminal" icon="terminal" label="Terminal" current={isProject && route.section === 'terminal'} onClick={() => navigateToSection('terminal')} /> : null}
          <RailButton sectionId="efficiency" icon="efficiency" label="Efficiency" current={route.kind === 'efficiency'} onClick={() => navigateToSection('efficiency')} />
          <RailButton sectionId="settings" icon="settings" label="Settings" current={route.kind === 'globalSettings'} count={a.counts.settings} onClick={() => navigateToSection('settings')} />
        </div>
        <button type="button" className="rl-rb sf-rail-toggle" aria-expanded={railWide} aria-label={railWide ? 'Collapse the menu' : 'Show names'} title={railWide ? 'Collapse the menu' : 'Show names'} onClick={r.toggleRailWide}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {ICONS.collapse}
          </svg>
          <span className="rl-rb-l">{railWide ? 'Collapse' : 'Show names'}</span>
        </button>
        {railWide && update?.waiting ? (
          <span className="rl-ver rl-update-wait" role="status">
            {update.waiting}
            {updateApi()?.now ? (
              <>
                {' · '}
                <button type="button" className="rl-update" title="Quit now and update: agents stop where they are and carry on after the restart." onClick={() => updateApi()?.now?.()}>
                  Update now
                </button>
              </>
            ) : null}
          </span>
        ) : railWide && update ? (
          <button type="button" className="rl-ver rl-update" title={`Relay ${update.version} is ready. Relay waits for its agents to finish the step they are on, restarts, and they carry on.`} onClick={() => updateApi()?.install()}>
            Update to {update.version}
          </button>
        ) : railWide && version ? (
          <span className="rl-ver" title={`Relay ${version}`}>
            {isInApp ? `Relay ${version}` : `v${version}`}
          </span>
        ) : null}
      </nav>
      <header className="sf-head">
        <div className="sf-hd-l">
          {switcherProjects?.projects.length ? (
            <ProjectSwitch now={switcherProjects} onSwitch={(to) => switchTo(to)} onAdd={() => projectsApi()?.add()} onRemove={openRemoving} onAddAgain={(root) => projectsApi()?.addAgain?.(root)} />
          ) : (
            <span className="k-pswitch-btn sf-proj" title={projectRoot ?? projectName ?? 'Relay'}>
              <span className="k-pmark k-pmark-sm" aria-hidden="true">
                {initialsOf(projectName ?? 'Relay')}
              </span>
              <b>{projectName ?? 'Relay'}</b>
            </span>
          )}
          <span className="sf-crumb">/ {crumbOf(route)}</span>
        </div>
        <button type="button" className="sf-cmdk-trig" onClick={() => setCommanding(true)} aria-label="Jump to a slice, page or chat">
          <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.search}</svg>
          <span>Jump to a slice, page or chat…</span>
          <kbd>⌘K</kbd>
        </button>
        <div className="sf-hd-r">
          {activeProjectId ? (
            <button type="button" className="sf-hd-ind" onClick={() => navigateToSection('product')} title={`App Preview · ${runningWord}`}>
              <span className={`sf-live sf-live-${runningTone}`} aria-hidden="true" />
              <span>Preview</span>
            </button>
          ) : null}
          <button type="button" className={`sf-hd-ind${headerNeedsCount > 0 ? ' sf-hd-needs' : ''}`} onClick={() => (activeProjectId ? navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'needs' }) : navigateToRoute({ kind: 'all' }))} title={`${headerNeedsCount} need you`}>
            <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.needs}</svg>
            <span>{headerNeedsCount}</span>
          </button>
          <button type="button" className={`sf-hd-ind${activeBuildsCount > 0 ? ' sf-hd-work' : ''}`} onClick={() => (activeProjectId ? navigateToSection('board') : navigateToRoute({ kind: 'all' }))} title={`${activeBuildsCount} being built`}>
            {activeBuildsCount > 0 ? <Spinner /> : <span className="sf-dot-idle" aria-hidden="true" />}
            <span>{activeBuildsCount}</span>
          </button>
          {isProject && route.section === 'lead' ? (
            <button type="button" className="sf-hd-ic" aria-pressed={stripOpen} aria-label={stripOpen ? 'Hide the context strip' : 'Show the context strip'} title={stripOpen ? 'Hide the context strip' : 'Show the context strip'} onClick={r.toggleStrip}>
              <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.collapse}</svg>
            </button>
          ) : null}
        </div>
      </header>
      <main className={canvasClass}>
        {hasList ? (
          <div className="sf-split">
            <nav className="sf-split-list" aria-label={activeSection}>
              {listOf(v)}
            </nav>
            <div className="sf-split-main">
              {centre}
              {sideColumn ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
            </div>
          </div>
        ) : (
          <>
            {centre}
            {sideColumn && !fills ? <aside className="rl-right rl-right-under">{sideColumn}</aside> : null}
          </>
        )}
      </main>
      {toast}
      {bar}
      {overlaysOf(v)}
    </div>
  );
}

/** The list beside the page in Subscriptions, Agents and Knowledge. */
function listOf(v: ShellView): ReactNode {
  const { route, bridge, narrow, activeSection, activeProjectId, navigateToRoute } = v;
  if (activeSection === 'usage') {
    return <SubsList subs={v.subs} selected={route.kind === 'subscriptions' && route.subscriptions.view === 'sub' ? route.subscriptions.name : !narrow ? v.selectedSubName : undefined} onPick={(name) => navigateToRoute({ kind: 'subscriptions', subscriptions: { view: 'sub', name } })} onAdd={() => void bridge.host('host.subs.add', {}).then((answer) => v.feedback.tell(answer))} reading={v.reading} />;
  }
  if (activeSection === 'agents') {
    return (
      <AgentList
        agents={v.team?.agents}
        catalog={v.team?.catalog ?? {}}
        dashboard={v.dashboard}
        asking={agentsAsking(v.needs)}
        selected={route.kind === 'agents' && route.agents.view === 'agent' ? route.agents.name : !narrow ? v.selectedAgentName : undefined}
        onPick={(name) => navigateToRoute({ kind: 'agents', agents: { view: 'agent', name } })}
        onNew={() => navigateToRoute({ kind: 'agents', agents: { view: 'new' } })}
        onMap={() => navigateToRoute({ kind: 'agents', agents: { view: 'map' } })}
      />
    );
  }
  if (activeSection !== 'knowledge' || !activeProjectId) {
    return null;
  }
  return (
    <TopicList
      topics={v.knowledge?.topics}
      selected={route.kind === 'project' && route.section === 'knowledge' && route.knowledge.view !== 'index' ? (route.knowledge.view === 'suggestions' ? '' : (route.knowledge as { name?: string }).name) : !narrow ? v.selectedTopicName : undefined}
      onPick={(name) => navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'knowledge', knowledge: name ? { view: 'topic', name } : { view: 'suggestions' } })}
      onNew={() => void bridge.host('host.knowledge.create', {}).then((answer) => answer.ok && answer.value.name && navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'knowledge', knowledge: { view: 'topicEdit', name: answer.value.name as string } }))}
      suggestions={v.proposals.length}
    />
  );
}

export { Num };
// (the shared actions live in ./acts; named here too for what already imports them from the shell)
export { milestoneRow } from './acts';
