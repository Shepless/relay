import type { ReactNode } from 'react';
import { homeHref, navigate, projectHref, type ProjectScreen } from '../../layouts/nav';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { Monogram } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { ActionMenu } from '../relay/Menu';
import { EmptyState } from '../relay/Panel';
import { StatusDot, type StatusTone } from '../relay/Status';
import type { RemoveTarget } from '../RemoveProjectDialog';
import { HomeTile } from './HomeTile';

type Project = ViewValue<'projects'>['projects'][number];

interface ProjectsTileProps {
  /** Null while loading or failed. */
  readonly projects: readonly Project[] | null;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onRemove: (target: RemoveTarget) => void;
  /** The first run's one line of what is already set up. */
  readonly setup?: ReactNode;
  readonly className?: string;
}

export function ProjectsTile({ projects, error, onRetry, onRemove, setup, className }: ProjectsTileProps) {
  if (projects?.length === 0) {
    return (
      <HomeTile title="Projects" className={className ?? ''}>
        <EmptyState
          icon="plus"
          title="No projects yet"
          description="Add a folder you already have, or start a new repository. Relay keeps each project’s roadmap, chats and releases."
          action={<Button variant="primary" icon="plus" onClick={() => navigate(homeHref({ add: '1' }), { replace: true })}>Add project</Button>}
        />
        {setup}
      </HomeTile>
    );
  }
  return (
    <HomeTile title="Projects" count={projects?.length} className={className ?? ''}>
      {projects !== null ? (
        <ul aria-label="Projects" className="-mx-2 flex flex-1 flex-col md:-mx-3">
          {projects.map((project) => <ProjectRow key={project.projectId} project={project} onRemove={onRemove} />)}
        </ul>
      ) : error === null ? <ProjectsSkeleton /> : (
        <EmptyState
          tone="error"
          icon="circle-alert"
          title="Couldn’t load projects"
          description={error}
          action={<Button icon="rotate-cw" onClick={onRetry}>Try again</Button>}
        />
      )}
    </HomeTile>
  );
}

/** The one thing most worth saying about a project, with the engine's transition when it is mid-change. */
function statusOf({ summary, engine }: Project): { readonly tone: StatusTone; readonly text: ReactNode } {
  if (engine === 'starting') return { tone: 'building', text: 'Starting' };
  if (engine === 'draining') return { tone: 'held', text: 'Stopping' };
  if (summary.needs > 0) return { tone: 'needs_user', text: 'Waiting on you' };
  if (summary.active > 0) return { tone: 'building', text: <><b className="font-semibold text-foreground">{summary.active}</b> building</> };
  if (summary.releaseReady > 0) return { tone: 'needs_user', text: 'Release ready' };
  if (summary.queued > 0) return { tone: 'queued', text: <><b className="font-semibold text-foreground">{summary.queued}</b> queued</> };
  return { tone: 'planned', text: 'Idle' };
}

const QUICK_LINKS: readonly { readonly screen: ProjectScreen; readonly label: string }[] = [
  { screen: 'lead', label: 'Lead' },
  { screen: 'work', label: 'Work' },
  { screen: 'settings', label: 'Settings' },
  { screen: 'architecture', label: 'Architecture' },
];

function ProjectRow({ project, onRemove }: { readonly project: Project; readonly onRemove: (target: RemoveTarget) => void }) {
  const socket = useTransport();
  const { projectId, path, summary, iconUrl } = project;
  const title = summary.title || projectId;
  const status = statusOf(project);
  const restart = () => {
    socket.call('global.projects.restartEngine', { projectId }).then(
      () => socket.pushToast({ tone: 'success', title: 'Engine restarted', body: title }),
      (error: unknown) => socket.pushToast({ tone: 'error', title: `Restart failed: ${title}`, body: messageOf(error) }),
    );
  };
  return (
    <li className="relative grid min-h-15 flex-1 grid-cols-[2.25rem_minmax(0,1fr)_2rem] content-center items-center gap-x-3 rounded-md px-2 py-2 not-first:before:absolute not-first:before:inset-x-2 not-first:before:top-0 not-first:before:h-px not-first:before:bg-hairline hover:bg-secondary md:grid-cols-[2.25rem_minmax(0,1fr)_auto_2rem] md:px-3 md:not-first:before:left-15 md:not-first:before:right-3 min-[77.5rem]:grid-cols-[2.25rem_minmax(0,1fr)_7.25rem_15.25rem_2rem]">
      <span className="col-start-1 row-span-2 row-start-1 md:row-span-1"><Monogram name={title} iconUrl={iconUrl} size="lg" /></span>
      <div className="col-start-2 row-start-1 flex min-w-0 flex-col">
        <a href={projectHref(projectId, 'lead')} className="truncate rounded-sm text-[13px] leading-[18px] font-medium after:absolute after:inset-0 hover:underline focus-visible:outline-2 focus-visible:outline-primary">{title}</a>
        {path !== undefined && <span className="hidden truncate font-mono text-xs leading-[18px] text-muted-foreground md:block">{path}</span>}
      </div>
      <span className="col-start-2 row-start-2 flex min-w-0 items-center gap-2 text-xs text-muted-foreground tabular-nums md:col-start-3 md:row-start-1 md:text-[13px]">
        <StatusDot tone={status.tone} />
        <span className="truncate">{status.text}</span>
      </span>
      <nav aria-label={`${title} pages`} className="relative z-10 col-span-full row-start-3 -ml-2 flex flex-wrap gap-0.5 md:col-start-2 md:col-end-[-1] md:row-start-2 min-[77.5rem]:col-start-4 min-[77.5rem]:col-end-5 min-[77.5rem]:row-start-1 min-[77.5rem]:ml-0">
        {QUICK_LINKS.filter(({ screen }) => screen !== 'architecture' || summary.architectureEnabled === true).map(({ screen, label }) => (
          <a key={screen} href={projectHref(projectId, screen)} className="touch-target rounded-sm px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-selected hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary max-md:py-2 max-md:text-[13px] max-md:text-foreground">
            {label}
          </a>
        ))}
      </nav>
      <ActionMenu
        label={`More actions for ${title}`}
        variant="ghost"
        size="sm"
        className="relative z-10 col-start-3 row-span-2 row-start-1 md:col-start-4 md:row-span-1 min-[77.5rem]:col-start-5"
        items={[
          { id: 'restart', label: 'Restart engine', icon: 'refresh-cw', onSelect: restart },
          { id: 'remove', label: 'Remove project…', icon: 'trash-2', destructive: true, onSelect: () => onRemove({ projectId, title: summary.title || null, path: path ?? null }) },
        ]}
      />
    </li>
  );
}

const SKELETON_WIDTHS = [['w-2/5', 'w-3/5'], ['w-1/3', 'w-1/2'], ['w-1/2', 'w-2/3']] as const;

function ProjectsSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading projects" className="flex flex-col">
      {SKELETON_WIDTHS.map(([titleW, subW], index) => (
        <div key={index} className={cn('flex min-h-15 items-center gap-3', index > 0 && 'border-t border-hairline')}>
          <Skeleton className="size-9 rounded-md" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className={cn('h-2.5', titleW)} />
            <Skeleton className={cn('h-2', subW)} />
          </div>
        </div>
      ))}
    </div>
  );
}
