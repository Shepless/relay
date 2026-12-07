import { lazy, Suspense, useState } from 'react';
import { ProjectSelector } from './components/ProjectSelector';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { useRoute, type RouteId } from './layouts/nav';
import { SlideOverProvider } from './layouts/slide-over';
import { RoutePlaceholder } from './components/RoutePlaceholder';
import { TransportProvider } from './transport/react';
import type { RelaySocket } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';

// Each screen is its own chunk, fetched the first time it is shown: the shell paints without any screen's code.
const LeadChat = lazy(() => import('./screens/LeadChat').then((module) => ({ default: module.LeadChat })));
const Preview = lazy(() => import('./screens/Preview').then((module) => ({ default: module.Preview })));
const Subscriptions = lazy(() => import('./screens/Subscriptions').then((module) => ({ default: module.Subscriptions })));
const ThemeSandbox = lazy(() => import('./screens/ThemeSandbox').then((module) => ({ default: module.ThemeSandbox })));

interface AppProps {
  readonly socket: RelaySocket;
  readonly themePreference: ThemePreference;
}

/**
 * The web app: the shell around the page the location names. Home is the chosen project's Lead chat; with no project
 * chosen it is the Theme & Component page, which System settings always shows.
 */
export function App({ socket, themePreference }: AppProps) {
  const route = useRoute();
  const [projectId, setProjectId] = useState<string | null>(null);
  return (
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <SlideOverProvider>
          <AppShell route={route} projectSelector={<ProjectSelector selected={projectId} onSelect={setProjectId} />}>
            <Suspense fallback={null}>
              <Page route={route} projectId={projectId} themePreference={themePreference} />
            </Suspense>
          </AppShell>
        </SlideOverProvider>
      </TooltipProvider>
    </TransportProvider>
  );
}

function Page({ route, projectId, themePreference }: { readonly route: RouteId; readonly projectId: string | null; readonly themePreference: ThemePreference }) {
  if (route === 'lead' || (route === 'home' && projectId !== null)) return <LeadChat projectId={projectId} />;
  if (route === 'preview') return <Preview projectId={projectId} />;
  if (route === 'subscriptions') return <Subscriptions />;
  if (route === 'home' || route === 'system-settings') return <ThemeSandbox themePreference={themePreference} />;
  return <RoutePlaceholder route={route} />;
}
