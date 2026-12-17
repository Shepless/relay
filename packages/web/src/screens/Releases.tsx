import { WorkReleases } from '../components/WorkReleases';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';

/**
 * Releases (`#/releases`): the chosen project's releases, those awaiting the owner first, then those in flight, then
 * the shipped ones, over the live `releases` view.
 */
export function Releases({ projectId }: { readonly projectId: string }) {
  return (
    <>
      <PageHeader title="Releases" />
      <Page width="narrow" gap={4}>
        <WorkReleases projectId={projectId} />
      </Page>
    </>
  );
}
