import { ChevronsUpDown } from 'lucide-react';
import { navigate, projectHref } from '../layouts/nav';
import { useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';

interface ProjectSelectorProps {
  readonly selected: string | null;
}

const PROJECTS_VIEW = { name: 'projects' } as const;

/** The top bar's project dropdown, fed by the host-wide `projects` view. */
export function ProjectSelector({ selected }: ProjectSelectorProps) {
  const view = useView(PROJECTS_VIEW);
  const projects = view.status === 'ready' ? view.value.projects : [];
  const chosen = projects.find((project) => project.projectId === selected);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="w-full justify-between" aria-label="Choose a project">
          <span className="truncate">{chosen ? titleOf(chosen) : 'Choose a project'}</span>
          <ChevronsUpDown className="opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width)">
        <DropdownMenuLabel>Projects</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {view.status === 'loading' && <Note>Loading projects…</Note>}
        {view.status === 'error' && <Note>{view.message}</Note>}
        {view.status === 'ready' && projects.length === 0 && <Note>No projects yet</Note>}
        <DropdownMenuRadioGroup value={selected ?? ''} onValueChange={(projectId) => navigate(projectHref(projectId, 'lead'))}>
          {projects.map((project) => (
            <DropdownMenuRadioItem key={project.projectId} value={project.projectId}>
              <span className="truncate">{titleOf(project)}</span>
              {project.summary.needs > 0 && (
                <Badge variant="warning" className="ml-auto">
                  {project.summary.needs}
                </Badge>
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const titleOf = (project: { readonly projectId: string; readonly summary: { readonly title: string } }): string => project.summary.title || project.projectId;

function Note({ children }: { readonly children: string }) {
  return <p className="px-2 py-1.5 text-sm text-muted-foreground">{children}</p>;
}
