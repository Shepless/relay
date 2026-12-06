import { lazy, Suspense, type ReactNode } from 'react';
import { Route, Routes } from 'react-router';
import { chatsAtWork } from '../../../src/shared/needs';
import { Button, IconButton } from '../Button';
import { ChatView } from '../chat/ChatView';
import { HelpersPillFor } from '../chat/HelpersPill';
import { subActions } from '../cockpit/Subscriptions';
import { EfficiencyPage } from '../efficiency/EfficiencyPage';
import { InsideRelay, PageTitle } from '../inside';
import { About, Hint, Spinner } from '../kit';
import { SubPage } from '../next/SubsDrawer';
import { initialsOf, projectsApi } from '../projects';
import { ProjectSwitch } from './ProjectSwitch';
import { ICONS } from './shellIcons';
import { AddingPage } from './Adding';
import { AllHome } from './AllHome';
import { ActionCards, sentKeyOf } from './Home';
import { ProductPage } from './Product';
import { ProjectPage } from './Project';
import { withoutDrawer } from './routes';
import { GitSection, GlobalSettingsSection, ProjectSettingsSection, Suggestions, topicStanding } from './Sections';
import { NoRoadmap, ProjectStoreBackupRestore, moveOutcome } from './shellParts';
import { centreDrawersOf, chainOf, insideOf, type ShellView } from './shellDrawers';
import { backFrom, pageDepth } from './useShellRoute';

const RunView = lazy(() => import(/* webpackChunkName: "run-view" */ '../board/RunView').then((m) => ({ default: m.RunView })));
const TopicEditor = lazy(() => import(/* webpackChunkName: "topic-editor" */ '../cockpit/TopicEditor').then((m) => ({ default: m.TopicEditor })));
const AgentEditor = lazy(() => import(/* webpackChunkName: "agent-editor" */ '../team/AgentEditor').then((m) => ({ default: m.AgentEditor })));
const TeamMap = lazy(() => import(/* webpackChunkName: "team-map" */ '../team/TeamMap').then((m) => ({ default: m.TeamMap })));
const RoadmapPage = lazy(() => import(/* webpackChunkName: "roadmap" */ '../roadmap/RoadmapPage').then((m) => ({ default: m.RoadmapPage })));
const HostTerminalPage = lazy(() => import(/* webpackChunkName: "host-terminal" */ './HostTerminal').then((m) => ({ default: m.HostTerminalPage })));

const loading = <p className="rl-muted rl-mid">Loading…</p>;

function leadPage(v: ShellView, pid: string): ReactNode {
  const { bridge, plan, adding, currentProjectRow, projectName, projectChat, running, route, openDrawer } = v;
  if (v.showAdding && adding) {
    return <AddingPage view={adding} baseline={plan.plan?.core?.baseline} act={v.addingAct} />;
  }
  if (!plan.plan) {
    return currentProjectRow && (!currentProjectRow.up || currentProjectRow.problem) ? (
      <div className="rl-starting">
        {currentProjectRow.problem ? (
          <>
            <b>{projectName ?? 'Project'} could not start</b>
            <p className="rl-muted">{currentProjectRow.problem}</p>
            {v.caps.hasServerStatus && pid ? <ProjectStoreBackupRestore projectId={pid} onDone={(msg, bad) => (bad ? v.feedback.fail(msg) : v.feedback.done(msg))} /> : null}
          </>
        ) : (
          <>
            <div className="k-line">
              <Spinner label="Starting" />
              <b>Setting up {projectName ?? 'project'}…</b>
            </div>
            <p className="rl-muted">{currentProjectRow.startingPhase || 'Starting project engine…'}</p>
          </>
        )}
        {v.caps.hasServerLogs ? <Button variant="link" onClick={v.openServerLogs}>View server logs</Button> : null}
      </div>
    ) : (
      <p className="rl-muted rl-mid">Loading…</p>
    );
  }
  return (
    <ProjectPage
      project={{ id: pid, name: projectName ?? 'Your project', root: v.projectRoot ?? undefined }}
      milestones={plan.plan.milestones}
      actions={v.projectActions}
      needKey={route.drawer?.kind === 'need' ? route.drawer.key : null}
      onOpenNeed={(key) => (key ? openDrawer({ kind: 'need', key }) : v.closeDrawer())}
      sentNeedKeys={v.keptSentNeeds}
      entries={v.entries}
      chats={chatsAtWork(v.dashboard)}
      product={running.view?.run ? { state: running.now.state, url: running.view.run.url, outside: running.now.state === 'running' && running.view.run.outside, goneAt: running.now.state === 'stopped' ? running.view.run.goneAt : undefined } : { state: running.now.state, url: null }}
      lead={projectChat?.agent ?? 'Lead'}
      conversation={
        projectChat?.sessionId ? (
          <div className="rl-chat">
            <ChatView key={projectChat.sessionId} bridge={bridge} sessionId={projectChat.sessionId} inside={v.inside} project projectId={pid} />
          </div>
        ) : (
          <p className="rl-muted rl-mid">{projectChat?.problem ?? 'Loading…'}</p>
        )
      }
      pill={projectChat?.sessionId ? <HelpersPillFor bridge={bridge} sessionId={projectChat.sessionId} onOpen={v.showChat} /> : null}
      narrow={v.narrow}
      onEarlier={v.openEarlier}
      onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' })}
      onChat={v.showChat}
      onMilestone={v.openMilestone}
      onRoadmap={() => v.navigateToRoute({ kind: 'project', projectId: pid, section: 'roadmap' })}
      onBoard={() => v.navigateToRoute({ kind: 'project', projectId: pid, section: 'board' })}
      onRun={() => v.navigateToRoute({ kind: 'project', projectId: pid, section: 'preview', preview: { page: 'overview' } })}
      empty={!plan.plan.hasRoadmap ? <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={v.showChat} /> : null}
    />
  );
}

function agentPage(v: ShellView): ReactNode {
  const { route, bridge } = v;
  if (route.kind !== 'agents') {
    return null;
  }
  const sub = route.agents;
  if (sub.view === 'new' || sub.view === 'edit') {
    return (
      <div className="rl-embed">
        <AgentEditor key={sub.view === 'new' ? 'new' : `edit:${sub.name}`} bridge={bridge} agentName={sub.view === 'new' ? undefined : sub.name} scope={undefined} />
      </div>
    );
  }
  if (sub.view === 'map') {
    return (
      <div className="rl-embed rl-embed-fill">
        <TeamMap bridge={bridge} agentName={sub.name} />
      </div>
    );
  }
  const agent = v.selectedAgentName ? v.agents.find((candidate) => candidate.name === v.selectedAgentName) : undefined;
  if (!agent) {
    return <p className="rl-muted rl-mid">{v.team ? 'No agents yet.' : 'Loading…'}</p>;
  }
  return (
    <div className="rl-embed">
      <AgentEditor key={`read:${agent.name}`} bridge={bridge} agentName={agent.name} scope={undefined} start="read" onChat={v.chatWith} />
    </div>
  );
}

function subPage(v: ShellView): ReactNode {
  const shownSub = v.selectedSubName ? v.subs?.find((candidate) => candidate.name === v.selectedSubName) : undefined;
  if (!shownSub) {
    return <p className="rl-muted rl-mid">{v.subs && !v.subs.length ? 'Add an AI tool to start.' : v.subs ? 'Pick a subscription.' : 'Loading…'}</p>;
  }
  return <SubPage sub={shownSub} reading={v.reading} actions={subActions(v.bridge, v.readUsage)} />;
}

function knowledgePage(v: ShellView, pid: string): ReactNode {
  const { route, bridge, proposals, topics } = v;
  if (route.kind !== 'project' || route.section !== 'knowledge') {
    return null;
  }
  const k = route.knowledge;
  if (k.view === 'topicEdit') {
    return (
      <div className="rl-embed">
        <TopicEditor key={`edit:${k.name}`} bridge={bridge} topicName={k.name} />
      </div>
    );
  }
  if (k.view === 'suggestions' || (k.view === 'index' && proposals.length > 0)) {
    return <Suggestions proposals={proposals} onResolve={(id, accept) => void bridge.request('proposals.resolve', { id, accept }).then((answer) => v.feedback.tell(answer))} />;
  }
  const topicName = k.view === 'topic' ? k.name : topics[0]?.name;
  const topic = topicName ? topics.find((candidate) => candidate.name === topicName) : undefined;
  if (!topic) {
    return <p className="rl-muted rl-mid">{v.knowledge ? 'No knowledge yet. A topic is what agents are told about a part of the project.' : 'Loading…'}</p>;
  }
  return (
    <div className="rl-embed">
      <TopicEditor key={`read:${pid}:${topic.name}`} bridge={bridge} topicName={topic.name} start="read" standing={((stands) => (stands.tone === 'work' ? undefined : { word: stands.why ? `${stands.word}: ${stands.why}` : stands.word, tone: stands.tone }))(topicStanding(topic))} used={topic.given} />
    </div>
  );
}

function projectPage(v: ShellView): ReactNode {
  const { route, bridge, plan, feedback, openDrawer, closeDrawer, navigateToRoute } = v;
  if (route.kind !== 'project') {
    return null;
  }
  const pid = route.projectId;
  switch (route.section) {
    case 'lead':
      return leadPage(v, pid);
    case 'needs': {
      const visibleActions = v.projectActions.filter((action) => !v.keptSentNeeds.includes(sentKeyOf(action)));
      return (
        <div className="sf-col">
          <PageTitle>Needs you</PageTitle>
          <About where={visibleActions.length ? `${visibleActions.length} thing${visibleActions.length === 1 ? '' : 's'} only you can decide` : 'Nothing needs you right now'} />
          <ActionCards actions={v.projectActions} projectId={pid} openKey={route.drawer?.kind === 'need' ? route.drawer.key : null} onOpenKey={(key) => (key ? openDrawer({ kind: 'need', key }) : closeDrawer())} sentKeys={v.keptSentNeeds} renderDrawer={false} />
          <Hint>Needs you holds only questions, releases, usage limits and failures Relay could not settle. Relay’s own suggestions stay in the conversation.</Hint>
        </div>
      );
    }
    case 'preview':
      return <ProductPage bridge={bridge} project={v.projectName ?? 'your project'} running={v.running} services={v.productServices ?? []} picked={route.preview} onPick={(chosen) => navigateToRoute({ kind: 'project', projectId: pid, section: 'preview', preview: chosen })} act={v.productAct} />;
    case 'roadmap':
    case 'board':
      if (!plan.plan) {
        return loading;
      }
      if (!plan.plan.milestones.length) {
        return (
          <div className="rl-canvas-empty">
            <NoRoadmap planning={plan.plan.planning} onPlan={plan.actions.planRoadmap} onChat={v.showChat} />
          </div>
        );
      }
      return (
        <RoadmapPage
          projectId={pid}
          tab={route.section}
          milestoneId={route.section === 'roadmap' ? route.milestone : undefined}
          milestones={plan.plan.milestones}
          entries={v.entries}
          selectedSlice={v.panelOf?.kind === 'slice' ? v.panelOf.specPath : undefined}
          actions={v.planActions}
          more={v.roadmap}
          board={{
            build: (specPath) => bridge.host('host.plan.buildWhenReady', { specPath }).then((answer) => (feedback.tell(answer, answer.ok && answer.value.queued ? 'Queued: it starts by itself as soon as it can.' : 'Building.'), moveOutcome(answer, answer.ok && answer.value.queued))),
            stop: (specPath) => bridge.host('host.plan.stop', { specPath }).then((answer) => (feedback.tell(answer, 'Stopped. Its work is kept; building it again carries on from there.'), moveOutcome(answer))),
            retry: (specPath) => bridge.host('host.plan.retry', { specPath }).then((answer) => (feedback.tell(answer, 'Trying again.'), moveOutcome(answer))),
            refuse: (why) => feedback.fail(why),
            open: (specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' }),
          }}
          onTab={(tab) => navigateToRoute({ kind: 'project', projectId: pid, section: tab })}
          onMilestone={(id) => navigateToRoute(id ? { kind: 'project', projectId: pid, section: 'roadmap', milestone: id } : { kind: 'project', projectId: pid, section: 'roadmap' })}
          onSlice={(specPath) => openDrawer({ kind: 'slice', specPath, tab: 'overview' })}
          bridge={bridge}
          projectRoot={v.projectRoot ?? undefined}
          decision={route.section === 'roadmap' && route.item?.kind === 'decision' ? route.item.n : undefined}
          // (never while one of Shell's drawers is open: two drawers are never shown at once)
          investigation={route.section === 'roadmap' && route.item?.kind === 'investigation' && !route.drawer ? route.item.n : undefined}
          onInvestigation={(id) => chainOf(v)({ kind: 'investigation', id })}
          onDecision={(id) => chainOf(v)({ kind: 'decision', id })}
        />
      );
    case 'knowledge':
      return knowledgePage(v, pid);
    case 'git': {
      const activeCommit = route.drawer?.kind === 'commit' ? route.drawer.hash : route.sha;
      return (
        <GitSection
          bridge={bridge}
          git={v.git}
          act={v.gitAct}
          selected={activeCommit}
          onPick={(hash) => {
            if (activeCommit === hash) {
              if (route.drawer?.kind === 'commit') {
                closeDrawer();
              } else {
                navigateToRoute({ kind: 'project', projectId: pid, section: 'git' });
              }
            } else if (route.sha) {
              navigateToRoute({ kind: 'project', projectId: pid, section: 'git', drawer: { kind: 'commit', hash } });
            } else {
              openDrawer({ kind: 'commit', hash });
            }
          }}
          onCommits={v.setGraph}
        />
      );
    }
    case 'chat':
      return (
        <div className="rl-chat">
          <ChatView key={route.sessionId} bridge={bridge} sessionId={route.sessionId === 'new' ? undefined : route.sessionId} inside={v.inside} projectId={pid} />
        </div>
      );
    case 'job':
      return (
        <div className="rl-embed">
          <RunView key={route.runId} bridge={bridge} runId={route.runId} />
        </div>
      );
    case 'settings':
      return <ProjectSettingsSection bridge={bridge} setup={v.setup.setup} core={plan.plan?.core} projectId={pid} activeTab={route.tab} onTabChange={(nextTab) => navigateToRoute({ kind: 'project', projectId: pid, section: 'settings', tab: nextTab })} onSetupFix={v.setup.fix} onSetupHide={v.setup.hide} onRemove={() => v.openRemoving(pid)} />;
    case 'terminal':
      return <HostTerminalPage />;
  }
}

/** The middle pane: its bar (Back, the page's name and actions), the page of the route, and the drawers over it. */
export function centreOf(v: ShellView): ReactNode {
  const { route, bridge, projects, navigateToRoute, navRef, narrow } = v;
  const { inListDetail, isOver } = pageDepth(route);
  const back = (label: string) => <IconButton icon="arrow-left" label={label} onClick={() => ((to) => to && navigateToRoute(to))(backFrom(route))} />;
  return (
    <InsideRelay.Provider value={insideOf(v, { actions: v.actionsSlot, title: v.titleSlot })}>
      <header className="k-pagebar">
        {isOver ? back('Back') : narrow && v.hasList && inListDetail ? back('Back to the list') : null}
        <div className="k-pagebar-title" ref={v.setTitleSlot} />
        <div className="k-pagebar-do" ref={v.setActionsSlot} />
      </header>
      <Suspense fallback={loading}>
        <Routes>
          <Route
            path="/all/*"
            element={
              <AllHome
                rows={projects?.projects ?? []}
                feedback={v.feedback}
                onOpen={(id, at) => v.switchTo(id, at)}
                onAdd={() => projectsApi()?.add()}
                needKey={route.kind === 'all' && route.drawer?.kind === 'need' ? route.drawer.key : null}
                onNeedKey={(key, opts) => (key ? v.openDrawer({ kind: 'need', key }) : navigateToRoute(withoutDrawer(navRef.current.route), opts?.replace ? { fallback: true } : undefined))}
                onInvalidNeed={projects ? () => navigateToRoute(withoutDrawer(navRef.current.route), { fallback: true }) : undefined}
              />
            }
          />
          <Route path="/agents/*" element={agentPage(v)} />
          <Route path="/subscriptions/*" element={subPage(v)} />
          <Route path="/efficiency/*" element={<EfficiencyPage route={route.kind === 'efficiency' ? route : { kind: 'efficiency', tab: 'trends', scope: 'all' }} projects={projects?.projects} bridge={bridge} onRoute={navigateToRoute} />} />
          <Route path="/settings/*" element={<GlobalSettingsSection bridge={bridge} health={v.health.report} activeTab={route.kind === 'globalSettings' ? route.tab : 'general'} onTabChange={(nextTab) => navigateToRoute({ kind: 'globalSettings', tab: nextTab })} onCopyHealth={v.health.copy} onClearHealth={v.health.clear} />} />
          <Route path="/p/:projectId/*" element={projectPage(v)} />
          <Route path="*" element={null} />
        </Routes>
      </Suspense>
      {centreDrawersOf(v)}
    </InsideRelay.Provider>
  );
}

type MobileParts = Record<'escGuard' | 'centre' | 'list' | 'sideColumn' | 'toast' | 'after', ReactNode> & { switcherProjects: ShellView['projects']; runningTone: string; runningWord: string; canvasClass: string; headerNeedsCount: number };

/** The phone's frame: the project and Search above, the page, and the dock of Lead, Needs, Roadmap and More. */
export function mobileShellOf(v: ShellView, m: MobileParts): ReactNode {
  const { route, projects, activeProjectId, inAllMode, isProject, activeSection, mobileSheet, setMobileSheet, keyboardOpen, navigateToRoute, switchTo, projectName } = v;
  const { inListDetail } = pageDepth(route);
  const showCentre = !v.hasList || inListDetail;
  const firstProjectId = projects?.projects[0]?.id;
  const targetProjectId = activeProjectId ?? firstProjectId;
  const moreActive = mobileSheet === 'more' || (!mobileSheet && ['product', 'knowledge', 'git', 'projectSettings', 'agents', 'usage', 'settings', 'terminal'].includes(activeSection) && route.kind !== 'all');
  const leadActive = !mobileSheet && ((isProject && route.kind === 'project' && route.section === 'lead') || route.kind === 'all');
  const needsActive = !mobileSheet && route.kind === 'project' && route.section === 'needs';
  const planActive = !mobileSheet && route.kind === 'project' && (route.section === 'board' || route.section === 'roadmap');
  const dock = (label: string, icon: keyof typeof ICONS, current: boolean, onClick: () => void, badge?: ReactNode) => (
    <button type="button" className="sf-dk" aria-current={current ? 'page' : undefined} onClick={() => (setMobileSheet(null), onClick())}>
      <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS[icon]}</svg>
      <span>{label}</span>
      {badge}
    </button>
  );
  const toProject = (section: 'needs' | 'roadmap') => (targetProjectId ? navigateToRoute({ kind: 'project', projectId: targetProjectId, section }) : navigateToRoute({ kind: 'all' }));
  return (
    <div className={`rl rl-narrow sf-app sf-mobile${keyboardOpen ? ' sf-kb' : ''}`}>
      {m.escGuard}
      <header className="sf-head">
        <div className="sf-hd-l">
          {m.switcherProjects?.projects.length ? (
            <ProjectSwitch now={m.switcherProjects} onSwitch={(to) => switchTo(to)} onAdd={() => projectsApi()?.add()} onRemove={v.openRemoving} onAddAgain={(root) => projectsApi()?.addAgain?.(root)} onOpenSheet={() => setMobileSheet((s) => (s === 'switch' ? null : 'switch'))} />
          ) : (
            <button type="button" className="k-pswitch-btn sf-proj" onClick={() => setMobileSheet((s) => (s === 'switch' ? null : 'switch'))}>
              <span className="k-pmark k-pmark-sm" aria-hidden="true">
                {initialsOf(projectName ?? 'Relay')}
              </span>
              <b>{projectName ?? 'Relay'}</b>
            </button>
          )}
        </div>
        <div className="sf-hd-r">
          {targetProjectId ? (
            <button type="button" className="sf-hd-ic" aria-label="App Preview" title={`App Preview · ${m.runningWord}`} onClick={() => navigateToRoute({ kind: 'project', projectId: targetProjectId, section: 'preview', preview: { page: 'overview' } })}>
              <span className={`sf-live sf-live-${m.runningTone}`} aria-hidden="true" />
            </button>
          ) : null}
          <button type="button" className="sf-hd-ic" aria-label="Search" title="Jump to a slice, page or chat (⌘K)" onClick={() => v.setCommanding(true)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.search}</svg>
          </button>
        </div>
      </header>
      <main className={m.canvasClass}>
        {showCentre ? (
          <>
            {m.centre}
            {m.sideColumn ? <aside className="rl-right rl-right-under">{m.sideColumn}</aside> : null}
          </>
        ) : (
          <section className="sf-mobile-list" aria-label={activeSection}>
            {m.list}
          </section>
        )}
      </main>
      {m.toast}
      {!keyboardOpen ? (
        <nav className="sf-dock" aria-label="Relay mobile navigation">
          {dock('Lead', 'slices', leadActive, () => (inAllMode && firstProjectId ? switchTo(firstProjectId) : activeProjectId ? navigateToRoute({ kind: 'project', projectId: activeProjectId, section: 'lead' }) : navigateToRoute({ kind: 'all' })))}
          {dock('Needs', 'needs', needsActive, () => toProject('needs'), m.headerNeedsCount ? <span className="sf-bdg">{m.headerNeedsCount}</span> : null)}
          {dock('Roadmap', 'board', planActive, () => toProject('roadmap'))}
          <button type="button" className="sf-dk" aria-current={moreActive ? 'page' : undefined} aria-expanded={mobileSheet === 'more'} onClick={() => setMobileSheet((s) => (s === 'more' ? null : 'more'))}>
            <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS.dots}</svg>
            <span>More</span>
          </button>
        </nav>
      ) : null}
      {m.after}
    </div>
  );
}
