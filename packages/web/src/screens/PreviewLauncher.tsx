import { projectDisplayName } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { LAUNCHER_GRID, LauncherCard, LauncherCardSkeleton, LauncherColumn, LinkButton } from '../components/preview/LauncherCard';
import { isLive, type Status } from '../components/preview/preview-state';
import { Button, IconButton } from '../components/relay/Button';
import { Callout } from '../components/relay/Extras';
import { EmptyState } from '../components/relay/Panel';
import { StatusDot } from '../components/relay/Status';
import { duration, useNow } from '../components/SliceStepTrack';
import { messageOf } from '../transport/error';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { RelayLogo } from '../ui/relay-logo';

const PROJECTS_VIEW = { name: 'projects' } as const;

type Action = 'start' | 'stop';
type Project = ViewValue<'projects'>['projects'][number];

interface ControlRequest {
  readonly projectId: string;
  readonly title: string;
  readonly action: Action;
  /** The run shown when the owner asked, so a newer one is told apart from it. */
  readonly startedAt: number | null;
}

interface Failure extends ControlRequest {
  readonly message: string;
}

/** Whether `status` still shows the run a finished Stop ended: the preview view follows the answer, so it can lag behind it. */
const showsStoppedRun = (status: Status, stopped: ControlRequest): boolean =>
  isLive(status.state) && (status.startedAt == null || status.startedAt === stopped.startedAt);

/** The map without `key`; the same map when it has none, so nothing re-renders. */
function without<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  return map.has(key) ? new Map([...map].filter(([each]) => each !== key)) : map;
}

/**
 * Start and Stop over every project: what is in flight, the stops done whose card has yet to show it, and the last
 * refusal. Only a card's latest action reports.
 */
function useLauncherControl() {
  const socket = useTransport();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [stopped, setStopped] = useState<ReadonlyMap<string, ControlRequest>>(new Map());
  const [failure, setFailure] = useState<Failure | null>(null);
  const latest = useRef(new Map<string, number>());
  const control = useCallback(
    (request: ControlRequest) => {
      const { projectId, action } = request;
      const key = `${projectId}:${action}`;
      const turn = (latest.current.get(projectId) ?? 0) + 1;
      latest.current.set(projectId, turn);
      setPending((now) => new Set(now).add(key));
      setStopped((now) => without(now, projectId));
      setFailure((now) => (now?.projectId === projectId ? null : now));
      socket
        .call('preview.control', { action }, projectId)
        .then(() => {
          if (action === 'stop' && latest.current.get(projectId) === turn) setStopped((now) => new Map(now).set(projectId, request));
        })
        .catch((error: unknown) => {
          // a start the owner has since stopped is no longer news
          if (latest.current.get(projectId) === turn) setFailure({ ...request, message: messageOf(error) });
        })
        .finally(() => setPending((now) => new Set([...now].filter((each) => each !== key))));
    },
    [socket],
  );
  const dismiss = useCallback(() => setFailure(null), []);
  const settle = useCallback((projectId: string) => setStopped((now) => without(now, projectId)), []);
  return { pending, stopped, failure, control, dismiss, settle };
}

type OnRunning = (projectId: string, running: boolean) => void;

interface CardProps {
  readonly project: Project;
  readonly offline: boolean;
  readonly starting: boolean;
  readonly stopping: boolean;
  /** The Stop that was done but may not show in the preview view yet. */
  readonly stopped: ControlRequest | undefined;
  readonly control: (request: ControlRequest) => void;
  readonly onSettled: (projectId: string) => void;
  readonly onRunning: OnRunning;
}

/** Follows one project's `preview` view, which the server serves itself: no engine wakes for it. */
function ProjectCard({ project, stopping, stopped, control, onSettled, onRunning, ...card }: CardProps) {
  const { projectId, path, iconUrl, summary } = project;
  const ref = { name: 'preview', projectId } as const;
  const view = useView(ref);
  const retry = useRetryView(ref);
  const status = useLastReady(view);
  const title = projectDisplayName(summary.title, path);
  const running = status?.state === 'running';
  const settling = stopped !== undefined && status !== null && showsStoppedRun(status, stopped);
  useEffect(() => {
    if (stopped !== undefined && !settling) onSettled(projectId);
  }, [onSettled, projectId, settling, stopped]);
  useEffect(() => {
    onRunning(projectId, running);
    return () => onRunning(projectId, false);
  }, [onRunning, projectId, running]);
  return (
    <li className="min-w-0">
      <LauncherCard
        {...card}
        stopping={stopping || settling}
        projectId={projectId}
        title={title}
        iconUrl={iconUrl}
        status={status}
        error={view.status === 'error' ? view.message : null}
        onRetry={retry}
        onControl={(action) => control({ projectId, title, action, startedAt: status?.startedAt ?? null })}
      />
    </li>
  );
}

/** How long ago the connection dropped, ticking while it stays down. */
function OfflineNotice() {
  const socket = useTransport();
  const [since] = useState(() => Date.now());
  const now = useNow(true);
  return (
    <div role="alert" className="mb-4">
      <Callout
        tone="destructive"
        icon="circle-alert"
        title="Can’t reach Relay"
        description={<span className="tabular-nums">Showing what was running {duration(now - since)} ago.</span>}
        actions={<Button icon="rotate-cw" onClick={() => socket.wake()}>Try again</Button>}
      />
    </div>
  );
}

interface LauncherHeaderProps {
  readonly relayHref: string;
  readonly offline: boolean;
  readonly running: number;
  readonly total: number;
}

/** Brand, host, how many previews run, and the way back to Relay; two lines on a phone. */
function LauncherHeader({ relayHref, offline, running, total }: LauncherHeaderProps) {
  return (
    <header className="border-b border-hairline bg-sidebar pt-[env(safe-area-inset-top)]">
      <LauncherColumn className="grid min-h-13 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-2 pt-1.5 pb-2.5 md:flex md:py-0">
        <RelayLogo className="size-5" />
        <h1 className="text-[15px] leading-5 font-semibold tracking-tight">Previews</h1>
        <LinkButton href={relayHref} variant="ghost" size="sm" iconRight="arrow-right" className="-mr-2.5 justify-self-end md:order-1 md:ml-2">Open Relay</LinkButton>
        <span className="col-span-2 truncate font-mono text-xs text-muted-foreground md:ml-1">{window.location.host}</span>
        <span role="status" className="flex items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums md:ml-auto md:text-[13px]">
          {offline ? <><StatusDot tone="planned" />Offline</> : total > 0 ? (
            <>
              <StatusDot tone={running > 0 ? 'completed' : 'planned'} />
              {running} running · {total} {total === 1 ? 'project' : 'projects'}
            </>
          ) : null}
        </span>
      </LauncherColumn>
    </header>
  );
}

interface FailureAlertProps {
  readonly failure: Failure;
  readonly offline: boolean;
  readonly onRetry: (request: ControlRequest) => void;
  readonly onDismiss: () => void;
}

/** A refused Start or Stop, kept in view while scrolling so it is seen from the last card on a phone. */
function FailureAlert({ failure, offline, onRetry, onDismiss }: FailureAlertProps) {
  const { message, ...request } = failure;
  const { title, action } = request;
  return (
    <div role="alert" className="sticky top-3 z-10 mb-4">
      <Callout
        tone="destructive"
        icon="circle-alert"
        title={`Couldn’t ${action} ${title}`}
        description={message}
        actions={
          <>
            <Button icon="rotate-cw" disabled={offline} aria-label={`Try again: ${action} ${title}`} onClick={() => onRetry(request)}>Try again</Button>
            <IconButton icon="x" label="Dismiss" onClick={onDismiss} />
          </>
        }
      />
    </div>
  );
}

interface PreviewLauncherProps {
  /** Where "Open Relay" goes: Relay's own host, or its Home on this one. */
  readonly relayHref: string;
  readonly offline: boolean;
}

/** Every project's preview on one page, to start, stop and open without opening its workspace. */
export function PreviewLauncher({ relayHref, offline }: PreviewLauncherProps) {
  const view = useView(PROJECTS_VIEW);
  const retry = useRetryView(PROJECTS_VIEW);
  const projects = useLastReady(view)?.projects ?? null;
  const { pending, stopped, failure, control, dismiss, settle } = useLauncherControl();
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const onRunning = useCallback<OnRunning>((projectId, isRunning) => {
    setRunning((current) => {
      if (current.has(projectId) === isRunning) return current;
      const next = new Set(current);
      if (isRunning) next.add(projectId);
      else next.delete(projectId);
      return next;
    });
  }, []);
  return (
    <div className="h-dvh min-w-0 overflow-y-auto bg-background text-[13px] leading-[18px] text-foreground">
      <LauncherHeader relayHref={relayHref} offline={offline} running={running.size} total={projects?.length ?? 0} />
      <main>
        <LauncherColumn className="pt-4 pb-8 md:pt-6 md:pb-10">
          {offline ? <OfflineNotice /> : null}
          {failure !== null ? <FailureAlert failure={failure} offline={offline} onRetry={control} onDismiss={dismiss} /> : null}
          {projects === null ? (
            view.status === 'error' ? (
              <EmptyState tone="error" icon="circle-alert" title="Couldn’t load projects" description={view.message} action={<Button icon="rotate-cw" onClick={retry}>Try again</Button>} />
            ) : (
              <div className={LAUNCHER_GRID} role="status" aria-busy="true" aria-label="Loading previews">
                <LauncherCardSkeleton />
                <LauncherCardSkeleton />
              </div>
            )
          ) : projects.length === 0 ? (
            <EmptyState icon="monitor-play" title="No projects yet" description="Add a project in Relay and you can start and open its preview from here." action={<LinkButton href={relayHref} variant="primary" iconRight="arrow-right">Open Relay</LinkButton>} />
          ) : (
            <ul className={LAUNCHER_GRID} aria-label="Project previews">
              {projects.map((project) => (
                <ProjectCard
                  key={project.projectId}
                  project={project}
                  offline={offline}
                  starting={pending.has(`${project.projectId}:start`)}
                  stopping={pending.has(`${project.projectId}:stop`)}
                  stopped={stopped.get(project.projectId)}
                  control={control}
                  onSettled={settle}
                  onRunning={onRunning}
                />
              ))}
            </ul>
          )}
        </LauncherColumn>
      </main>
    </div>
  );
}
