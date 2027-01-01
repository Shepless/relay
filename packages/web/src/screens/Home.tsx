import type { RenderedSurface } from '@relay-v3/contract';
import { describeSurface } from '../transport/error';
import { useState } from 'react';
import { AddProjectModal } from '../components/AddProjectModal';
import { GlobalInboxTile } from '../components/home/GlobalInboxTile';
import { GlobalSetupTile } from '../components/home/GlobalSetupTile';
import { HomeQuickTaskModal } from '../components/home/HomeQuickTaskModal';
import { HostTile } from '../components/home/HostTile';
import { MobileHostShortcuts } from '../components/home/MobileHostShortcuts';
import { ProjectsTile } from '../components/home/ProjectsTile';
import { SubscriptionsTile } from '../components/home/SubscriptionsTile';
import { UsageTile } from '../components/home/UsageTile';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { StatusDot } from '../components/relay/Status';
import { Page } from '../components/relay/Templates';
import { useLastReady, useRetryView, useView } from '../transport/react';
import { BELOW_DESKTOP, useMediaQuery } from '../ui/use-media-query';

const PROJECTS_VIEW = { name: 'projects' } as const;
const SUBSCRIPTIONS_VIEW = { name: 'subscriptions' } as const;
const SERVER_VIEW = { name: 'server' } as const;

const errorOf = (entry: { readonly status: string; readonly failure?: unknown }): RenderedSurface | null =>
  entry.status === 'error' ? describeSurface(entry.failure) : null;

/** The host-wide views Home's tiles show; none of them wakes an engine. */
function useHomeViews() {
  const projectsEntry = useView(PROJECTS_VIEW);
  const subscriptionsEntry = useView(SUBSCRIPTIONS_VIEW);
  return {
    projects: useLastReady(projectsEntry)?.projects ?? null,
    projectsError: errorOf(projectsEntry),
    retryProjects: useRetryView(PROJECTS_VIEW),
    subscriptions: useLastReady(subscriptionsEntry)?.subscriptions,
    subscriptionsError: errorOf(subscriptionsEntry),
  };
}

/**
 * Home (`#/home`): the Inbox across every project beside the projects, subscriptions and host, then usage and global setup. It reads only host-wide views,
 * so opening it wakes no engine. Its header is the shell's: the command bar on desktop, the top bar on a phone.
 */
export function Home() {
  const { projects, projectsError, retryProjects, subscriptions, subscriptionsError } = useHomeViews();
  const phone = useMediaQuery(BELOW_DESKTOP);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  const firstRun = projects?.length === 0;
  const projectsTile = (
    <ProjectsTile
      projects={projects}
      error={projectsError}
      onRetry={retryProjects}
      onRemove={setRemoving}
      setup={firstRun && <FirstRunSetup signedIn={subscriptions?.filter((each) => each.auth.signedIn).length ?? null} />}
    />
  );
  return (
    <>
      <Page width="wide" gap={4}>
        {firstRun ? projectsTile : (
          <div className="grid grid-cols-1 gap-3 md:gap-4 min-[62.5rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] min-[62.5rem]:items-start">
            <div data-column="inbox" className="min-w-0">{projects !== null && <GlobalInboxTile projects={projects} />}</div>
            <div data-column="status" className="flex min-w-0 flex-col gap-3 md:gap-4">
              {projectsTile}
              {phone && <MobileHostShortcuts />}
              <SubscriptionsTile subscriptions={subscriptions} error={subscriptionsError} />
              <HostTile />
            </div>
          </div>
        )}
        {firstRun && phone && <MobileHostShortcuts />}
        {!firstRun && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-4">
            <UsageTile />
            <GlobalSetupTile />
          </div>
        )}
      </Page>
      <AddProjectModal />
      <HomeQuickTaskModal projects={projects} />
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}

/** With no projects there are no tiles to fill, so what is already set up is one line. */
function FirstRunSetup({ signedIn }: { readonly signedIn: number | null }) {
  const host = useLastReady(useView(SERVER_VIEW));
  return (
    <p className="m-0 flex flex-wrap justify-center gap-x-4 gap-y-1 pb-4 text-xs text-muted-foreground tabular-nums">
      {signedIn !== null && (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone={signedIn > 0 ? 'completed' : 'planned'} />
          {signedIn} {signedIn === 1 ? 'subscription' : 'subscriptions'} signed in
        </span>
      )}
      {host !== null && (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="completed" />
          Host ready, {Math.round((host.disk?.freeBytes ?? host.diskFreeBytes) / 1e9)} GB free
        </span>
      )}
    </p>
  );
}
