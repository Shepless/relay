import type { ReactNode } from 'react';
import { homeHref, navigate, projectHref, type ProjectScreen } from '../../layouts/nav';
import { messageOf } from '../../transport/error';
import { useLastReady, useTransport, useView } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { Monogram } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { ActionMenu } from '../relay/Menu';
import { EmptyState } from '../relay/Panel';
import { StatusDot, type StatusTone } from '../relay/Status';
import type { RemoveTarget } from '../RemoveProjectDialog';
import { headsByProject, waitingOn } from './global-inbox-model';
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

const GLOBAL_INBOX_VIEW = { name: 'globalInbox' } as const;

export function ProjectsTile({ projects, error, onRetry, onRemove, setup, className }: ProjectsTileProps) {
  const inbox = useLastReady(useView(GLOBAL_INBOX_VIEW));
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
  if (projects === null) {
    return (
      <HomeTile title="Projects" className={className ?? ''}>
        {error === null ? <ProjectsSkeleton /> : (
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
  const heads = headsByProject(inbox);
  return (
    <section aria-label="Projects" className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="flex min-h-7 items-center gap-2">
        <h2 className="m-0 text-[15px] leading-5 font-semibold tracking-tight">Projects</h2>
        <span className="text-muted-foreground tabular-nums">{projects.length}</span>
      </div>
      <ul aria-label="Projects" className="grid grid-cols-1 gap-3 md:grid-cols-2 min-[77.5rem]:grid-cols-4">
        {projects.map((project) => (
          <ProjectCard
            key={project.projectId}
            project={project}
            waiting={waitingOn(project, heads.get(project.projectId))}
            stale={heads.get(project.projectId)?.stale === true}
            onRemove={onRemove}
          />
        ))}
      </ul>
    </section>
  );
}

/** The one thing most worth saying about a project, with the engine's transition when it is mid-change. */
function statusOf({ summary, engine }: Project, waiting: number, stale: boolean): { readonly tone: StatusTone; readonly text: ReactNode } {
  if (engine === 'starting') return { tone: 'building', text: 'Starting' };
  if (engine === 'draining') return { tone: 'held', text: 'Stopping' };
  if (stale) return { tone: 'held', text: 'May be out of date' };
  if (waiting > 0) return { tone: 'needs_user', text: 'Waiting on you' };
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

interface ProjectCardProps {
  readonly project: Project;
  readonly waiting: number;
  readonly stale: boolean;
  readonly onRemove: (target: RemoveTarget) => void;
}

function ProjectCard({ project, waiting, stale, onRemove }: ProjectCardProps) {
  const socket = useTransport();
  const { projectId, path, summary, iconUrl } = project;
  const title = summary.title || projectId;
  const status = statusOf(project, waiting, stale);
  const counts = [
    { label: 'Building', value: summary.active },
    { label: 'Waiting on you', value: waiting },
    { label: 'Queued', value: summary.queued },
    { label: 'Ready releases', value: summary.releaseReady },
  ];
  const restart = () => {
    socket.call('global.projects.restartEngine', { projectId }).then(
      () => socket.pushToast({ tone: 'success', title: 'Engine restarted', body: title }),
      (error: unknown) => socket.pushToast({ tone: 'error', title: `Restart failed: ${title}`, body: messageOf(error) }),
    );
  };
  return (
    <li className="relative flex min-w-0 flex-col gap-3 rounded-lg border border-edge bg-card px-4 pt-3.5 pb-2 hover:bg-secondary">
      <div className="flex min-w-0 items-center gap-2.5">
        <Monogram name={title} iconUrl={iconUrl} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col">
          <a href={projectHref(projectId, 'lead')} title={path} className="truncate rounded-sm text-sm leading-5 font-semibold after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-primary">{title}</a>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            <StatusDot tone={status.tone} />
            <span className="truncate">{status.text}</span>
          </span>
        </div>
        <ActionMenu
          label={`More actions for ${title}`}
          variant="ghost"
          size="sm"
          className="relative z-10"
          items={[
            { id: 'restart', label: 'Restart engine', icon: 'refresh-cw', onSelect: restart },
            { id: 'remove', label: 'Remove project…', icon: 'trash-2', destructive: true, onSelect: () => onRemove({ projectId, title: summary.title || null, path: path ?? null }) },
          ]}
        />
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-5 gap-y-1 text-xs tabular-nums">
        {counts.map(({ label, value }) => (
          <div key={label} data-count={label} className="flex min-w-0 justify-between gap-2">
            <dt className="truncate text-muted-foreground">{label}</dt>
            <dd className={cn('m-0', value > 0 ? 'font-semibold text-foreground' : 'text-muted-foreground')}>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-auto flex min-w-0 items-center gap-2 border-t border-hairline pt-1.5">
        <nav aria-label={`${title} pages`} className="relative z-10 -ml-1.5 flex min-w-0 flex-1 flex-wrap gap-0.5">
          {QUICK_LINKS.filter(({ screen }) => screen !== 'architecture' || summary.architectureEnabled === true).map(({ screen, label }) => (
            <a key={screen} href={projectHref(projectId, screen)} className="touch-target rounded-sm px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-selected hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary max-md:py-2 max-md:text-[13px] max-md:text-foreground">
              {label}
            </a>
          ))}
        </nav>
        <Button variant="ghost" size="sm" className="relative z-10 shrink-0" aria-label={`New quick task in ${title}`} onClick={() => navigate(homeHref({ task: projectId }), { replace: true })}>Task</Button>
      </div>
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
