import { useState } from 'react';
import { AddProjectModal } from '../components/AddProjectModal';
import { GlobalSetupTile } from '../components/home/GlobalSetupTile';
import { HostTile } from '../components/home/HostTile';
import { MobileHostShortcuts } from '../components/home/MobileHostShortcuts';
import { NeedsYouStrip } from '../components/home/NeedsYouStrip';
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

const errorOf = (entry: { readonly status: string; readonly message?: string }): string | null =>
  entry.status === 'error' ? entry.message ?? null : null;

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
 * Home (`#/home`): a Bento of what needs the owner, every project, the subscriptions, usage, the host and global setup. It reads only host-wide views,
 * so opening it wakes no engine. Its header is the shell's: the command bar on desktop, the top bar on a phone.
 */
export function Home() {
  const { projects, projectsError, retryProjects, subscriptions, subscriptionsError } = useHomeViews();
  const phone = useMediaQuery(BELOW_DESKTOP);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  const firstRun = projects?.length === 0;
  return (
    <>
      <Page width="wide" gap={4}>
        {projects !== null && <NeedsYouStrip projects={projects} />}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-4 min-[77.5rem]:grid-cols-12">
          <ProjectsTile
            projects={projects}
            error={projectsError}
            onRetry={retryProjects}
            onRemove={setRemoving}
            setup={firstRun && <FirstRunSetup signedIn={subscriptions?.filter((each) => each.auth.signedIn).length ?? null} />}
            className={firstRun ? 'md:col-span-2 min-[77.5rem]:col-span-12' : 'md:col-span-2 min-[77.5rem]:col-span-7'}
          />
          {phone && <MobileHostShortcuts className="md:col-span-2" />}
          {!firstRun && (
            <SubscriptionsTile
              subscriptions={subscriptions}
              error={subscriptionsError}
              className="min-[77.5rem]:col-span-5"
            />
          )}
          {!firstRun && (
            <>
              <UsageTile className="min-[77.5rem]:col-span-5" />
              <HostTile className="min-[77.5rem]:col-span-4" />
              <GlobalSetupTile className="min-[77.5rem]:col-span-3" />
            </>
          )}
        </div>
      </Page>
      <AddProjectModal />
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
