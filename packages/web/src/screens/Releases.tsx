import { useState } from 'react';
import { Icon } from '../components/relay/Icon';
import { WorkReleases } from '../components/WorkReleases';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';

/**
 * Releases (`#/releases`): the chosen project's releases, those awaiting the owner first, then those in flight, then
 * the shipped ones, over the live `releases` view.
 */
export function Releases({ projectId }: { readonly projectId: string }) {
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <Page width="narrow" gap={4}>
        <WorkReleases projectId={projectId} footer={footer} header={(branch) => (
          <PageHeader title="Releases" meta={branch && <>
            <Icon name="git-branch" size={14} />
            <span className="truncate">{`Releases to ${branch}`}</span>
          </>} />
        )} />
      </Page>
      <div ref={setFooter} className="shrink-0 empty:hidden" />
    </>
  );
}
