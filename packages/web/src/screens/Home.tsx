import { projectHref } from '../layouts/nav';
import { useView } from '../transport/react';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Skeleton } from '../ui/skeleton';

const PROJECTS_VIEW = { name: 'projects' } as const;

/** Home (`#/home`): every project, each opening on its Lead chat. Read from the host-wide `projects` view, so no engine wakes. */
export function Home() {
  const view = useView(PROJECTS_VIEW);
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-3 py-4 md:px-6 md:py-5">
      <h1 className="text-lg font-semibold">Projects</h1>
      {view.status === 'loading' && (
        <div aria-busy="true" aria-label="Loading projects" className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((at) => <Skeleton key={at} className="h-20 rounded-xl" />)}
        </div>
      )}
      {view.status === 'error' && (
        <Card role="alert" className="border-destructive/40">
          <CardHeader>
            <CardTitle>Couldn’t load projects</CardTitle>
            <CardDescription>{view.message}</CardDescription>
          </CardHeader>
        </Card>
      )}
      {view.status === 'ready' && view.value.projects.length === 0 && (
        <Card>
          <CardHeader>
            <CardTitle>No projects yet</CardTitle>
            <CardDescription>Add a project to start: Relay keeps each one’s roadmap, chats and releases.</CardDescription>
          </CardHeader>
        </Card>
      )}
      {view.status === 'ready' && view.value.projects.length > 0 && (
        <ul aria-label="Projects" className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {view.value.projects.map((project) => (
            <li key={project.projectId} className="min-w-0">
              <a href={projectHref(project.projectId, 'lead')} className="block rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <Card className="hover:bg-accent/40">
                  <CardHeader>
                    <CardTitle className="truncate">{project.summary.title || project.projectId}</CardTitle>
                    {project.path !== undefined && <CardDescription className="truncate font-mono text-xs">{project.path}</CardDescription>}
                  </CardHeader>
                </Card>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
