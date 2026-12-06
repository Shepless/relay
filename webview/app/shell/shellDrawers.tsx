import { lazy, Suspense, type ReactNode } from 'react';
import type { Bridge, HostResult } from '../bridge';
import type { GitCommit } from '../../../src/shared/contracts/git';
import type { AddingAction } from '../../../src/shared/contracts/adding';
import { Button } from '../Button';
import { InsideRelay, PageTitle } from '../inside';
import { PaneBar, SlideOver } from '../kit';
import type { HostCapabilities } from '../hostCapabilities';
import { bridgeTo, projectsApi, type ProjectRow } from '../projects';
import { chainRoute, type ChainTo } from '../roadmap/Chain';
import type { useTeam } from '../team/TeamTab';
import { ProjectMark, sentKeyOf } from './Home';
import { QuestionDrawer } from './Questions';
import { RemoveDrawer } from './Remove';
import { AgentSide, CommitSide, EarlierChats, FileModal } from './Sections';
import { ICONS } from './shellIcons';
import type { Section } from './shellSections';
import { NeedPage, SlicePage } from './Slices';
import { worksOn } from './model';
import { withDrawer, withoutDrawer, type DrawerRoute } from './routes';
import type { ShellActs, ShellData, ShellInside } from './useShellActs';
import type { ShellRoute } from './useShellRoute';

const AddProjectModal = lazy(() => import(/* webpackChunkName: "add-project-modal" */ './AddProjectModal').then((m) => ({ default: m.AddProjectModal })));

/** The drawer's name, by what it shows. */
const DETAIL_LABEL: Record<Exclude<DrawerRoute, { kind: 'file' | 'earlier' | 'remove' | 'add' }>['kind'], string> = { slice: 'Slice', need: 'Needs you', commit: 'Commit' };

/** What the shell's own component holds and its pages and drawers are drawn from. */
export interface ShellLocal {
  bridge: Bridge;
  isInApp: boolean;
  narrow: boolean;
  hasList: boolean;
  caps: HostCapabilities;
  projectName: string | undefined;
  currentProjectRow: ProjectRow | undefined;
  projectChat: HostResult<'host.project.chat'> | undefined;
  adding: HostResult<'host.adding.get'> | undefined;
  addingAct(action: AddingAction, input?: { start?: string; stop?: string; url?: string; command?: string }): Promise<unknown>;
  showAdding: boolean;
  knowledge: HostResult<'host.knowledge.get'> | undefined;
  topics: NonNullable<HostResult<'host.knowledge.get'>>['topics'];
  team: ReturnType<typeof useTeam>;
  agents: NonNullable<ReturnType<typeof useTeam>>['agents'];
  subs: HostResult<'host.subs.get'> | undefined;
  reading: boolean;
  notice: { path: string; sessionId?: string } | null;
  setGraph(commits: GitCommit[]): void;
  actionsSlot: HTMLElement | null;
  titleSlot: HTMLElement | null;
  setActionsSlot(slot: HTMLElement | null): void;
  setTitleSlot(slot: HTMLElement | null): void;
  addModalOpen: boolean;
  setAddModalOpen(open: boolean): void;
  openServerLogs(): void;
  openEarlier(): void;
  openRemoving(id: string): void;
  setFull(full: boolean): void;
  setCommanding(open: boolean): void;
  selectedSubName: string | undefined;
  selectedAgentName: string | undefined;
  selectedTopicName: string | undefined;
  panelOf: Exclude<DrawerRoute, { kind: 'file' | 'earlier' | 'remove' | 'add' }> | undefined;
  effectivePanel: Exclude<DrawerRoute, { kind: 'file' | 'earlier' | 'remove' | 'add' }> | undefined;
  commitOwner(hash: string): { label: string; open(): void } | undefined;
}
export type ShellView = ShellRoute & ShellData & ShellActs & ShellInside & ShellLocal;

/** What a page inside one of the shell's panes is given (InsideRelay). */
export const insideOf = (v: ShellView, slots: { actions: HTMLElement | null; title: HTMLElement | null }, agent = true) => ({
  actions: slots.actions,
  title: slots.title,
  openAgent: agent ? (name?: string) => v.navigateToRoute({ kind: 'agents', agents: name ? { view: 'edit', name } : { view: 'new' } }) : () => undefined,
  openFile: (path: string, from?: { cwd?: string; line?: number; sessionId?: string }) => v.openFileDrawer(path, from),
  openChat: v.showChat,
});

// (a link of a slice's chain, or a question's on the Roadmap: a decision or a question goes to its address on the
// Roadmap, which closes the drawer onto its milestone; a commit opens the commit drawer)
export const chainOf = (v: ShellView) => (to: ChainTo) => {
  const route = to.kind === 'commit' || !v.activeProjectId ? undefined : chainRoute(to.id, v.activeProjectId);
  if (to.kind === 'commit') {
    v.openDrawer({ kind: 'commit', hash: to.hash });
  } else if (route) {
    v.navigateToRoute(route);
  }
};

/** The column beside a chat (its slice) or an agent (what it is doing now). */
export function sideColumnOf(v: ShellView): ReactNode {
  const { route, chatSlice, narrow } = v;
  const agentShown = route.kind === 'agents' && v.selectedAgentName ? v.agents.find((candidate) => candidate.name === v.selectedAgentName) : undefined;
  const showAgentSide = route.kind === 'agents' && (route.agents.view === 'agent' || (route.agents.view === 'index' && !narrow)) && agentShown;
  const sideBody = chatSlice ? (
    <section>
      <Button variant="link" title="What happened to it, step by step, and who did what" onClick={() => v.openDrawer({ kind: 'slice', specPath: chatSlice.slice.specPath, tab: 'steps' })}>
        {chatSlice.slice.title}: its steps
      </Button>
    </section>
  ) : showAgentSide ? (
    <AgentSide working={worksOn(v.dashboard, agentShown.name)} />
  ) : null;
  return sideBody ? (
    <>
      <PaneBar title={chatSlice ? 'The slice it builds' : 'What it is doing now'} />
      {sideBody}
    </>
  ) : null;
}

/** Drawer body for URL-driven ?slice=..., ?need=..., ?commit=... (and legacy /git/:sha) SlideOver drawers. */
function drawerBodyOf(v: ShellView): ReactNode {
  const { bridge, effectivePanel: drawer, route } = v;
  if (!drawer) {
    return null;
  }
  if (drawer.kind === 'commit') {
    return (
      <>
        <PageTitle>Commit</PageTitle>
        <CommitSide bridge={bridge} hash={drawer.hash} owner={v.commitOwner(drawer.hash)} />
      </>
    );
  }
  if (drawer.kind === 'slice') {
    return v.drawerEntry ? (
      <SlicePage bridge={bridge} entry={v.drawerEntry} tab={drawer.tab} onTab={(tab) => v.navigateToRoute(withDrawer(route, { kind: 'slice', specPath: drawer.specPath, tab }))} act={v.sliceAct} history={v.drawerHistory} entries={v.entries} onSlice={(specPath) => v.openDrawer({ kind: 'slice', specPath, tab: 'overview' })} projectRoot={v.projectRoot ?? undefined} onChain={chainOf(v)} />
    ) : (
      <p className="rl-muted rl-mid">This slice is no longer in the plan.</p>
    );
  }
  const needRow = v.others.find((candidate) => candidate.key === drawer.key);
  return needRow ? <NeedPage bridge={bridge} row={needRow} /> : <p className="rl-muted rl-mid">This item no longer needs your attention.</p>;
}

/** The drawers over the middle pane: Earlier chats, removing a project, a question, and a slice, need or commit. */
export function centreDrawersOf(v: ShellView): ReactNode {
  const { route, panelOf, effectivePanel, matchedNeedAction, matchedNeedQuestion, narrow, closeDrawer, isProject } = v;
  // "Earlier chats" is a panel over the Lead page (or ?earlier=1 anywhere); a URL drawer takes its place
  const earlierOpen = route.drawer?.kind === 'earlier' || (v.earlier && isProject && route.kind === 'project' && route.section === 'lead' && !v.inAllMode && !panelOf);
  const removingId = route.drawer?.kind === 'remove' ? (route.drawer.projectId ?? v.activeProjectId ?? null) : v.removing;
  const closeEarlier = () => {
    v.setEarlier(false);
    if (route.drawer?.kind === 'earlier') {
      closeDrawer();
    }
  };
  const closeRemoving = () => {
    v.setRemoving(null);
    if (route.drawer?.kind === 'remove') {
      closeDrawer();
    }
  };
  return (
    <>
      {earlierOpen ? (
        <SlideOver key="earlier" label="Earlier chats" onClose={closeEarlier}>
          {(slots) => (
            <InsideRelay.Provider value={insideOf(v, slots)}>
              <PageTitle>Earlier chats</PageTitle>
              <EarlierChats rows={v.chats} onPick={(id) => (closeEarlier(), v.showChat(id))} old={v.old.length} onDeleteOld={v.deleteOld} />
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
      {removingId ? (
        <RemoveDrawer key={removingId} bridge={removingId === v.activeProjectId ? v.bridge : (bridgeTo(removingId) ?? v.bridge)} name={v.projects?.projects.find((row) => row.id === removingId)?.name ?? v.projectName ?? 'this project'} onClose={closeRemoving} onDone={(text) => (closeRemoving(), v.feedback.done(text))} />
      ) : null}
      {matchedNeedQuestion && matchedNeedAction ? (
        <QuestionDrawer
          key={matchedNeedAction.key}
          question={matchedNeedQuestion}
          projectId={v.activeProjectId}
          onClose={closeDrawer}
          onSent={() => {
            const sk = sentKeyOf(matchedNeedAction);
            v.setSentNeeds((was) => [...was.filter((k) => v.currentSentKeys.includes(k)), sk]);
            v.navigateToRoute(withoutDrawer(v.navRef.current.route), { fallback: true });
          }}
        />
      ) : null}
      {effectivePanel ? (
        <SlideOver
          key={effectivePanel.kind === 'slice' ? effectivePanel.specPath : effectivePanel.kind === 'commit' ? effectivePanel.hash : effectivePanel.key}
          label={DETAIL_LABEL[effectivePanel.kind]}
          auto={effectivePanel.kind === 'commit'}
          footActions={narrow}
          onClose={panelOf ? closeDrawer : () => (route.kind === 'project' && route.section === 'git' ? v.navigateToRoute({ kind: 'project', projectId: route.projectId, section: 'git' }) : closeDrawer())}
        >
          {(slots) => (
            <InsideRelay.Provider value={insideOf(v, { actions: narrow ? slots.foot : slots.actions, title: slots.title })}>
              <Suspense fallback={<p className="rl-muted rl-mid">Loading…</p>}>{drawerBodyOf(v)}</Suspense>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
    </>
  );
}

/** Over everything: a file an agent showed, the file viewer, and adding a project. */
export function overlaysOf(v: ShellView): ReactNode {
  const { notice, route, fileContext } = v;
  const noticeChat = notice?.sessionId ? v.chats.find((row) => row.id === notice.sessionId) : undefined;
  const fileDrawer = route.drawer?.kind === 'file' ? route.drawer : undefined;
  const fileCtx = fileDrawer ? fileContext[fileDrawer.path] : undefined;
  const addOpen = v.addModalOpen || route.drawer?.kind === 'add';
  const closeAdd = () => {
    v.setAddModalOpen(false);
    if (route.drawer?.kind === 'add') {
      v.closeDrawer();
    }
  };
  return (
    <>
      {notice ? (
        <div className="k-fnote" role="status">
          <span className="k-fnote-dot" aria-hidden="true" />
          <span>
            <b>
              {noticeChat?.agent ?? 'An agent'} showed you {notice.path.split(/[\\/]/).pop()}
            </b>
            {noticeChat ? <small>in “{noticeChat.title}”</small> : null}
          </span>
          <a
            href="#"
            onClick={(event) => {
              event.preventDefault();
              v.openFileDrawer(notice.path, { sessionId: notice.sessionId });
              v.setNotice(null);
              if (notice.sessionId) {
                v.setShownIn((was) => Object.fromEntries(Object.entries(was).filter(([id]) => id !== notice.sessionId)));
              }
            }}
          >
            Open
          </a>
          <button type="button" className="k-fnote-x" aria-label="Dismiss" onClick={() => v.setNotice(null)}>
            ✕
          </button>
        </div>
      ) : null}
      {fileDrawer ? (
        <FileModal key={`${fileDrawer.path}:${fileCtx?.at ?? 0}`} bridge={v.bridge} path={fileDrawer.path} cwd={fileCtx?.cwd} line={fileDrawer.line} sessionId={fileCtx?.sessionId} at={fileDrawer.tab} onTab={(nextTab) => v.navigateToRoute(withDrawer(v.navRef.current.route, { kind: 'file', path: fileDrawer.path, line: fileDrawer.line, tab: nextTab }))} entries={v.entries} onSlice={(specPath) => v.openDrawer({ kind: 'slice', specPath, tab: 'steps' })} onClose={v.closeDrawer} onFile={(path, from) => v.openFileDrawer(path, from)} />
      ) : null}
      {addOpen ? (
        <Suspense fallback={null}>
          <AddProjectModal
            onClose={closeAdd}
            onSelectFolder={(fullPath) => {
              closeAdd();
              projectsApi()?.addFolder?.(fullPath);
            }}
            onCloned={(url) => {
              closeAdd();
              if (url.startsWith('/p/')) {
                v.switchTo(decodeURIComponent(url.slice(3)));
              } else {
                window.location.assign(url);
              }
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

const chev = (
  <span className="sf-sheet-chev" aria-hidden="true">
    <svg viewBox="0 0 24 24">{ICONS.chev}</svg>
  </span>
);
const TILES: [Section, string][] = [['product', 'App Preview'], ['knowledge', 'Knowledge'], ['git', 'Git'], ['projectSettings', 'Project Settings']];
const RELAY_ROWS: [Section | 'all', string, keyof typeof ICONS][] = [['agents', 'Agents', 'agents'], ['usage', 'Subscriptions', 'usage'], ['terminal', 'Terminal', 'terminal'], ['efficiency', 'Efficiency', 'efficiency'], ['settings', 'Settings', 'settings'], ['all', 'All Projects', 'home']];

/** The phone's sheets: switching project, and More (this project's pages, then Relay's). */
export function mobileSheetsOf(v: ShellView): ReactNode {
  const { mobileSheet, setMobileSheet, projects, inAllMode, activeProjectId, currentProjectRow, switchTo } = v;
  const go = (to: Section | 'all') => (setMobileSheet(null), to === 'all' ? switchTo('all') : v.navigateToSection(to));
  return (
    <>
      {mobileSheet === 'switch' ? (
        <SlideOver key="sheet-switch" label="Switch project" auto sheet onClose={() => setMobileSheet(null)}>
          {(slots) => (
            <InsideRelay.Provider value={insideOf(v, slots, false)}>
              <PageTitle>Switch project</PageTitle>
              <div className="sf-sheet-rows">
                {(projects?.projects ?? []).map((row) => (
                  <button key={row.id} type="button" className="sf-sheet-row" aria-current={!inAllMode && activeProjectId === row.id ? 'true' : undefined} onClick={() => (setMobileSheet(null), switchTo(row.id))}>
                    <ProjectMark project={{ id: row.id, name: row.name, root: row.root }} size="lg" />
                    <span className="sf-sheet-t">
                      <b>{row.name}</b>
                      <span>{row.problem ? row.problem : !row.up ? row.startingPhase || 'Starting…' : [row.working ? `${row.working} being built` : '', row.needs ? `${row.needs} need you` : ''].filter(Boolean).join(' · ') || 'All quiet'}</span>
                    </span>
                    {row.needs ? <span className="k-chip k-chip-needs">{row.needs}</span> : null}
                  </button>
                ))}
                <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), switchTo('all'))}>
                  <span className="sf-sheet-ic" aria-hidden="true">
                    <svg viewBox="0 0 24 24">{ICONS.home}</svg>
                  </span>
                  <span className="sf-sheet-t">
                    <b>All Projects</b>
                    <span>Home</span>
                  </span>
                </button>
                <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), projectsApi()?.add())}>
                  <span className="sf-sheet-ic" aria-hidden="true">
                    <svg viewBox="0 0 24 24">{ICONS.plus}</svg>
                  </span>
                  <span className="sf-sheet-t">
                    <b>Add project…</b>
                  </span>
                </button>
              </div>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
      {mobileSheet === 'more' ? (
        <SlideOver key="sheet-more" label="More" auto sheet onClose={() => setMobileSheet(null)}>
          {(slots) => (
            <InsideRelay.Provider value={insideOf(v, slots, false)}>
              <PageTitle>More</PageTitle>
              <div className="sf-sheet-sec">
                <button type="button" className="sf-sheet-row sf-sheet-proj" onClick={() => setMobileSheet('switch')}>
                  {currentProjectRow ? <ProjectMark project={{ id: currentProjectRow.id, name: currentProjectRow.name, root: currentProjectRow.root }} size="lg" /> : <span className="k-pmark k-pmark-all" aria-hidden="true">ALL</span>}
                  <span className="sf-sheet-t">
                    <b>{currentProjectRow?.name ?? 'All Projects'}</b>
                    <span>Switch project</span>
                  </span>
                  {chev}
                </button>
                {activeProjectId ? (
                  <>
                    <div className="k-label"><span>This project</span></div>
                    <div className="sf-tiles">
                      {TILES.map(([section, label]) => (
                        <button key={section} type="button" className="sf-tile" onClick={() => go(section)}>
                          <svg viewBox="0 0 24 24" aria-hidden="true">{ICONS[section]}</svg>
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
                <div className="k-label"><span>Relay</span></div>
                <div className="sf-sheet-rows">
                  {RELAY_ROWS.filter(([to]) => to !== 'terminal' || (v.caps.hasHostTerminal && activeProjectId)).map(([to, label, icon]) => (
                    <button key={to} type="button" className="sf-sheet-row" onClick={() => go(to)}>
                      <span className="sf-sheet-ic" aria-hidden="true"><svg viewBox="0 0 24 24">{ICONS[icon]}</svg></span>
                      <span className="sf-sheet-t"><b>{label}</b></span>
                      {chev}
                    </button>
                  ))}
                  {!v.isInApp ? (
                    <button type="button" className="sf-sheet-row" onClick={() => (setMobileSheet(null), v.setFull(true))}>
                      <span className="sf-sheet-t"><b>Open full view</b></span>
                    </button>
                  ) : null}
                </div>
              </div>
            </InsideRelay.Provider>
          )}
        </SlideOver>
      ) : null}
    </>
  );
}
