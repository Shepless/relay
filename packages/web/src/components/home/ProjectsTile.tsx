import { projectDisplayName } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { homeHref, navigate, projectHref, type ProjectScreen } from '../../layouts/nav';
import { messageOf } from '../../transport/error';
import { useLastReady, useTransport, useView } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { Badge, Monogram } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { ActionMenu } from '../relay/Menu';
import { EmptyState } from '../relay/Panel';
import { StatusDot, type StatusTone } from '../relay/Status';
import type { RemoveTarget } from '../RemoveProjectDialog';
import { headsByProject, highBadge } from './global-inbox-model';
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
}

const GLOBAL_INBOX_VIEW = { name: 'globalInbox' } as const;

export function ProjectsTile({ projects, error, onRetry, onRemove, setup }: ProjectsTileProps) {
  const inbox = useLastReady(useView(GLOBAL_INBOX_VIEW));
  if (projects?.length === 0) {
    return (
      <HomeTile title="Projects">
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
      <HomeTile title="Projects">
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
    <HomeTile title="Projects" count={projects.length}>
      <ul aria-label="Projects" className="flex flex-col">
        {projects.map((project) => (
          <ProjectRow
            key={project.projectId}
            project={project}
            // the Inbox's own count, so the two always agree
            high={inbox === null ? 0 : highBadge(inbox, projects, { projectId: project.projectId })}
            stale={heads.get(project.projectId)?.stale === true}
            onRemove={onRemove}
          />
        ))}
      </ul>
    </HomeTile>
  );
}

/** The one thing most worth saying about a project, with the engine's transition when it is mid-change. */
function statusOf({ summary, engine }: Project, stale: boolean): { readonly tone: StatusTone; readonly text: string } {
  if (engine === 'starting') return { tone: 'building', text: 'Starting' };
  if (engine === 'draining') return { tone: 'held', text: 'Stopping' };
  if (stale) return { tone: 'held', text: 'May be out of date' };
  const parts = [
    summary.active > 0 ? `${summary.active} building` : null,
    summary.queued > 0 ? `${summary.queued} queued` : null,
    summary.releaseReady > 0 ? 'Release ready' : null,
  ].filter((part) => part !== null);
  const tone = summary.active > 0 ? 'building' : summary.releaseReady > 0 ? 'needs_user' : summary.queued > 0 ? 'queued' : 'planned';
  return { tone, text: parts.length > 0 ? parts.join(', ') : 'Idle' };
}

const QUICK_LINKS: readonly { readonly screen: ProjectScreen; readonly label: string }[] = [
  { screen: 'lead', label: 'Lead' },
  { screen: 'work', label: 'Work' },
  { screen: 'settings', label: 'Settings' },
  { screen: 'architecture', label: 'Architecture' },
];

interface ProjectRowProps {
  readonly project: Project;
  readonly high: number;
  readonly stale: boolean;
  readonly onRemove: (target: RemoveTarget) => void;
}

function ProjectRow({ project, high, stale, onRemove }: ProjectRowProps) {
  const socket = useTransport();
  const { projectId, path, summary, iconUrl } = project;
  const title = projectDisplayName(summary.title, path);
  const status = statusOf(project, stale);
  const restart = () => {
    socket.call('global.projects.restartEngine', { projectId }).then(
      () => socket.pushToast({ tone: 'success', title: 'Engine restarted', body: title }),
      (error: unknown) => socket.pushToast({ tone: 'error', title: `Restart failed: ${title}`, body: messageOf(error) }),
    );
  };
  return (
    <li className="relative -mx-2 flex min-w-0 flex-col gap-1 px-2 py-2.5 not-first:border-t not-first:border-hairline hover:bg-secondary">
      <div className="flex min-w-0 items-center gap-2.5">
        <Monogram name={title} iconUrl={iconUrl} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col">
          <a href={projectHref(projectId, 'lead')} title={path} className="truncate rounded-sm text-sm leading-5 font-semibold after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-primary">{title}</a>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            <StatusDot tone={status.tone} />
            <span className="truncate">{status.text}</span>
          </span>
        </div>
        {high > 0 && (
          <Badge data-high className="bg-warning/12 text-warning">
            {high}
            <span className="sr-only"> high priority</span>
          </Badge>
        )}
        <ActionMenu
          label={`More actions for ${title}`}
          variant="ghost"
          size="sm"
          className="relative z-10"
          items={[
            { id: 'restart', label: 'Restart engine', icon: 'refresh-cw', onSelect: restart },
            { id: 'remove', label: 'Remove project…', icon: 'trash-2', destructive: true, onSelect: () => onRemove({ projectId, title, path: path ?? null }) },
          ]}
        />
      </div>
      <div className="flex min-w-0 items-center gap-2 pl-10">
        <nav aria-label={`${title} pages`} className="relative z-10 -ml-1.5 flex min-w-0 flex-1 flex-wrap gap-0.5">
          {QUICK_LINKS.filter(({ screen }) => screen !== 'architecture' || summary.architectureEnabled === true).map(({ screen, label }) => (
            <a key={screen} href={screen === 'architecture' ? projectHref(projectId, screen, { mode: 'architecture' }) : projectHref(projectId, screen)} className="touch-target rounded-sm px-1.5 py-1 text-xs font-medium text-muted-foreground hover:bg-selected hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary max-md:py-2 max-md:text-[13px] max-md:text-foreground">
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
