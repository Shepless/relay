import { WorkReleases } from '../components/WorkReleases';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';

/**
 * Releases (`#/releases`): the chosen project's releases, those awaiting the owner or held first, over the live
 * `releases` view the Work screen's Releases tab shares.
 */
export function Releases({ projectId }: { readonly projectId: string | null }) {
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Releases</CardTitle>
            <CardDescription>Choose a project in the sidebar to see its releases.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-4 px-3 py-4 md:p-5">
      <h1 className="sr-only">Releases</h1>
      <WorkReleases projectId={projectId} />
    </div>
  );
}
