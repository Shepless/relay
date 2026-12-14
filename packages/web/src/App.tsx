import type { ServerLifecycle } from '@relay-v3/contract';
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { FirstRunWizard } from './components/FirstRunWizard';
import { ContextSwitcher, ProjectSwitcherSheet } from './components/ContextSwitcher';
import { QuickSwitcher } from './components/QuickSwitcher';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { homeHref, navigate, projectHref, settingsHref, useLocation, type AppLocation, type ProjectScreen, type SettingsSection } from './layouts/nav';
import { SettingsShell } from './layouts/SettingsShell';
import { SlideOverProvider } from './layouts/slide-over';
// Not lazy: it shows while the server is going away, when no chunk can be fetched.
import { UpdateSplash } from './components/UpdateSplash';
import { TransportProvider, useLastReady, useView } from './transport/react';
import { useStore } from './transport/store';
import type { RelaySocket, ViewValue } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';
import { BELOW_MD, useMediaQuery } from './ui/use-media-query';

// Each screen is its own chunk, fetched the first time it is shown: the shell paints without any screen's code.
const Home = lazy(() => import('./screens/Home').then((module) => ({ default: module.Home })));
const LeadChat = lazy(() => import('./screens/LeadChat').then((module) => ({ default: module.LeadChat })));
const Work = lazy(() => import('./screens/Work').then((module) => ({ default: module.Work })));
const Releases = lazy(() => import('./screens/Releases').then((module) => ({ default: module.Releases })));
const Preview = lazy(() => import('./screens/Preview').then((module) => ({ default: module.Preview })));
const Subscriptions = lazy(() => import('./screens/Subscriptions').then((module) => ({ default: module.Subscriptions })));
const Integrations = lazy(() => import('./screens/Integrations').then((module) => ({ default: module.Integrations })));
const Workflows = lazy(() => import('./screens/Workflows').then((module) => ({ default: module.Workflows })));
const SystemSettings = lazy(() => import('./screens/SystemSettings').then((module) => ({ default: module.SystemSettings })));
const ProjectSettings = lazy(() => import('./screens/ProjectSettings').then((module) => ({ default: module.ProjectSettings })));
const Documents = lazy(() => import('./screens/Documents').then((module) => ({ default: module.Documents })));
const Triggers = lazy(() => import('./screens/Triggers').then((module) => ({ default: module.Triggers })));
const Efficiency = lazy(() => import('./screens/Efficiency').then((module) => ({ default: module.Efficiency })));

// Module-scoped so its identity is stable: the sign-out effect depends on it and must not re-run on every render.
const reloadPage = () => window.location.reload();

interface AppProps {
  readonly socket: RelaySocket;
  readonly themePreference: ThemePreference;
  /** Reloads the page; replaced in tests. */
  readonly reload?: () => void;
}

/**
 * The web app: the shell around the place the location hash names. Once the server announces an update or restart,
 * the update splash replaces all of it, so no half-empty shell paints while the server is away.
 */
export function App({ socket, themePreference, reload = reloadPage }: AppProps) {
  const lifecycle = useStore(socket.lifecycle, whole);
  const connection = useStore(socket.connection, whole);
  // Latched: the first announcement holds the splash until the page reloads, whatever the socket does meanwhile.
  const [activeLifecycle, setActiveLifecycle] = useState<ServerLifecycle | null>(null);
  if (activeLifecycle === null && lifecycle !== null) setActiveLifecycle(lifecycle);
  // The server rotated the access token: the reload lands on the Token Unlock gate.
  const signedOut = useStore(socket.signedOut, whole);
  useEffect(() => {
    if (signedOut) reload();
  }, [signedOut, reload]);
  if (signedOut) return null;
  if (activeLifecycle !== null) return <UpdateSplash lifecycle={activeLifecycle} wsConnected={connection === 'open'} />;
  return (
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <SlideOverProvider>
          <Workspace themePreference={themePreference} />
        </SlideOverProvider>
      </TooltipProvider>
    </TransportProvider>
  );
}

const PROJECTS_VIEW = { name: 'projects' } as const;
const HOST_VIEW = { name: 'host' } as const;
const NONE_UNREAD: ReadonlySet<ProjectScreen> = new Set();
const whole = <T,>(state: T): T => state;

/**
 * Where the location must be replaced to, if anywhere: an alias by its canonical hash; once the projects are known,
 * an old project-less link by the same page of the only project (else Home), a project that is gone by Home, and on a desktop the Settings root by General.
 */
function redirectOf(location: AppLocation, projectIds: ReadonlySet<string> | null, phone: boolean): string | null {
  if (location.kind !== 'legacyProject' && location.canonical !== undefined) return location.canonical;
  // The bare Settings root is a phone's section list; a desktop has the rail, so it opens General.
  if (location.kind === 'settings' && location.section === null && !phone) return settingsHref('general', location.fromProjectId);
  if (projectIds === null) return null;
  if (location.kind === 'legacyProject') {
    const [only, ...others] = projectIds;
    return only !== undefined && others.length === 0 ? projectHref(only, location.screen, Object.fromEntries(location.params)) : homeHref();
  }
  return location.kind === 'project' && !projectIds.has(location.projectId) ? homeHref() : null;
}

/** The title of the project `projectId` in the host's list (its id while it has none), or null while either is unknown. */
function projectTitleOf(projects: { readonly projects: readonly { readonly projectId: string; readonly summary: { readonly title: string } }[] } | null, projectId: string | null): string | null {
  const project = projects?.projects.find((each) => each.projectId === projectId);
  return project === undefined ? null : project.summary.title || project.projectId;
}

/** The phone's project switcher sheet, rendered by `switcher(selected)` and opened by `openSwitcher`; it never shows, or stays open, once the window is wider than a phone. */
function usePhoneSwitcher(): readonly [(selected: string | null) => ReactNode, () => void] {
  const phone = useMediaQuery(BELOW_MD);
  const [open, setOpen] = useState(false);
  // Its sheet unmounts on widening without reporting a close, so losing the phone closes it; else it would reopen on return.
  if (open && !phone) setOpen(false);
  const switcher = (selected: string | null) => (phone ? <ProjectSwitcherSheet selected={selected} open={open} onOpenChange={setOpen} /> : null);
  return [switcher, () => setOpen(true)];
}

/** The shell and its page, both read from the location hash alone. */
function Workspace({ themePreference }: { readonly themePreference: ThemePreference }) {
  const location = useLocation();
  const projects = useLastReady(useView(PROJECTS_VIEW));
  const host = useLastReady(useView(HOST_VIEW));
  const projectIds = projects === null ? null : new Set(projects.projects.map((project) => project.projectId));
  const phone = useMediaQuery(BELOW_MD);
  const target = redirectOf(location, projectIds, phone);
  useEffect(() => {
    if (target !== null) navigate(target, { replace: true });
  }, [target]);
  // Only a project the host knows is opened: an unknown one is never subscribed to, so no engine wakes for it.
  const known = (projectId: string | null) => (projectId !== null && projectIds?.has(projectId) === true ? projectId : null);
  const projectId = known(location.kind === 'project' ? location.projectId : null);
  const fromProjectId = known(location.kind === 'settings' ? location.fromProjectId : null);
  const [unreadScreens, markUnread] = useUnreadScreens();
  const settingsCloseHref = useSettingsCloseHref(location, projectId, fromProjectId);
  const updateTo = host?.updateAvailable ?? null;
  const version = host?.version ?? null;
  const [switcher, openSwitcher] = usePhoneSwitcher();
  const contextId = projectId ?? fromProjectId;
  // Nothing of the app paints before the host answers: on a fresh install the first thing seen is the wizard, never Home.
  if (host === null) return <div className="min-h-dvh bg-background" />;
  return (
    <FirstRunGate host={host}>
      {projectId !== null && <UnreadWatchers key={projectId} projectId={projectId} onChange={markUnread} />}
      <AppShell
        location={location}
        sidebarHeader={<ContextSwitcher selected={contextId} />}
        projectTitle={projectTitleOf(projects, contextId)}
        onOpenProjectSwitcher={openSwitcher}
        unreadScreens={unreadScreens}
        version={version}
        updateTo={updateTo}
        settingsCloseHref={settingsCloseHref}
      >
        <Page location={location} projectId={projectId} fromProjectId={fromProjectId} version={version} updateTo={updateTo} themePreference={themePreference} />
      </AppShell>
      {switcher(contextId)}
      <QuickSwitcher projects={projects?.projects ?? []} projectId={projectId} settingsFromId={contextId} updateTo={updateTo} />
    </FirstRunGate>
  );
}

interface FirstRunGateProps {
  readonly host: ViewValue<'host'>;
  /** The app, rendered only while the wizard is not open. */
  readonly children: ReactNode;
}

/**
 * The first-run wizard, which replaces the app until its owner finishes or skips it. It is due until dismissed, so a
 * reload reopens it; once open it stays through step 1 adding the AI CLIs, and only its own dismissal closes it.
 */
function FirstRunGate({ host, children }: FirstRunGateProps) {
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  if (host.onboarding?.required === true && !open && !dismissed) setOpen(true);
  if (!open) return children;
  const close = () => {
    setOpen(false);
    setDismissed(true);
  };
  return <FirstRunWizard initialPath={host.onboarding?.initialPath ?? null} projectsDir={host.projectsDir} dockerInstalled={host.capabilities?.docker.installed ?? false} onClose={close} />;
}

interface OpenedFrom {
  readonly hash: string;
  readonly projectId: string | null;
}

/**
 * Where the Settings gear closes Settings to: the exact page (and tab) it was opened from, remembered while the owner is
 * on a settled non-settings page. After a reload, or when that page belongs to another project, it is the project's Lead
 * chat, else Home.
 */
function useSettingsCloseHref(location: AppLocation, projectId: string | null, fromProjectId: string | null): string {
  const [openedFrom, setOpenedFrom] = useState<OpenedFrom | null>(null);
  const hash = window.location.hash;
  // A page still waiting on its redirect (an alias, an unknown project) is not somewhere the owner can return to.
  const settled = location.kind === 'home' ? location.canonical === undefined : location.kind === 'project' && projectId !== null && location.canonical === undefined;
  useEffect(() => {
    if (settled) setOpenedFrom({ hash, projectId });
  }, [settled, hash, projectId]);
  if (openedFrom !== null && openedFrom.projectId === fromProjectId) return openedFrom.hash;
  return fromProjectId === null ? homeHref() : projectHref(fromProjectId, 'lead');
}

type MarkUnread = (screen: ProjectScreen, unread: boolean) => void;

/** The project screens with news the owner has not read, as the watchers below report them. */
function useUnreadScreens(): readonly [ReadonlySet<ProjectScreen>, MarkUnread] {
  const [unreadScreens, setUnreadScreens] = useState<ReadonlySet<ProjectScreen>>(NONE_UNREAD);
  const markUnread = useCallback((screen: ProjectScreen, unread: boolean) => {
    setUnreadScreens((current) => {
      if (current.has(screen) === unread) return current;
      const next = new Set(current);
      if (unread) next.add(screen);
      else next.delete(screen);
      return next;
    });
  }, []);
  return [unreadScreens, markUnread];
}
interface UnreadWatchProps {
  readonly projectId: string;
  readonly onChange: MarkUnread;
}

/** The open project's unread watchers, remounted per project so none carries state across projects. */
function UnreadWatchers({ projectId, onChange }: UnreadWatchProps) {
  return (
    <>
      <LeadUnread projectId={projectId} onChange={onChange} />
      <TriggersUnread projectId={projectId} onChange={onChange} />
      <ReleasesUnread projectId={projectId} onChange={onChange} />
    </>
  );
}

/** Says whether any of the project's Lead chats has news the owner has not read, from the `chats` view the Lead screen shares. */
function LeadUnread({ projectId, onChange }: UnreadWatchProps) {
  const chats = useLastReady(useView({ name: 'chats', projectId }));
  return <UnreadMark screen="lead" unread={chats?.chats.some((chat) => chat.role === 'lead' && chat.unread === true) ?? false} onChange={onChange} />;
}

/** Says whether any trigger run is unread, from the `triggers` view the Triggers screen shares; it clears live as the owner reads. */
function TriggersUnread({ projectId, onChange }: UnreadWatchProps) {
  const triggers = useLastReady(useView({ name: 'triggers', projectId }));
  return <UnreadMark screen="triggers" unread={(triggers?.unreadCount ?? 0) > 0} onChange={onChange} />;
}

/** Says whether any release waits on the owner (`awaiting_gate`) or failed to publish (`held`), from the `releases` view the Releases screen shares. */
function ReleasesUnread({ projectId, onChange }: UnreadWatchProps) {
  const releases = useLastReady(useView({ name: 'releases', projectId }));
  return <UnreadMark screen="releases" unread={releases?.releases.some((release) => release.state === 'awaiting_gate' || release.state === 'held') ?? false} onChange={onChange} />;
}

/** Reports one screen's unread flag to the app, and clears it when the watcher goes away. */
function UnreadMark({ screen, unread, onChange }: { readonly screen: ProjectScreen; readonly unread: boolean; readonly onChange: MarkUnread }) {
  useEffect(() => onChange(screen, unread), [onChange, screen, unread]);
  useEffect(() => () => onChange(screen, false), [onChange, screen]);
  return null;
}

interface PageProps {
  readonly location: AppLocation;
  /** The project the location names, once the host is known to have it. */
  readonly projectId: string | null;
  readonly fromProjectId: string | null;
  readonly version: string | null;
  readonly updateTo: string | null;
  readonly themePreference: ThemePreference;
}

/** The page the location names; nothing while an old link or an unknown project waits on its redirect. */
function Page({ location, projectId, fromProjectId, version, updateTo, themePreference }: PageProps) {
  if (location.kind === 'home') return <Suspense fallback={null}><Home /></Suspense>;
  if (location.kind === 'project') return projectId === null ? null : <Suspense fallback={null}>{PROJECT_PAGES[location.screen]({ projectId, themePreference })}</Suspense>;
  if (location.kind === 'legacyProject') return null;
  // Not under a Suspense of its own here: the shell holds its rail on screen while only the chosen section's chunk loads.
  return (
    <SettingsShell section={location.section} fromProjectId={fromProjectId} version={version} updateTo={updateTo}>
      {location.section !== null && SETTINGS_PAGES[location.section]({ fromProjectId, themePreference })}
    </SettingsShell>
  );
}

interface ProjectPageProps {
  readonly projectId: string;
  readonly themePreference: ThemePreference;
}

/** Each project screen, given the project the location names. */
const PROJECT_PAGES: Record<ProjectScreen, (props: ProjectPageProps) => ReactNode> = {
  lead: ({ projectId }) => <LeadChat projectId={projectId} />,
  work: ({ projectId }) => <Work projectId={projectId} />,
  releases: ({ projectId }) => <Releases projectId={projectId} />,
  preview: ({ projectId }) => <Preview projectId={projectId} />,
  triggers: ({ projectId }) => <Triggers projectId={projectId} />,
  documents: ({ projectId }) => <Documents projectId={projectId} />,
  efficiency: ({ projectId }) => <Efficiency projectId={projectId} />,
  settings: ({ projectId }) => <ProjectSettings projectId={projectId} />,
};

interface SettingsPageProps {
  readonly fromProjectId: string | null;
  readonly themePreference: ThemePreference;
}

/** Each Settings section; Workflows offers the project Settings was opened from its overrides. */
const SETTINGS_PAGES: Record<SettingsSection, (props: SettingsPageProps) => ReactNode> = {
  general: ({ themePreference }) => <SystemSettings themePreference={themePreference} />,
  subscriptions: () => <Subscriptions />,
  connections: () => <Integrations />,
  workflows: ({ fromProjectId }) => <Workflows key={fromProjectId ?? 'none'} projectId={fromProjectId} />,
  server: ({ themePreference }) => <SystemSettings themePreference={themePreference} />,
};
