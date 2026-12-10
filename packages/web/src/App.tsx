import type { ServerLifecycle } from '@relay-v3/contract';
import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { ProjectSelector } from './components/ProjectSelector';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { useRoute, type RouteId } from './layouts/nav';
import { SlideOverProvider } from './layouts/slide-over';
import { RoutePlaceholder } from './components/RoutePlaceholder';
// Not lazy: it shows while the server is going away, when no chunk can be fetched.
import { UpdateSplash } from './components/UpdateSplash';
import { TransportProvider, useLastReady, useView } from './transport/react';
import { useStore } from './transport/store';
import type { RelaySocket } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';

// Each screen is its own chunk, fetched the first time it is shown: the shell paints without any screen's code.
const LeadChat = lazy(() => import('./screens/LeadChat').then((module) => ({ default: module.LeadChat })));
const Work = lazy(() => import('./screens/Work').then((module) => ({ default: module.Work })));
const Releases = lazy(() => import('./screens/Releases').then((module) => ({ default: module.Releases })));
const Preview = lazy(() => import('./screens/Preview').then((module) => ({ default: module.Preview })));
const Subscriptions = lazy(() => import('./screens/Subscriptions').then((module) => ({ default: module.Subscriptions })));
const Integrations = lazy(() => import('./screens/Integrations').then((module) => ({ default: module.Integrations })));
const Agents = lazy(() => import('./screens/Agents').then((module) => ({ default: module.Agents })));
const Workflows = lazy(() => import('./screens/Workflows').then((module) => ({ default: module.Workflows })));
const SystemSettings = lazy(() => import('./screens/SystemSettings').then((module) => ({ default: module.SystemSettings })));
const ProjectSettings = lazy(() => import('./screens/ProjectSettings').then((module) => ({ default: module.ProjectSettings })));
const Knowledge = lazy(() => import('./screens/Knowledge').then((module) => ({ default: module.Knowledge })));
const Triggers = lazy(() => import('./screens/Triggers').then((module) => ({ default: module.Triggers })));
const Efficiency = lazy(() => import('./screens/Efficiency').then((module) => ({ default: module.Efficiency })));
const ThemeSandbox = lazy(() => import('./screens/ThemeSandbox').then((module) => ({ default: module.ThemeSandbox })));

interface AppProps {
  readonly socket: RelaySocket;
  readonly themePreference: ThemePreference;
}

/**
 * The web app: the shell around the page the location names. Home is the chosen project's Lead chat; with no project
 * chosen it is the Theme & Component page. Once the server announces an update or restart, the update splash replaces
 * all of it, so no half-empty shell paints while the server is away.
 */
export function App({ socket, themePreference }: AppProps) {
  const route = useRoute();
  const lifecycle = useStore(socket.lifecycle, whole);
  const connection = useStore(socket.connection, whole);
  // Latched: the first announcement holds the splash until the page reloads, whatever the socket does meanwhile.
  const [activeLifecycle, setActiveLifecycle] = useState<ServerLifecycle | null>(null);
  if (activeLifecycle === null && lifecycle !== null) setActiveLifecycle(lifecycle);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [unreadRoutes, setUnreadRoutes] = useState<ReadonlySet<RouteId>>(NONE_UNREAD);
  const markUnread = useCallback((unreadRoute: RouteId, unread: boolean) => {
    setUnreadRoutes((current) => {
      if (current.has(unreadRoute) === unread) return current;
      const next = new Set(current);
      if (unread) next.add(unreadRoute);
      else next.delete(unreadRoute);
      return next;
    });
  }, []);
  if (activeLifecycle !== null) return <UpdateSplash lifecycle={activeLifecycle} wsConnected={connection === 'open'} />;
  return (
    <TransportProvider socket={socket}>
      {projectId !== null && <LeadUnread key={`lead:${projectId}`} projectId={projectId} onChange={markUnread} />}
      {projectId !== null && <TriggersUnread key={`triggers:${projectId}`} projectId={projectId} onChange={markUnread} />}
      {projectId !== null && <ReleasesUnread key={`releases:${projectId}`} projectId={projectId} onChange={markUnread} />}
      <TooltipProvider>
        <SlideOverProvider>
          <AppShell route={route} projectSelector={<ProjectSelector selected={projectId} onSelect={setProjectId} />} unreadRoutes={unreadRoutes}>
            <Suspense fallback={null}>
              <Page route={route} projectId={projectId} themePreference={themePreference} onProjectRemoved={() => setProjectId(null)} />
            </Suspense>
          </AppShell>
        </SlideOverProvider>
      </TooltipProvider>
    </TransportProvider>
  );
}

const NONE_UNREAD: ReadonlySet<RouteId> = new Set();
const whole = <T,>(state: T): T => state;

type MarkUnread = (route: RouteId, unread: boolean) => void;
interface UnreadWatchProps {
  readonly projectId: string;
  readonly onChange: MarkUnread;
}

/** Says whether any of the project's Lead chats has news the owner has not read, from the `chats` view the Lead screen shares. */
function LeadUnread({ projectId, onChange }: UnreadWatchProps) {
  const chats = useLastReady(useView({ name: 'chats', projectId }));
  return <UnreadMark route="lead" unread={chats?.chats.some((chat) => chat.role === 'lead' && chat.unread === true) ?? false} onChange={onChange} />;
}

/** Says whether any trigger run is unread, from the `triggers` view the Triggers screen shares; it clears live as the owner reads. */
function TriggersUnread({ projectId, onChange }: UnreadWatchProps) {
  const triggers = useLastReady(useView({ name: 'triggers', projectId }));
  return <UnreadMark route="triggers" unread={(triggers?.unreadCount ?? 0) > 0} onChange={onChange} />;
}

/** Says whether any release waits on the owner (`awaiting_gate`) or failed to publish (`held`), from the `releases` view the Releases screen shares. */
function ReleasesUnread({ projectId, onChange }: UnreadWatchProps) {
  const releases = useLastReady(useView({ name: 'releases', projectId }));
  return <UnreadMark route="releases" unread={releases?.releases.some((release) => release.state === 'awaiting_gate' || release.state === 'held') ?? false} onChange={onChange} />;
}

/** Reports one route's unread flag to the app, and clears it when the watcher goes away. */
function UnreadMark({ route, unread, onChange }: { readonly route: RouteId; readonly unread: boolean; readonly onChange: MarkUnread }) {
  useEffect(() => onChange(route, unread), [onChange, route, unread]);
  useEffect(() => () => onChange(route, false), [onChange, route]);
  return null;
}

interface PageProps {
  readonly route: RouteId;
  readonly projectId: string | null;
  readonly themePreference: ThemePreference;
  readonly onProjectRemoved: () => void;
}

/** Each built screen by its route; a route with none yet shows its placeholder. */
const PAGES: Partial<Record<RouteId, (props: PageProps) => ReactNode>> = {
  lead: ({ projectId }) => <LeadChat projectId={projectId} />,
  work: ({ projectId }) => <Work projectId={projectId} />,
  releases: ({ projectId }) => <Releases projectId={projectId} />,
  preview: ({ projectId }) => <Preview projectId={projectId} />,
  knowledge: ({ projectId }) => <Knowledge projectId={projectId} />,
  triggers: ({ projectId }) => <Triggers projectId={projectId} />,
  efficiency: ({ projectId }) => <Efficiency projectId={projectId} />,
  subscriptions: () => <Subscriptions />,
  integrations: () => <Integrations />,
  workflows: ({ projectId }) => <Workflows key={projectId ?? 'none'} projectId={projectId} />,
  agents: () => <Agents />,
  'system-settings': ({ themePreference }) => <SystemSettings themePreference={themePreference} />,
  'project-settings': ({ projectId, onProjectRemoved }) => <ProjectSettings projectId={projectId} onRemoved={onProjectRemoved} />,
  home: ({ themePreference }) => <ThemeSandbox themePreference={themePreference} />,
};

function Page(props: PageProps) {
  // Home is the chosen project's Lead chat.
  const route = props.route === 'home' && props.projectId !== null ? 'lead' : props.route;
  const page = PAGES[route];
  if (page !== undefined) return page(props);
  return route === 'home' ? null : <RoutePlaceholder route={route} />;
}
