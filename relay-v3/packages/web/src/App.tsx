import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { ProjectSelector } from './components/ProjectSelector';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { useRoute, type RouteId } from './layouts/nav';
import { SlideOverProvider } from './layouts/slide-over';
import { RoutePlaceholder } from './components/RoutePlaceholder';
import { TransportProvider, useLastReady, useView } from './transport/react';
import type { RelaySocket } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';

// Each screen is its own chunk, fetched the first time it is shown: the shell paints without any screen's code.
const LeadChat = lazy(() => import('./screens/LeadChat').then((module) => ({ default: module.LeadChat })));
const Work = lazy(() => import('./screens/Work').then((module) => ({ default: module.Work })));
const Preview = lazy(() => import('./screens/Preview').then((module) => ({ default: module.Preview })));
const Subscriptions = lazy(() => import('./screens/Subscriptions').then((module) => ({ default: module.Subscriptions })));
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
 * chosen it is the Theme & Component page.
 */
export function App({ socket, themePreference }: AppProps) {
  const route = useRoute();
  const [projectId, setProjectId] = useState<string | null>(null);
  const [leadUnread, setLeadUnread] = useState(false);
  return (
    <TransportProvider socket={socket}>
      {projectId !== null && <LeadUnread key={projectId} projectId={projectId} onChange={setLeadUnread} />}
      <TooltipProvider>
        <SlideOverProvider>
          <AppShell route={route} projectSelector={<ProjectSelector selected={projectId} onSelect={setProjectId} />} unreadRoutes={leadUnread ? LEAD_UNREAD : NONE_UNREAD}>
            <Suspense fallback={null}>
              <Page route={route} projectId={projectId} themePreference={themePreference} onProjectRemoved={() => setProjectId(null)} />
            </Suspense>
          </AppShell>
        </SlideOverProvider>
      </TooltipProvider>
    </TransportProvider>
  );
}

const LEAD_UNREAD: ReadonlySet<RouteId> = new Set(['lead']);
const NONE_UNREAD: ReadonlySet<RouteId> = new Set();

/** Says whether any of the project's Lead chats has news the owner has not read, from the `chats` view the Lead screen shares. */
function LeadUnread({ projectId, onChange }: { readonly projectId: string; readonly onChange: (unread: boolean) => void }) {
  const chats = useLastReady(useView({ name: 'chats', projectId }));
  const unread = chats?.chats.some((chat) => chat.role === 'lead' && chat.unread === true) ?? false;
  useEffect(() => onChange(unread), [onChange, unread]);
  useEffect(() => () => onChange(false), [onChange]);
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
  preview: ({ projectId }) => <Preview projectId={projectId} />,
  knowledge: ({ projectId }) => <Knowledge projectId={projectId} />,
  triggers: ({ projectId }) => <Triggers projectId={projectId} />,
  efficiency: ({ projectId }) => <Efficiency projectId={projectId} />,
  subscriptions: () => <Subscriptions />,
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
