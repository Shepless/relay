import type { ServerLifecycle } from '@relay-v3/contract';
import { Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { BUNDLE_VERSION, bundleIsBehind } from './build-version';
import { FirstRunWizard } from './components/FirstRunWizard';
import { QuickSwitcher } from './components/QuickSwitcher';
import { Button } from './components/relay/Button';
import { Skeleton } from './components/relay/Extras';
import { EmptyState } from './components/relay/Panel';
import { ToastRegion } from './components/relay/ToastRegion';
import { needsOf } from './components/inbox-model';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { homeHref, navigate, projectHref, seedProjectHierarchy, settingsOverlayHref, useLocation, type AppLocation, type ProjectScreen, type SettingsSection } from './layouts/nav';
import { SettingsModal } from './layouts/SettingsModal';
import { lazyScreen, preloadWhenIdle } from './lazy-screen';
// Not lazy: it shows while the server is going away, when no chunk can be fetched.
import { UpdateSplash } from './components/UpdateSplash';
import { TransportProvider, useLastReady, useRetryView, useView, type TypedViewEntry } from './transport/react';
import { useStore } from './transport/store';
import type { RelaySocket, ViewValue } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';

// Each screen is its own chunk: the shell paints without any screen's code, and the rest are fetched once the browser is idle.
const Inbox = lazyScreen(() => import('./screens/Inbox').then((module) => module.Inbox));
const Home = lazyScreen(() => import('./screens/Home').then((module) => module.Home));
const LeadChat = lazyScreen(() => import('./screens/LeadChat').then((module) => module.LeadChat));
const Work = lazyScreen(() => import('./screens/Work').then((module) => module.Work));
const Releases = lazyScreen(() => import('./screens/Releases').then((module) => module.Releases));
const Preview = lazyScreen(() => import('./screens/Preview').then((module) => module.Preview));
const Subscriptions = lazyScreen(() => import('./screens/Subscriptions').then((module) => module.Subscriptions));
const Integrations = lazyScreen(() => import('./screens/Integrations').then((module) => module.Integrations));
const Workflows = lazyScreen(() => import('./screens/Workflows').then((module) => module.Workflows));
const SystemSettings = lazyScreen(() => import('./screens/SystemSettings').then((module) => module.SystemSettings));
const ProjectSettings = lazyScreen(() => import('./screens/ProjectSettings').then((module) => module.ProjectSettings));
const Documents = lazyScreen(() => import('./screens/Documents').then((module) => module.Documents));
const Architecture = lazyScreen(() => import('./screens/Architecture').then((module) => module.Architecture));
const Triggers = lazyScreen(() => import('./screens/Triggers').then((module) => module.Triggers));
const Efficiency = lazyScreen(() => import('./screens/Efficiency').then((module) => module.Efficiency));
const PreviewLauncher = lazyScreen(() => import('./screens/PreviewLauncher').then((module) => module.PreviewLauncher));
/** Preload order: the pages an owner opens most come first. */
const SCREENS = [Home, Inbox, LeadChat, Work, Releases, Preview, Documents, Architecture, Triggers, Efficiency, ProjectSettings, SystemSettings, Subscriptions, Integrations, Workflows, PreviewLauncher];

// Module-scoped so its identity is stable: the sign-out effect depends on it and must not re-run on every render.
const reloadPage = () => window.location.reload();

interface AppProps {
  readonly socket: RelaySocket;
  readonly themePreference: ThemePreference;
  /** Reloads the page; replaced in tests. */
  readonly reload?: () => void;
  /** The version this web bundle was built as; replaced in tests. */
  readonly bundleVersion?: string | null;
  /** The hostname the page is served at; replaced in tests. */
  readonly hostname?: string;
}

/**
 * The web app: the shell around the place the location hash names. Once the server announces an update or restart,
 * the update splash replaces all of it, so no half-empty shell paints while the server is away.
 */
export function App({ socket, themePreference, reload = reloadPage, bundleVersion = BUNDLE_VERSION, hostname = window.location.hostname }: AppProps) {
  const lifecycle = useStore(socket.lifecycle, whole);
  const connection = useStore(socket.connection, whole);
  const toasts = useStore(socket.toasts, whole);
  const dismissToast = useCallback((id: string) => socket.dismissToast(id), [socket]);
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
        <Workspace themePreference={themePreference} offline={connection !== 'open'} bundleVersion={bundleVersion} reload={reload} hostname={hostname} />
        <ToastRegion toasts={toasts} onDismiss={dismissToast} />
      </TooltipProvider>
    </TransportProvider>
  );
}

const PROJECTS_VIEW = { name: 'projects' } as const;
const HOST_VIEW = { name: 'host' } as const;
const NONE_UNREAD: ReadonlySet<ProjectScreen> = new Set();
const whole = <T,>(state: T): T => state;

/** Home with `location`'s settings still open over it: where a page that is gone leaves the owner. */
const homeKeeping = (location: AppLocation): string =>
  location.settings === null ? homeHref() : settingsOverlayHref({ kind: 'home', params: new URLSearchParams(), settings: null }, location.settings.section, location.settings.tab);

/** The same page of the host's only project, with `location`'s open settings kept over it. */
function onlyProjectHref(projectId: string, location: Extract<AppLocation, { readonly kind: 'legacyProject' }>): string {
  if (location.settings === null) return projectHref(projectId, location.screen, Object.fromEntries(location.params));
  const page: AppLocation = { kind: 'project', projectId, screen: location.screen, params: location.params, settings: null };
  return settingsOverlayHref(page, location.settings.section, location.settings.tab);
}

/**
 * Where the location must be replaced to, if anywhere: an alias by its canonical hash; once the projects are known,
 * an old project-less link by the same page of the only project (else Home) and a project that is gone by Home (its open settings kept).
 */
function redirectOf(location: AppLocation, projectIds: ReadonlySet<string> | null): string | null {
  if (location.kind !== 'legacyProject' && location.canonical !== undefined) return location.canonical;
  if (projectIds === null) return null;
  if (location.kind === 'legacyProject') {
    const [only, ...others] = projectIds;
    return only !== undefined && others.length === 0 ? onlyProjectHref(only, location) : homeKeeping(location);
  }
  return location.kind === 'project' && !projectIds.has(location.projectId) ? homeKeeping(location) : null;
}

/** The IDs of the host's projects, or null while they are unknown. */
function projectIdsOf(projects: ViewValue<'projects'> | null): ReadonlySet<string> | null {
  return projects === null ? null : new Set(projects.projects.map((project) => project.projectId));
}

/** The project the location names, only if the host knows it: an unknown one is never subscribed to, so no engine wakes for it. */
function openProjectOf(location: AppLocation, projectIds: ReadonlySet<string> | null): string | null {
  return location.kind === 'project' && projectIds?.has(location.projectId) === true ? location.projectId : null;
}

/**
 * Whether the location is the Preview Launcher, and where its "Open Relay" goes. On `preview.<domain>` a hash naming no
 * page is the launcher, so such a hash stays put (`holdRoot`) until the host view says which host this is.
 */
function launcherRoute(location: AppLocation, host: ViewValue<'host'> | null, hostname: string) {
  const onPreviewHost = host?.previewDomain !== undefined && hostname === `preview.${host.previewDomain}`;
  const atRoot = location.kind === 'home' && location.root === true;
  const relayHost = onPreviewHost && host.relayHost !== hostname ? host.relayHost : undefined;
  return {
    launcher: location.kind === 'previews' || (atRoot && onPreviewHost),
    holdRoot: atRoot && (host === null || onPreviewHost),
    relayHref: relayHost === undefined ? homeHref() : `https://${relayHost}/`,
  };
}

/** The standalone Preview Launcher: no shell around it. */
function Launcher({ host, relayHref, offline }: { readonly host: ViewValue<'host'>; readonly relayHref: string; readonly offline: boolean }) {
  return (
    <FirstRunGate host={host}>
      <Suspense fallback={<div className="flex min-h-dvh min-w-0 bg-background"><PageSkeleton /></div>}>
        <PreviewLauncher relayHref={relayHref} offline={offline} />
      </Suspense>
    </FirstRunGate>
  );
}

/** The title of the project `projectId` in the host's list (its id while it has none), or null while either is unknown. */
function projectMetaOf(
  projects: { readonly projects: readonly { readonly projectId: string; readonly summary: { readonly title: string; readonly releaseReady: number } }[] } | null,
  projectId: string | null,
): { readonly title: string | null; readonly releaseReady: boolean } {
  const project = projects?.projects.find((each) => each.projectId === projectId);
  return {
    title: project === undefined ? null : project.summary.title || project.projectId,
    releaseReady: (project?.summary.releaseReady ?? 0) > 0,
  };
}

/** Loading shimmer shared by the initial host wait and lazy page chunks. */
function PageSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 bg-background p-4">
      <Skeleton className="h-6 w-40" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
      </div>
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

/** Shown before the first host answer arrives: a shimmer skeleton while loading, or an error state with Retry on failure. */
function HostPending({ entry, onRetry }: { readonly entry: TypedViewEntry<'host'>; readonly onRetry: () => void }) {
  if (entry.status === 'error') {
    return (
      <main className="flex min-h-dvh min-w-0 flex-col bg-background">
        <EmptyState
          tone="error"
          icon="circle-alert"
          title="Couldn't reach Relay"
          description={entry.message}
          action={<Button variant="primary" size="sm" icon="rotate-cw" onClick={onRetry}>Retry</Button>}
        />
      </main>
    );
  }
  return (
    <div className="flex min-h-dvh min-w-0 bg-background">
      <PageSkeleton />
    </div>
  );
}

/** The shell and its page, both read from the location hash alone. */
function Workspace({ themePreference, offline, bundleVersion, reload, hostname }: { readonly themePreference: ThemePreference; readonly offline: boolean; readonly bundleVersion: string | null; readonly reload: () => void; readonly hostname: string }) {
  const location = useLocation();
  const projectsView = useView(PROJECTS_VIEW);
  const projects = useLastReady(projectsView);
  const hostView = useView(HOST_VIEW);
  const retryHost = useRetryView(HOST_VIEW);
  const host = useLastReady(hostView);
  const projectIds = projectIdsOf(projects);
  const { launcher, holdRoot, relayHref } = launcherRoute(location, host, hostname);
  const target = holdRoot ? null : redirectOf(location, projectIds);
  useEffect(() => {
    if (target !== null) navigate(target, { replace: true });
  }, [target]);
  const projectId = openProjectOf(location, projectIds);
  useEffect(() => {
    if (target === null && location.kind === 'project' && projectId !== null) seedProjectHierarchy(location);
  }, [target, location, projectId]);
  const [unreadScreens, markUnread] = useUnreadScreens();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  // Here rather than in `App`, so it stops with the workspace: the update splash has no server to fetch from.
  useEffect(() => preloadWhenIdle(SCREENS), []);
  // Nothing of the app paints before the host answers: on a fresh install the first thing seen is the wizard, never Home.
  if (host === null) return <HostPending entry={hostView} onRetry={retryHost} />;
  const updateTo = host.updateAvailable;
  const version = host.version;
  const { title: projectTitle, releaseReady } = projectMetaOf(projects, projectId);
  if (launcher) return <Launcher host={host} relayHref={relayHref} offline={offline} />;
  return (
    <FirstRunGate host={host}>
      {projectId !== null && <UnreadWatchers key={projectId} projectId={projectId} releaseReady={releaseReady} onChange={markUnread} />}
      <AppShell
        location={location}
        projectTitle={projectTitle}
        projectChoices={{ projects: projects?.projects ?? null, error: projectsView.status === 'error' ? projectsView.message : null }}
        onOpenQuickSwitcher={() => setSwitcherOpen(true)}
        unreadScreens={unreadScreens}
        version={version}
        updateTo={updateTo}
        onReload={bundleIsBehind(bundleVersion, version) ? reload : null}
        offline={offline}
      >
        <Page location={location} projectId={projectId} themePreference={themePreference} />
      </AppShell>
      {/* Beside the shell, not in it: the page beneath stays mounted whatever settings do, and no screen's header can portal into its bar. */}
      <SettingsModal location={location} updateTo={updateTo} render={({ section, tab }) => SETTINGS_PAGES[section]({ projectId, themePreference, tab: tab ?? undefined })} />
      <QuickSwitcher
        open={switcherOpen}
        onOpenChange={setSwitcherOpen}
        projects={projects?.projects ?? []}
        unreadProjects={projects === null ? projectsView : null}
        location={location}
        updateTo={updateTo}
        offline={offline}
      />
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
function UnreadWatchers({ projectId, releaseReady, onChange }: UnreadWatchProps & { readonly releaseReady: boolean }) {
  return (
    <>
      <InboxUnread projectId={projectId} onChange={onChange} />
      <LeadUnread projectId={projectId} onChange={onChange} />
      <TriggersUnread projectId={projectId} onChange={onChange} />
      {/* No subscription of its own: the engine counts, in the `projects` view, the releases that wait on the owner or failed to publish. */}
      <UnreadMark screen="releases" unread={releaseReady} onChange={onChange} />
    </>
  );
}

/** Marks Inbox while something in the project waits on the owner, from the `inbox` view the Inbox screen shares. */
function InboxUnread({ projectId, onChange }: UnreadWatchProps) {
  const inbox = useLastReady(useView({ name: 'inbox', projectId }));
  return <UnreadMark screen="inbox" unread={needsOf(inbox?.items ?? []).length > 0} onChange={onChange} />;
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
  readonly themePreference: ThemePreference;
}

function pageKeyOf(location: AppLocation, projectId: string | null): string | null {
  if (location.kind === 'home') return `${location.kind}:${projectId ?? ''}:home`;
  if (location.kind === 'project' && projectId !== null) return `${location.kind}:${projectId}:${location.screen}`;
  return null;
}

/** Tracks whether the active screen key has changed since its first non-null mount (skips fade on initial paint). */
function useScreenChanged(screenKey: string | null): boolean {
  const [nav, setNav] = useState<{ readonly initial: string | null; readonly changed: boolean }>({ initial: screenKey, changed: false });
  if (screenKey !== null && screenKey !== nav.initial) {
    if (nav.initial === null) setNav({ initial: screenKey, changed: false });
    else if (!nav.changed) setNav({ initial: nav.initial, changed: true });
  }
  return nav.changed;
}

/** The page the location names; nothing while an old link or an unknown project waits on its redirect. */
function Page({ location, projectId, themePreference }: PageProps) {
  const screenKey = pageKeyOf(location, projectId);
  const animate = useScreenChanged(screenKey);
  if (screenKey === null) return null;
  const content = location.kind === 'home'
    ? <Home />
    : location.kind === 'project' && projectId !== null
      ? PROJECT_PAGES[location.screen]({ projectId, themePreference })
      : null;
  return (
    <div key={screenKey} className={animate ? 'motion-screen flex min-h-0 min-w-0 flex-1 flex-col' : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
      <Suspense fallback={<PageSkeleton />}>{content}</Suspense>
    </div>
  );
}

interface ProjectPageProps {
  readonly projectId: string;
  readonly themePreference: ThemePreference;
}

/** Each project screen, given the project the location names. */
const PROJECT_PAGES: Record<ProjectScreen, (props: ProjectPageProps) => ReactNode> = {
  inbox: ({ projectId }) => <Inbox key={projectId} projectId={projectId} />,
  lead: ({ projectId }) => <LeadChat projectId={projectId} />,
  work: ({ projectId }) => <Work projectId={projectId} />,
  releases: ({ projectId }) => <Releases projectId={projectId} />,
  preview: ({ projectId }) => <Preview projectId={projectId} />,
  triggers: ({ projectId }) => <Triggers projectId={projectId} />,
  documents: ({ projectId }) => <Documents projectId={projectId} />,
  architecture: ({ projectId }) => <Architecture projectId={projectId} />,
  efficiency: ({ projectId }) => <Efficiency projectId={projectId} />,
  settings: ({ projectId }) => <ProjectSettings projectId={projectId} />,
};

interface SettingsPageProps {
  /** The project the page under the overlay is in, if the host knows it. */
  readonly projectId: string | null;
  readonly themePreference: ThemePreference;
  /** The overlay's tab, handed down so a screen fading out with the modal keeps it rather than reading the cleared hash. */
  readonly tab: string | undefined;
}

/** Each Settings section; Workflows offers the project the owner is in its overrides. */
const SETTINGS_PAGES: Record<SettingsSection, (props: SettingsPageProps) => ReactNode> = {
  general: ({ themePreference, tab }) => <SystemSettings themePreference={themePreference} section="general" tab={tab} />,
  subscriptions: ({ tab }) => <Subscriptions tab={tab} />,
  connections: ({ tab }) => <Integrations tab={tab} />,
  workflows: ({ projectId }) => <Workflows key={projectId ?? 'none'} projectId={projectId} />,
  server: ({ themePreference, tab }) => <SystemSettings themePreference={themePreference} section="server" tab={tab} />,
};
