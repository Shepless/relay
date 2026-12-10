import { AlertCircle, ArrowRight, ArrowUpCircle, FolderPlus, MoreHorizontal, Plus } from 'lucide-react';
import { useState } from 'react';
import { AddProjectModal } from '../components/AddProjectModal';
import { ProjectMonogram } from '../components/ProjectMonogram';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { shownVersion } from '../layouts/AppShell';
import { homeHref, navigate, projectHref, settingsHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Skeleton } from '../ui/skeleton';

const PROJECTS_VIEW = { name: 'projects' } as const;
const SERVER_VIEW = { name: 'server' } as const;

type Project = ViewValue<'projects'>['projects'][number];

const titleOf = (project: Project): string => project.summary.title || project.projectId;
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
const openAdd = () => navigate(homeHref({ add: '1' }), { replace: true });

/**
 * Home (`#/home`): what needs the owner across projects, every project, and the host at a glance. It reads only the
 * host-wide `projects` and `server` views, so opening it wakes no engine.
 */
export function Home() {
  const entry = useView(PROJECTS_VIEW);
  const projects = useLastReady(entry)?.projects ?? null;
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-3 py-4 md:px-6 md:py-6">
      <h1 className="sr-only">Home</h1>
      {projects !== null && <NeedsYou projects={projects} />}
      <section aria-labelledby="home-projects" className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <h2 id="home-projects" className="text-[15px] font-semibold">Projects</h2>
          {projects !== null && projects.length > 0 && <Badge variant="secondary">{projects.length}</Badge>}
        </div>
        <ProjectsBody projects={projects} error={entry.status === 'error' ? entry.message : null} onRemove={setRemoving} />
      </section>
      <HostStrip />
      <AddProjectModal />
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </div>
  );
}

/** The projects as cards ending in Add project, or why there are none to show. */
function ProjectsBody({ projects, error, onRemove }: { readonly projects: readonly Project[] | null; readonly error: string | null; readonly onRemove: (target: RemoveTarget) => void }) {
  if (projects === null) return error === null ? <ProjectsSkeleton /> : <LoadFailed message={error} />;
  if (projects.length === 0) return <NoProjects />;
  return (
    <ul aria-label="Projects" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {projects.map((project) => (
        <li key={project.projectId} className="min-w-0">
          <ProjectCard project={project} onRemove={() => onRemove({ projectId: project.projectId, path: project.path ?? null })} />
        </li>
      ))}
      <li className="min-w-0">
        <button type="button" onClick={openAdd} className="flex min-h-36 w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-input text-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <Plus className="size-4" />Add project
        </button>
      </li>
    </ul>
  );
}

function LoadFailed({ message }: { readonly message: string }) {
  return (
    <Card role="alert" className="border-destructive/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><AlertCircle className="size-4 text-destructive" />Couldn’t load projects</CardTitle>
        <CardDescription>{message}</CardDescription>
      </CardHeader>
    </Card>
  );
}

/** Where the owner is wanted, one row per project and reason; absent when nothing is. */
function NeedsYou({ projects }: { readonly projects: readonly Project[] }) {
  const rows = projects.flatMap((project) => [
    ...(project.summary.needs > 0 ? [{ project, key: 'lead', text: `Lead is waiting on ${plural(project.summary.needs, 'decision', 'decisions')}`, go: 'Open Lead', href: projectHref(project.projectId, 'lead') }] : []),
    ...(project.summary.releaseReady > 0 ? [{ project, key: 'releases', text: `${plural(project.summary.releaseReady, 'release is', 'releases are')} ready`, go: 'Releases', href: projectHref(project.projectId, 'releases') }] : []),
  ]);
  if (rows.length === 0) return null;
  return (
    <Card role="region" aria-label="Needs you" className="gap-0 overflow-hidden border-status-needs-user/30 py-0">
      <div className="flex items-center gap-2 border-b px-3.5 py-2.5 text-[13px] font-semibold">
        <AlertCircle className="size-4 text-status-needs-user" />Needs you<Badge variant="warning">{rows.length}</Badge>
      </div>
      <ul className="divide-y">
        {rows.map((row) => (
          <li key={`${row.project.projectId}/${row.key}`}>
            <a href={row.href} className="flex min-w-0 items-center gap-2.5 px-3.5 py-2.5 outline-none hover:bg-accent focus-visible:bg-accent">
              <ProjectMonogram projectId={row.project.projectId} title={titleOf(row.project)} />
              <span className="min-w-0 flex-1 truncate text-sm"><b>{titleOf(row.project)}</b> <span className="text-muted-foreground">· {row.text}</span></span>
              <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary">{row.go}<ArrowRight className="size-3.5" /></span>
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const ENGINE: Readonly<Record<Project['engine'], { readonly label: string; readonly dot: string }>> = {
  active: { label: 'Active', dot: 'bg-success' },
  starting: { label: 'Starting', dot: 'bg-info' },
  draining: { label: 'Stopping', dot: 'bg-warning' },
  cold: { label: 'Cold', dot: 'border-[1.5px] border-muted-foreground' },
};

/** A project: its tile, name and folder open its Lead chat; `⋯` holds Remove; below, its engine, what it needs and its work. */
function ProjectCard({ project, onRemove }: { readonly project: Project; readonly onRemove: () => void }) {
  const { summary } = project;
  const title = titleOf(project);
  const engine = ENGINE[project.engine];
  const quiet = summary.needs + summary.releaseReady + summary.active + summary.queued === 0;
  return (
    <Card className="relative gap-3 p-3.5 hover:border-input">
      <div className="flex min-w-0 items-start gap-3">
        <ProjectMonogram projectId={project.projectId} title={title} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <a href={projectHref(project.projectId, 'lead')} className="truncate text-[14.5px] font-semibold outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50">{title}</a>
          {project.path !== undefined && <span className="truncate font-mono text-xs text-muted-foreground" title={project.path}>{project.path}</span>}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="relative z-10 -mt-1 -mr-1.5 size-7" aria-label={`More actions for ${title}`}><MoreHorizontal /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem variant="destructive" onSelect={onRemove}>Remove project…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className={cn('size-[7px] rounded-full', engine.dot)} />{engine.label}</span>
        {summary.needs > 0 && <Badge variant="warning">Needs you</Badge>}
        {summary.releaseReady > 0 && <Badge variant="highlight">Release ready</Badge>}
        {quiet && <Badge variant="secondary">Idle</Badge>}
      </div>
      <div className="flex gap-3.5 border-t pt-2.5 text-xs text-muted-foreground">
        <span><b className="font-semibold text-foreground tabular-nums">{summary.active}</b> building</span>
        <span><b className="font-semibold text-foreground tabular-nums">{summary.queued}</b> queued</span>
      </div>
    </Card>
  );
}

function ProjectsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading projects" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {[0, 1, 2].map((at) => <Skeleton key={at} className="h-32 rounded-xl" />)}
    </div>
  );
}

function NoProjects() {
  return (
    <Card className="items-center gap-2.5 px-5 py-10 text-center">
      <span className="grid size-11 place-items-center rounded-xl bg-accent text-muted-foreground"><FolderPlus className="size-5" /></span>
      <b>No projects yet</b>
      <p className="max-w-sm text-sm text-muted-foreground">Add a folder you already have, or start a new repository. Relay keeps each project’s roadmap, chats and releases.</p>
      <Button onClick={openAdd}><Plus />Add project</Button>
    </Card>
  );
}

const gb = (bytes: number): string => `${Math.round(bytes / 1e9)} GB`;

/** The host at a glance, from the `server` view; the rest lives in Settings → Server & Updates. */
function HostStrip() {
  const entry = useView(SERVER_VIEW);
  const host = useLastReady(entry);
  return (
    <Card role="region" aria-label="Host" className="flex-row flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5 text-[12.5px] text-muted-foreground">
      {host === null && entry.status === 'error' && <span>Host status unavailable</span>}
      {host === null && entry.status !== 'error' && <Skeleton aria-label="Loading host status" className="h-2.5 w-40" />}
      {host !== null && (
        <>
          <span>Relay <b className="font-mono font-semibold text-foreground">{shownVersion(host.version)}</b></span>
          {host.updateAvailable !== null && (
            <a href={settingsHref('server')} className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 font-medium text-primary hover:underline"><ArrowUpCircle className="size-3.5" />Update to {shownVersion(host.updateAvailable)}</a>
          )}
          {host.engines !== undefined && <span>Engines <b className="font-semibold text-foreground tabular-nums">{host.engines.active}/{host.engines.total}</b> active</span>}
          {host.cpu !== undefined && <span>CPU <b className="font-semibold text-foreground tabular-nums">{Math.round(host.cpu.percent)}%</b></span>}
          <span>Disk <b className="font-semibold text-foreground tabular-nums">{gb(host.disk?.freeBytes ?? host.diskFreeBytes)}</b> free</span>
        </>
      )}
      <a href={settingsHref('server')} className="ml-auto font-medium whitespace-nowrap text-primary hover:underline">Server &amp; Updates →</a>
    </Card>
  );
}
