import { effectiveUsagePercent, quotaWindowsFor, type QuotaWindow, type Subscription } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { AddProjectModal } from '../components/AddProjectModal';
import { formatAccountParts, formatQuotaWindow, resetNote } from '../components/format-tokens';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { Monogram, PlanBadge } from '../components/relay/Badge';
import { BrandIcon } from '../components/relay/BrandIcon';
import { brandOfProvider } from '../components/relay/brands';
import { Button, IconButton } from '../components/relay/Button';
import { Skeleton, TextLink } from '../components/relay/Extras';
import { Icon } from '../components/relay/Icon';
import { Column, Text } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot, type StatusTone } from '../components/relay/Status';
import { Page } from '../components/relay/Templates';
import { shownVersion } from '../layouts/AppShell';
import { homeHref, navigate, openSettings, projectHref } from '../layouts/nav';
import { useLastReady, useRetryView, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const PROJECTS_VIEW = { name: 'projects' } as const;
const SUBSCRIPTIONS_VIEW = { name: 'subscriptions' } as const;
const SERVER_VIEW = { name: 'server' } as const;

type Project = ViewValue<'projects'>['projects'][number];

/** Hairline inset to the title column past the 36px leading tile (`px-4 + size-9 + gap-3` mobile, `px-3 + size-9 + gap-3` desktop). */
const TILE_DIVIDER = 'before:left-16 md:before:left-15';
const HOST_DIVIDER = 'before:left-4';

const titleOf = (project: Project): string => project.summary.title || project.projectId;
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
const openAdd = () => navigate(homeHref({ add: '1' }), { replace: true });
const openServer = () => openSettings('server');
const openUpdates = () => openSettings('server', 'updates');
const openSubscriptions = () => openSettings('subscriptions');

const Count = ({ children }: { readonly children: ReactNode }) => <b className="font-semibold text-foreground tabular-nums">{children}</b>;

/**
 * Home (`#/home`): what needs the owner across projects, every project, subscriptions, and the host at a glance. It reads only
 * the host-wide projects, subscriptions and server views, so opening it wakes no engine. The host summary sits in the desktop
 * top bar and as the last flat group on a phone; either way only its own component subscribes to `server`.
 */
export function Home() {
  const entry = useView(PROJECTS_VIEW);
  const retryProjects = useRetryView(PROJECTS_VIEW);
  const projects = useLastReady(entry)?.projects ?? null;
  const phone = useMediaQuery(BELOW_MD);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  return (
    <>
      <HomeHeader phone={phone} />
      <Page gap={4}>
        {projects !== null && <NeedsYou projects={projects} phone={phone} />}
        {/* No projects: the page EmptyState sits directly in Page so it fills and centres the whole view. */}
        {projects !== null && projects.length === 0 ? <NoProjects /> : (
          <ProjectsSection
            projects={projects}
            phone={phone}
            error={entry.status === 'error' ? entry.message : null}
            onRetry={retryProjects}
            onRemove={setRemoving}
          />
        )}
        <SubscriptionSummary />
        {phone && <HostPanel />}
      </Page>
      <AddProjectModal />
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}

function HomeHeader({ phone }: { readonly phone: boolean }) {
  if (phone) {
    return (
      <PageHeader
        title="Home"
        actions={<IconButton icon="plus" label="Add project" variant="ghost" size="md" onClick={openAdd} className="text-foreground" />}
      />
    );
  }
  return (
    <PageHeader
      title="Home"
      meta={<HostMeta />}
      actions={(
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="ghost" size="sm" icon="server" onClick={openServer}>Server &amp; Updates</Button>
          <Button variant="primary" size="sm" icon="plus" onClick={openAdd}>Add project</Button>
        </div>
      )}
    />
  );
}

interface ProjectsSectionProps {
  readonly projects: readonly Project[] | null;
  readonly phone: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onRemove: (target: RemoveTarget) => void;
}

function ProjectsSection({ projects, phone, error, onRetry, onRemove }: ProjectsSectionProps) {
  return (
    <FlatGroup label="Projects" count={projects?.length} className="max-md:-mx-4">
      {projects === null ? (
        error === null ? <ProjectsSkeleton /> : (
          <EmptyState
            tone="error"
            size="page"
            icon="circle-alert"
            title="Couldn’t load projects"
            description={error}
            action={<Button icon="rotate-cw" onClick={onRetry}>Try again</Button>}
          />
        )
      ) : (
        <FlatList aria-label="Projects">
          {projects.map((project) => (
            <ProjectRow
              key={project.projectId}
              project={project}
              phone={phone}
              onRemove={() => onRemove({ projectId: project.projectId, title: project.summary.title || null, path: project.path ?? null })}
            />
          ))}
        </FlatList>
      )}
    </FlatGroup>
  );
}

/** Where the owner is wanted, one flat row per project and reason; absent when nothing is. */
function NeedsYou({ projects, phone }: { readonly projects: readonly Project[]; readonly phone: boolean }) {
  const rows = projects.flatMap((project) => [
    ...(project.summary.needs > 0 ? [{ project, key: 'lead', text: `Lead is waiting on ${plural(project.summary.needs, 'decision', 'decisions')}`, go: 'Open Lead', href: projectHref(project.projectId, 'lead') }] : []),
    ...(project.summary.releaseReady > 0 ? [{ project, key: 'releases', text: `${plural(project.summary.releaseReady, 'release is', 'releases are')} ready`, go: 'Releases', href: projectHref(project.projectId, 'releases') }] : []),
  ]);
  if (rows.length === 0) return null;
  return (
    <FlatGroup label="Needs you" count={rows.length} tone="needs_user" className="max-md:-mx-4">
      <FlatList aria-label="Needs you">
        {rows.map((row) => {
          const title = titleOf(row.project);
          return (
            <FlatListRow key={`${row.project.projectId}/${row.key}`} className={TILE_DIVIDER}>
              <a
                href={row.href}
                className="touch-row grid min-h-11 min-w-0 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:active:bg-foreground/12 md:px-3 md:py-1.5"
              >
                <Monogram name={title} size="lg" />
                {phone ? (
                  <>
                    <Column gap={0} className="min-w-0">
                      <span className="truncate text-[13px] leading-[18px] font-medium">{title}</span>
                      <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums">{row.text}</span>
                    </Column>
                    <span className="inline-flex items-center">
                      <Icon name="chevron-right" className="text-muted-foreground" />
                      <span className="sr-only">{row.go}</span>
                    </span>
                  </>
                ) : (
                  <>
                    <span className="flex min-w-0 items-baseline gap-1.5 text-[13px] leading-[18px]">
                      <span className="min-w-0 truncate font-medium">{title}</span>
                      <span aria-hidden className="shrink-0 text-xs text-muted-foreground">·</span>
                      <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">{row.text}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium">
                      {row.go}
                      <Icon name="arrow-right" size={14} className="text-muted-foreground" />
                    </span>
                  </>
                )}
              </a>
            </FlatListRow>
          );
        })}
      </FlatList>
    </FlatGroup>
  );
}

const ENGINE: Readonly<Record<Project['engine'], { readonly label: string; readonly tone: StatusTone; readonly note: string | null }>> = {
  active: { label: 'active', tone: 'completed', note: null },
  starting: { label: 'starting', tone: 'building', note: 'Starting' },
  draining: { label: 'stopping', tone: 'held', note: 'Stopping' },
  cold: { label: 'cold', tone: 'planned', note: null },
};

/** One engine dot and one concise activity line, stated once per project with no pill soup. */
function ProjectActivity({ project }: { readonly project: Project }) {
  const { summary, engine } = project;
  const meta = ENGINE[engine];
  const parts: ReactNode[] = [];
  if (meta.note !== null) parts.push(meta.note);
  if (summary.needs > 0) parts.push(<><Count>{summary.needs}</Count> waiting on you</>);
  if (summary.releaseReady > 0) parts.push(<><Count>{summary.releaseReady}</Count> release ready</>);
  if (summary.active > 0) parts.push(<><Count>{summary.active}</Count> building</>);
  if (summary.queued > 0) parts.push(<><Count>{summary.queued}</Count> queued</>);
  const items = parts.length === 0 ? ['Idle'] : parts;
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs leading-[18px] text-muted-foreground tabular-nums md:text-[13px]">
      <StatusDot tone={meta.tone} label={`Engine ${meta.label}`} />
      <span className="min-w-0 truncate">
        {items.map((item, at) => (
          <span key={at}>
            {at > 0 && <span aria-hidden> · </span>}
            {item}
          </span>
        ))}
      </span>
    </span>
  );
}

/** A project row: tile, title and path (or activity on phone) open Lead chat; `⋯` holds Remove project…. */
function ProjectRow({ project, phone, onRemove }: { readonly project: Project; readonly phone: boolean; readonly onRemove: () => void }) {
  const title = titleOf(project);
  return (
    <FlatListRow className={cn('group/row', TILE_DIVIDER)}>
      <div className="touch-row relative grid min-h-13 min-w-0 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 max-md:active:bg-foreground/12 md:grid-cols-[2.25rem_minmax(0,1fr)_minmax(0,15rem)_auto] md:px-3 md:py-1.5">
        <Monogram name={title} size="lg" />
        <Column gap={0} className="min-w-0">
          <a
            href={projectHref(project.projectId, 'lead')}
            className="truncate rounded-sm text-[13px] leading-[18px] font-medium outline-none after:absolute after:inset-0 hover:underline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-primary md:after:rounded-md"
          >
            {title}
          </a>
          {phone ? (
            <ProjectActivity project={project} />
          ) : (
            project.path !== undefined && <span className="truncate text-xs leading-[18px] text-muted-foreground">{project.path}</span>
          )}
        </Column>
        {!phone && <ProjectActivity project={project} />}
        <ActionMenu
          label={`More actions for ${title}`}
          variant="ghost"
          size="sm"
          className="relative z-10 md:opacity-0 md:transition-opacity md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100 md:aria-expanded:opacity-100"
          items={[{ id: 'remove', label: 'Remove project…', icon: 'trash-2', destructive: true, onSelect: onRemove }]}
        />
      </div>
    </FlatListRow>
  );
}

function ProjectsSkeleton() {
  const widths = [
    ['w-2/5', 'w-3/5'],
    ['w-1/3', 'w-1/2'],
    ['w-1/2', 'w-2/3'],
  ] as const;
  return (
    <div role="status" aria-busy="true" aria-label="Loading projects">
      <FlatList aria-label="Loading projects">
        {widths.map(([titleW, subW], index) => (
          <FlatListRow key={index} className={cn(TILE_DIVIDER, 'hover:bg-transparent focus-within:bg-transparent')}>
            <div className="grid min-h-13 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 md:grid-cols-[2.25rem_minmax(0,1fr)_10rem] md:px-3 md:py-1.5">
              <Skeleton className="size-9 rounded-md" />
              <div className="flex min-w-0 flex-col gap-1.5">
                <Skeleton className={cn('h-2.5', titleW)} />
                <Skeleton className={cn('h-2', subW)} />
              </div>
              <Skeleton className="h-2.5 w-10 md:w-full" />
            </div>
          </FlatListRow>
        ))}
      </FlatList>
    </div>
  );
}

function NoProjects() {
  return (
    <EmptyState
      size="page"
      icon="plus"
      title="No projects yet"
      description="Add a folder you already have, or start a new repository. Relay keeps each project’s roadmap, chats and releases."
      action={<Button variant="primary" icon="plus" onClick={openAdd}>Add project</Button>}
    />
  );
}

type MeterTone = 'primary' | 'warning' | 'destructive';

const meterTone = (percent: number): MeterTone => (percent >= 95 ? 'destructive' : percent >= 80 ? 'warning' : 'primary');

const METER_FILL: Readonly<Record<MeterTone, string>> = {
  primary: 'bg-primary',
  warning: 'bg-warning',
  destructive: 'bg-destructive',
};

const METER_TEXT: Readonly<Record<MeterTone, string>> = {
  primary: 'text-foreground',
  warning: 'text-warning',
  destructive: 'text-destructive',
};

function QuotaMeter({ label, percent }: { readonly label: string; readonly percent: number }) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  const tone = meterTone(value);
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={100}
      data-tone={tone}
      className="h-1.5 overflow-hidden rounded-full bg-track"
    >
      <div className={cn('h-full rounded-full', METER_FILL[tone])} style={{ width: `${value}%` }} />
    </div>
  );
}

function SubscriptionSummary() {
  const entry = useView(SUBSCRIPTIONS_VIEW);
  const subscriptions = useLastReady(entry)?.subscriptions;
  const now = Date.now();
  return (
    <FlatGroup
      label="Subscriptions"
      count={subscriptions?.length}
      actions={<Button variant="ghost" size="sm" iconRight="arrow-right" onClick={openSubscriptions}>Manage</Button>}
      className="max-md:-mx-4"
    >
      {entry.status === 'error' && subscriptions === undefined ? (
        <div role="alert" className="flex items-center gap-2 px-4 py-2.5 text-xs text-destructive md:px-0">
          <Icon name="circle-alert" size={14} className="shrink-0" />
          <span className="min-w-0 wrap-anywhere">{entry.message}</span>
        </div>
      ) : subscriptions === undefined ? (
        <SubscriptionsSkeleton />
      ) : subscriptions.length === 0 ? (
        <div className="px-4 py-2.5 md:px-0">
          <Text variant="small" muted>No subscriptions configured</Text>
        </div>
      ) : (
        <FlatList aria-label="Subscriptions">
          {subscriptions.map((subscription) => (
            <SubscriptionRow key={subscription.id} subscription={subscription} now={now} />
          ))}
        </FlatList>
      )}
    </FlatGroup>
  );
}

function SubscriptionsSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading subscription usage">
      <FlatList aria-label="Loading subscription usage">
        <FlatListRow className={cn(TILE_DIVIDER, 'hover:bg-transparent focus-within:bg-transparent')}>
          <div className="grid min-h-13 grid-cols-[2.25rem_minmax(0,1fr)] items-center gap-3 px-4 py-2.5 md:grid-cols-[2.25rem_minmax(0,14rem)_minmax(0,1fr)] md:px-3">
            <Skeleton className="size-9 rounded-md" />
            <div className="flex min-w-0 flex-col gap-1.5">
              <Skeleton className="h-2.5 w-2/5" />
              <Skeleton className="h-2 w-3/5" />
            </div>
            <Skeleton className="hidden h-1.5 w-full rounded-full md:block" />
          </div>
        </FlatListRow>
      </FlatList>
    </div>
  );
}

function SubscriptionRow({ subscription, now }: { readonly subscription: Subscription; readonly now: number }) {
  const { label, auth, providerKey, quotaWindows } = subscription;
  const windows = quotaWindowsFor(providerKey, quotaWindows);
  const accountParts = formatAccountParts(auth.account, false, !auth.signedIn);
  const account = accountParts.length > 0 ? accountParts.join(' · ') : null;
  const subtitle = auth.signedIn ? (account ? `${account} · signed in` : 'Signed in') : account;
  return (
    <FlatListRow className={cn(TILE_DIVIDER, 'hover:bg-transparent focus-within:bg-transparent')}>
      <div className="grid grid-cols-[2.25rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2 px-4 py-2.5 tabular-nums md:grid-cols-[2.25rem_minmax(0,14rem)_minmax(0,1fr)] md:gap-y-0 md:px-3">
        <BrandIcon name={brandOfProvider(providerKey)} size={18} tile />
        <Column gap={0} className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium">{label}</span>
            {auth.signedIn && <PlanBadge plan={auth.account?.plan} />}
          </div>
          {subtitle !== null && <span className="truncate text-xs leading-[18px] text-muted-foreground">{subtitle}</span>}
        </Column>
        <div className="col-span-full flex min-w-0 flex-col gap-2 md:col-span-1">
          {!auth.signedIn ? (
            <div className="flex min-h-8 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Icon name="key-round" size={14} className="shrink-0" />
              <span>Signed out</span>
              <span aria-hidden>·</span>
              <TextLink arrow onClick={openSubscriptions}>Sign in</TextLink>
            </div>
          ) : subscription.status === 'error' ? (
            <div className="flex min-h-8 items-center gap-2 text-xs text-muted-foreground">
              <Icon name="circle-alert" size={14} className="shrink-0 text-destructive" />
              <span className="min-w-0 wrap-anywhere">{subscription.lastError ?? 'Usage unavailable'}</span>
            </div>
          ) : windows.length === 0 ? (
            <div className="flex min-h-8 items-center text-xs text-muted-foreground">No usage reported yet</div>
          ) : (
            windows.map((window) => (
              <QuotaWindowRow key={window.id} subscriptionLabel={label} window={window} now={now} />
            ))
          )}
        </div>
      </div>
    </FlatListRow>
  );
}

function QuotaWindowRow({ subscriptionLabel, window, now }: { readonly subscriptionLabel: string; readonly window: QuotaWindow; readonly now: number }) {
  const name = window.scope === null ? window.label : `${window.label} · ${window.scope}`;
  const quota = formatQuotaWindow(window, effectiveUsagePercent([window], now) ?? 0, now);
  const reset = resetNote(window, now);
  const tone = quota.percent === null ? 'primary' : meterTone(quota.percent);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-xs leading-[18px] md:grid-cols-[minmax(0,8.125rem)_minmax(0,1fr)_5.75rem_minmax(0,8.125rem)] md:gap-3">
        <span className="truncate text-muted-foreground">{name}</span>
        {quota.percent !== null ? (
          <div className="col-span-full md:col-span-1">
            <QuotaMeter label={`${subscriptionLabel} · ${name}`} percent={quota.percent} />
          </div>
        ) : (
          <span className="hidden md:block" aria-hidden />
        )}
        <span className={cn('col-start-2 row-start-1 text-right text-[13px] font-semibold md:col-start-auto md:row-start-auto', METER_TEXT[tone])}>
          {quota.text}
        </span>
        {reset !== null ? (
          <span className="col-span-full truncate text-muted-foreground md:col-span-1 md:text-right">{reset}</span>
        ) : (
          <span className="hidden md:block" aria-hidden />
        )}
      </div>
      {quota.detail !== null && <span className="text-xs leading-[18px] text-muted-foreground wrap-anywhere">{quota.detail}</span>}
    </div>
  );
}

const gb = (bytes: number): string => `${Math.round(bytes / 1e9)} GB`;

/** The version, engines, CPU, disk and update target shared by the desktop header meta and mobile Host group. */
function hostFacts(host: ViewValue<'server'>) {
  return {
    version: <>Relay <Count>{shownVersion(host.version)}</Count></>,
    rest: [
      ...(host.engines !== undefined ? [<><Count>{host.engines.active}/{host.engines.total}</Count> engines</>] : []),
      ...(host.cpu !== undefined ? [<>CPU <Count>{Math.round(host.cpu.percent)}%</Count></>] : []),
      <><Count>{gb(host.disk?.freeBytes ?? host.diskFreeBytes)}</Count> free</>,
    ],
    updateVersion: host.updateAvailable === null ? null : shownVersion(host.updateAvailable),
  };
}

/** The host line while the `server` view loads; labelled here because a Skeleton is decoration. */
function HostSkeleton() {
  return <span role="status" aria-label="Loading host status"><Skeleton className="h-2.5 w-40" /></span>;
}

function HostLine({ facts }: { readonly facts: ReturnType<typeof hostFacts> }) {
  return (
    <span className="min-w-0 truncate">
      {facts.version}
      {facts.rest.map((fact, at) => (
        <span key={at}>
          <span aria-hidden className="opacity-60"> · </span>
          {fact}
        </span>
      ))}
    </span>
  );
}

/** The host at a glance for a desktop top bar, from the `server` view; the rest lives in Settings → Server & Updates. */
function HostMeta() {
  const entry = useView(SERVER_VIEW);
  const host = useLastReady(entry);
  const facts = host === null ? null : hostFacts(host);
  return (
    <span role="region" aria-label="Host" className="flex min-w-0 items-center gap-2 text-xs tabular-nums">
      {host === null && entry.status === 'error' && <span>Host status unavailable</span>}
      {host === null && entry.status !== 'error' && <HostSkeleton />}
      {facts !== null && (
        <>
          <HostLine facts={facts} />
          {facts.updateVersion !== null && (
            <button
              type="button"
              onClick={openUpdates}
              className="inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-full border border-primary/30 bg-primary/16 px-2.5 text-xs font-semibold whitespace-nowrap text-primary tabular-nums transition-colors hover:bg-primary/24 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              {`Update to ${facts.updateVersion}`}
              <Icon name="arrow-right" size={14} />
            </button>
          )}
        </>
      )}
    </span>
  );
}

/** The host at a glance for a phone: the page's last flat group with optional update row and Server & Updates link. */
function HostPanel() {
  const entry = useView(SERVER_VIEW);
  const host = useLastReady(entry);
  const facts = host === null ? null : hostFacts(host);
  return (
    <FlatGroup label="Host" className="max-md:-mx-4">
      <FlatList aria-label="Host">
        {facts?.updateVersion != null && (
          <FlatListRow className={HOST_DIVIDER}>
            <button
              type="button"
              onClick={openUpdates}
              className="touch-row flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary active:bg-foreground/12"
            >
              <Column gap={0} className="min-w-0 flex-1">
                <span className="truncate text-[13px] leading-[18px] font-medium text-primary">{`Update available · ${facts.updateVersion}`}</span>
                <span className="truncate text-xs leading-[18px] text-muted-foreground">Install from Server &amp; Updates</span>
              </Column>
              <Icon name="chevron-right" className="shrink-0 text-muted-foreground" />
            </button>
          </FlatListRow>
        )}
        <FlatListRow className={HOST_DIVIDER}>
          <button
            type="button"
            onClick={openServer}
            className="touch-row flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary active:bg-foreground/12"
          >
            <Column gap={0} className="min-w-0 flex-1">
              <span className="truncate text-[13px] leading-[18px] font-medium">Server &amp; Updates</span>
              <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums">
                {host === null && entry.status === 'error' && 'Host status unavailable'}
                {host === null && entry.status !== 'error' && <HostSkeleton />}
                {facts !== null && <HostLine facts={facts} />}
              </span>
            </Column>
            <Icon name="chevron-right" className="shrink-0 text-muted-foreground" />
          </button>
        </FlatListRow>
      </FlatList>
    </FlatGroup>
  );
}
