import { Check, ChevronDown, Home, Plus } from 'lucide-react';
import { useState } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Separator } from '../ui/separator';
import { ProjectMonogram } from './ProjectMonogram';

const PROJECTS_VIEW = { name: 'projects' } as const;

const titleOf = (project: { readonly projectId: string; readonly summary: { readonly title: string } }): string => project.summary.title || project.projectId;

const ROW = 'flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The top bar's one-line context switcher: Home or the project the owner is in (the one Settings was opened from, on
 * Settings), and a popover to hop to Home or another project. Fed by the host-wide `projects` view, so it wakes no engine.
 */
export function ContextSwitcher({ selected }: { readonly selected: string | null }) {
  const view = useView(PROJECTS_VIEW);
  const last = useLastReady(view);
  const projects = last?.projects ?? [];
  const chosen = projects.find((project) => project.projectId === selected);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle === '' ? projects : projects.filter((project) => titleOf(project).toLowerCase().includes(needle));
  const note = noteOf(last === null ? view : null, projects.length, shown.length);
  // Setting `open` directly does not fire `onOpenChange`, so the filter is cleared here too.
  const go = (href: string) => {
    setOpen(false);
    setQuery('');
    navigate(href);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" className="w-full justify-between gap-2 px-2 text-sidebar-foreground" aria-label="Switch context">
          {chosen === undefined ? <Home className="size-4 shrink-0 text-muted-foreground" /> : <ProjectMonogram projectId={chosen.projectId} title={titleOf(chosen)} />}
          <span className="truncate">{chosen === undefined ? 'Home' : titleOf(chosen)}</span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-1 p-1.5 text-sm">
        <p className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">Switch context</p>
        <button type="button" className={ROW} onClick={() => go(homeHref())}>
          <Home className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1 truncate">Home</span>
          {chosen === undefined && <Check className="size-4 shrink-0 text-primary" aria-label="Current" />}
        </button>
        <div className="flex items-center gap-2 px-2 pt-1.5">
          <span className="text-[11px] font-semibold tracking-wider text-muted-foreground">PROJECTS</span>
          <Separator className="flex-1" />
        </div>
        <Input aria-label="Find a project" placeholder="Find a project…" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8" />
        <ul aria-label="Projects" className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
          {note !== null && <Note>{note}</Note>}
          {shown.map((project) => (
            <li key={project.projectId}>
              <button type="button" className={cn(ROW, project.projectId === chosen?.projectId && 'bg-accent/50')} onClick={() => go(projectHref(project.projectId, 'lead'))}>
                <ProjectMonogram projectId={project.projectId} title={titleOf(project)} />
                <span className="flex-1 truncate">{titleOf(project)}</span>
                {project.summary.needs > 0 && <Badge variant="warning" size="xs" shape="pill">Needs you</Badge>}
                {project.projectId === chosen?.projectId && <Check className="size-4 shrink-0 text-primary" aria-label="Current" />}
              </button>
            </li>
          ))}
        </ul>
        <Separator />
        <button type="button" className={ROW} onClick={() => go(homeHref({ add: '1' }))}>
          <Plus className="size-4 shrink-0 text-muted-foreground" />
          Add project
        </button>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Why the project list is empty, if it is: loading or failed before the first read (`unread`), none yet, or none
 * matching the filter. Once read, a reconnect keeps the last list rather than a note.
 */
function noteOf(unread: ReturnType<typeof useView<typeof PROJECTS_VIEW>> | null, total: number, matching: number): string | null {
  if (unread?.status === 'loading') return 'Loading projects…';
  if (unread?.status === 'error') return unread.message;
  if (total === 0) return 'No projects yet';
  return matching === 0 ? 'No projects match' : null;
}

function Note({ children }: { readonly children: string }) {
  return <li className="px-2 py-1.5 text-sm text-muted-foreground">{children}</li>;
}
