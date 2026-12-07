import { useState } from 'react';
import { ProjectSelector } from './components/ProjectSelector';
import type { ThemePreference } from './components/theme-preference';
import { AppShell } from './layouts/AppShell';
import { useRoute } from './layouts/nav';
import { SlideOverProvider } from './layouts/slide-over';
import { RoutePlaceholder } from './components/RoutePlaceholder';
import { ThemeSandbox } from './screens/ThemeSandbox';
import { TransportProvider } from './transport/react';
import type { RelaySocket } from './transport/ws';
import { TooltipProvider } from './ui/tooltip';

interface AppProps {
  readonly socket: RelaySocket;
  readonly themePreference: ThemePreference;
}

/** The web app: the shell around the page the location names. */
export function App({ socket, themePreference }: AppProps) {
  const route = useRoute();
  const [projectId, setProjectId] = useState<string | null>(null);
  return (
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <SlideOverProvider>
          <AppShell route={route} projectSelector={<ProjectSelector selected={projectId} onSelect={setProjectId} />}>
            {route === 'home' ? <ThemeSandbox themePreference={themePreference} /> : <RoutePlaceholder route={route} />}
          </AppShell>
        </SlideOverProvider>
      </TooltipProvider>
    </TransportProvider>
  );
}
