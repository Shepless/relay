import { WorkReleases } from '../components/WorkReleases';

/**
 * Releases (`#/releases`): the chosen project's releases, those awaiting the owner or held first, over the live
 * `releases` view the Work screen's Releases tab shares.
 */
export function Releases({ projectId }: { readonly projectId: string }) {
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-4 px-3 py-4 md:p-5">
      <h1 className="sr-only">Releases</h1>
      <WorkReleases projectId={projectId} />
    </div>
  );
}
