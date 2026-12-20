import { Icon } from '../components/relay/Icon';
import { PageHeader } from '../components/relay/Shell';
import { WorkReleases } from '../components/WorkReleases';

/**
 * Releases (`#/p/<id>/releases`): the chosen project's releases on MasterDetail (desktop) or flat grouped rows with
 * URL-backed DrillPage push pages (mobile), over the live `releases` view.
 */
export function Releases({ projectId }: { readonly projectId: string }) {
  return (
    <WorkReleases
      projectId={projectId}
      header={(branch) => (
        <PageHeader
          title="Releases"
          meta={branch && (
            <>
              <Icon name="git-branch" size={14} />
              <span className="truncate">{branch}</span>
            </>
          )}
        />
      )}
    />
  );
}
