import { splitDetails } from '@relay-v3/contract';
import type { PreviewAdapterKind } from '@relay-v3/contract';
import { useId, type ComponentProps, type ReactNode } from 'react';
import { projectHref } from '../../layouts/nav';
import { Button as UiButton } from '../../ui/button';
import { cn } from '../../ui/cn';
import { Badge, Monogram } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon, type IconName } from '../relay/Icon';
import { StatusDot } from '../relay/Status';
import { duration, useNow } from '../SliceStepTrack';
import { isFirstRun, openableUrl, RUN_STATE, type Status } from './preview-state';

/** The launcher's centred column, shared by its header and body. */
export function LauncherColumn({ className, ...rest }: ComponentProps<'div'>) {
  return <div className={cn('mx-auto w-full max-w-[1080px] px-4 md:px-6', className)} {...rest} />;
}

export const LAUNCHER_GRID = 'grid grid-cols-1 gap-3 md:auto-rows-fr md:grid-cols-2 md:gap-4';

interface LinkButtonProps {
  readonly href: string;
  readonly variant: 'primary' | 'outline' | 'ghost';
  readonly icon?: IconName;
  readonly iconRight?: IconName;
  /** Opens in a new tab. */
  readonly external?: boolean;
  readonly label?: string;
  readonly size?: 'sm' | 'md';
  readonly className?: string;
  readonly children: ReactNode;
}

/** A link drawn as a button: it goes somewhere, so it stays an anchor. */
export function LinkButton({ href, variant, icon, iconRight, external, label, size = 'md', className, children }: LinkButtonProps) {
  return (
    <UiButton asChild variant={variant} size={size} className={className}>
      <a href={href} aria-label={label} {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}>
        {icon ? <Icon name={icon} size={14} /> : null}
        {children}
        {iconRight ? <Icon name={iconRight} size={14} /> : null}
      </a>
    </UiButton>
  );
}

const KIND_LABEL: Readonly<Record<PreviewAdapterKind, string>> = {
  'web-process': 'Local dev server',
  'web-compose': 'Docker Compose',
  console: 'Console',
  external: 'External',
};

/** The address shown under a project's name: where its preview is, or the command a console runs. */
function addressLabel({ config, publicUrl }: Status): string {
  if (config?.kind === 'console') return config.command;
  return publicUrl?.replace(/^https?:\/\//, '').replace(/\/$/, '') ?? '';
}

function StatusLine({ status, stopping, offline }: { readonly status: Status; readonly stopping: boolean; readonly offline: boolean }) {
  const { state } = status;
  if (isFirstRun(status)) return <span className="whitespace-nowrap text-muted-foreground">Not configured</span>;
  const strong = !offline && (stopping || state !== 'stopped');
  let mark = <StatusDot tone={RUN_STATE[state].tone} />;
  let word: string = RUN_STATE[state].word;
  if (offline) {
    if (state === 'running' || state === 'starting') {
      mark = <StatusDot tone="planned" />;
      word = state === 'running' ? 'Was running' : 'Was starting';
    }
  } else if (stopping) {
    mark = <StatusDot tone="held" />;
    word = 'Stopping…';
  } else if (state === 'starting') {
    mark = (
      <span className="inline-flex text-info">
        <Icon name="loader-circle" size={14} className="motion-reduce:hidden" />
        <Icon name="circle-play" size={14} className="motion-safe:hidden" />
      </span>
    );
    word = 'Starting…';
  }
  return (
    <span role="status" className="inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
      {mark}
      <span className={cn(strong && 'font-medium text-foreground')}>{word}</span>
    </span>
  );
}

function Uptime({ startedAt }: { readonly startedAt: number }) {
  const now = useNow(true);
  return <span>Up {duration(now - startedAt)}</span>;
}

/** What a preview is doing, in its own words: how long it has run, the step it is on, or how many services it has. */
function activityOf(status: Status, stopping: boolean, offline: boolean): ReactNode {
  const { state, startedAt } = status;
  if (stopping) return null;
  if (state === 'starting') return startingStepOf(status);
  if (state === 'running') return offline || startedAt == null ? null : <Uptime startedAt={startedAt} />;
  return servicesOf(status);
}

/** The step a start is on, as its adapter names it. */
function startingStepOf({ config, steps }: Status): string {
  return steps?.find((step) => step.state === 'running')?.label ?? (config?.kind === 'web-compose' ? 'Starting containers…' : 'Starting…');
}

/** How many services a stopped preview brings up, when more than one. */
function servicesOf({ config, services }: Status): string | null {
  const count = config?.kind === 'web-process' ? config.services.length : services.length;
  return count > 1 ? `${count} services` : null;
}

/** What the card says beside the kind of preview: its activity and pin, or why it failed. */
function Detail({ status, stopping, offline }: { readonly status: Status; readonly stopping: boolean; readonly offline: boolean }) {
  if (status.state === 'failed') {
    const why = (status.lastError == null ? null : splitDetails(status.lastError).sentence) ?? (status.lastExitCode == null ? 'The preview failed' : `Exited with code ${status.lastExitCode}`);
    return <span className="min-w-0 wrap-anywhere text-destructive">{why}</span>;
  }
  const activity = activityOf(status, stopping, offline);
  if (activity === null && !status.pinned) return null;
  return (
    <span className="inline-flex min-w-0 items-center gap-2 tabular-nums">
      {activity}
      {status.pinned ? <Badge variant="outline"><Icon name="pin" size={12} />Pinned</Badge> : null}
    </span>
  );
}

const ACTION = 'flex-1 @min-[420px]:min-w-21 @min-[420px]:flex-none';

interface ActionsProps {
  readonly projectId: string;
  readonly title: string;
  readonly status: Status;
  readonly starting: boolean;
  readonly stopping: boolean;
  readonly offline: boolean;
  readonly onControl: (action: 'start' | 'stop') => void;
}

function OpenAction({ projectId, title, status, stopping, offline }: ActionsProps) {
  const live = status.state === 'running' && !stopping && !offline;
  if (live && status.surface === 'console') {
    return <LinkButton href={projectHref(projectId, 'preview')} variant="primary" iconRight="arrow-right" label={`Open in Relay: ${title}`} className={ACTION}>Open in Relay</LinkButton>;
  }
  const url = live ? openableUrl(status.url) : null;
  if (url !== null) return <LinkButton href={url} variant="primary" icon="external-link" external label={`Open ${title} preview in a new tab`} className={ACTION}>Open</LinkButton>;
  return <Button icon="external-link" disabled aria-label={`Open ${title} preview`} className={ACTION}>Open</Button>;
}

function Actions(props: ActionsProps) {
  const { projectId, title, status, starting, stopping, offline, onControl } = props;
  if (isFirstRun(status)) {
    return <LinkButton href={projectHref(projectId, 'preview')} variant="outline" icon="sliders-horizontal" label={`Configure in Relay: ${title} preview`} className={ACTION}>Configure in Relay</LinkButton>;
  }
  const stoppable = stopping || status.state === 'running' || status.state === 'starting';
  return (
    <>
      {stoppable ? (
        <Button icon="square" loading={stopping} disabled={offline} aria-label={`Stop ${title}`} className={ACTION} onClick={() => onControl('stop')}>Stop</Button>
      ) : (
        <Button icon="play" loading={starting} disabled={offline} aria-label={`Start ${title}`} className={ACTION} onClick={() => onControl('start')}>Start</Button>
      )}
      <OpenAction {...props} />
    </>
  );
}

const CARD = '@container flex h-full min-w-0 flex-col justify-between gap-4 rounded-lg border border-edge bg-card p-4 md:px-5';
const HEAD = 'grid grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-x-3';
const FOOT = 'flex flex-col gap-3 @min-[420px]:flex-row @min-[420px]:items-center @min-[420px]:justify-between @min-[420px]:gap-4';
const META = 'flex min-h-5 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-muted-foreground @min-[420px]:min-h-10 @min-[420px]:flex-col @min-[420px]:flex-nowrap @min-[420px]:items-start @min-[420px]:justify-center';

interface LauncherCardProps extends Omit<ActionsProps, 'status'> {
  readonly iconUrl: string | null | undefined;
  /** Null until the preview has been read; `error` then says why it could not be. */
  readonly status: Status | null;
  readonly error: string | null;
  readonly onRetry: () => void;
}

/** One project's preview: its state, what runs it, and Start/Stop and Open. Its size holds while it loads. */
export function LauncherCard({ iconUrl, status, error, onRetry, ...actions }: LauncherCardProps) {
  const headingId = useId();
  const { title, stopping, offline } = actions;
  return (
    <article className={CARD} aria-labelledby={headingId}>
      <div className={HEAD}>
        <span className="row-span-2"><Monogram name={title} iconUrl={iconUrl} size="lg" /></span>
        <h2 id={headingId} className="truncate text-sm leading-5 font-semibold">{title}</h2>
        {status ? <StatusLine status={status} stopping={stopping} offline={offline} /> : error === null ? <Skeleton className="h-2.5 w-16" /> : <span className="text-muted-foreground">Unavailable</span>}
        <span className="col-span-2 col-start-2 min-h-[18px] truncate font-mono text-xs leading-[18px] text-muted-foreground">{status ? addressLabel(status) : null}</span>
      </div>
      <div className={FOOT}>
        {status ? (
          <>
            <div className={META}>
              <span>{isFirstRun(status) ? 'No preview recipe yet' : KIND_LABEL[status.adapter]}</span>
              {isFirstRun(status) ? null : <Detail status={status} stopping={stopping} offline={offline} />}
            </div>
            <div className="flex gap-2 @min-[420px]:shrink-0"><Actions {...actions} status={status} /></div>
          </>
        ) : error === null ? <FootSkeleton /> : (
          <>
            <div className={META}><span className="wrap-anywhere text-destructive">{error}</span></div>
            <div className="flex gap-2"><Button icon="rotate-cw" className={ACTION} aria-label={`Try again: ${title}`} onClick={onRetry}>Try again</Button></div>
          </>
        )}
      </div>
    </article>
  );
}

function FootSkeleton() {
  return (
    <>
      <div className={cn(META, '@min-[420px]:gap-2.5')}>
        <Skeleton className="h-2.5 w-26" />
        <Skeleton className="h-2 w-18" />
      </div>
      <div className="flex gap-2">
        <Skeleton className="h-9 flex-1 md:h-8 @min-[420px]:w-21 @min-[420px]:flex-none" />
        <Skeleton className="h-9 flex-1 md:h-8 @min-[420px]:w-21 @min-[420px]:flex-none" />
      </div>
    </>
  );
}

/** The card's shape before the projects are known. */
export function LauncherCardSkeleton() {
  return (
    <div className={CARD}>
      <div className={HEAD}>
        <Skeleton className="row-span-2 size-9 rounded-md" />
        <Skeleton className="h-2.5 w-1/3" />
        <Skeleton className="h-2.5 w-16" />
        <Skeleton className="col-span-2 col-start-2 my-[5px] h-2 w-3/5" />
      </div>
      <div className={FOOT}><FootSkeleton /></div>
    </div>
  );
}
