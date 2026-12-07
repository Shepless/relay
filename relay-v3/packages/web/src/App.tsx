import { useState } from 'react';
import { ProjectSelector } from './components/ProjectSelector';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { useRoute, type RouteId } from './layouts/nav';
import { SlideOverProvider } from './layouts/slide-over';
import { RoutePlaceholder } from './components/RoutePlaceholder';
import { LeadChat } from './screens/LeadChat';
import { Preview } from './screens/Preview';
import { ThemeSandbox } from './screens/ThemeSandbox';
import { TransportProvider } from './transport/react';
import type { RelaySocket } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';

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
            <Page route={route} projectId={projectId} themePreference={themePreference} />
          </AppShell>
        </SlideOverProvider>
      </TooltipProvider>
    </TransportProvider>
  );
}

function Page({ route, projectId, themePreference }: { readonly route: RouteId; readonly projectId: string | null; readonly themePreference: ThemePreference }) {
  if (route === 'lead' || (route === 'home' && projectId !== null)) return <LeadChat projectId={projectId} />;
  if (route === 'preview') return <Preview projectId={projectId} />;
  if (route === 'home' || route === 'system-settings') return <ThemeSandbox themePreference={themePreference} />;
  return <RoutePlaceholder route={route} />;
}
