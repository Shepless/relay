import { effectiveUsagePercent, quotaWindowsFor, type Subscription } from '@relay-v3/contract';
import { formatQuotaWindow, resetNote } from '../components/format-tokens';
import { Progress } from '../components/relay/Form';
import { useState, type ReactNode } from 'react';
import { AddProjectModal } from '../components/AddProjectModal';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { Monogram, Badge } from '../components/relay/Badge';
import { ActionMenu } from '../components/relay/Menu';
import { Button } from '../components/relay/Button';
import { Section, Skeleton, TextLink } from '../components/relay/Extras';
import { Icon } from '../components/relay/Icon';
import { Grid, Column, Row, Text } from '../components/relay/Layout';
import { Card, EmptyState, Panel, PanelRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusBadge, StatusDot, StatusIcon, type StatusTone } from '../components/relay/Status';
import { Page } from '../components/relay/Templates';
import { shownVersion } from '../layouts/AppShell';
import { homeHref, navigate, openSettings, projectHref } from '../layouts/nav';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const PROJECTS_VIEW = { name: 'projects' } as const;
const SUBSCRIPTIONS_VIEW = { name: 'subscriptions' } as const;
const SERVER_VIEW = { name: 'server' } as const;

type Project = ViewValue<'projects'>['projects'][number];

const titleOf = (project: Project): string => project.summary.title || project.projectId;
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
const openAdd = () => navigate(homeHref({ add: '1' }), { replace: true });
const openServer = () => openSettings('server');
const openSubscriptions = () => openSettings('subscriptions');

/**
 * Home (`#/home`): what needs the owner across projects, every project, and the host at a glance. It reads only the
 * host-wide projects, subscriptions and server views, so opening it wakes no engine. The host strip is the top bar's meta on a
 * desktop and the page's last panel on a phone; either way only its own component subscribes to `server`.
 */
export function Home() {
  const entry = useView(PROJECTS_VIEW);
  const projects = useLastReady(entry)?.projects ?? null;
  const phone = useMediaQuery(BELOW_MD);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  return (
    <>
      {phone ? <PageHeader title="Home" /> : <PageHeader title="Home" meta={<HostMeta />} actions={<TextLink arrow onClick={openServer}>Server &amp; Updates</TextLink>} />}
      <Page gap={4}>
        {projects !== null && <NeedsYou projects={projects} phone={phone} />}
        {/* No projects: the page EmptyState sits directly in Page so it fills and centres the whole view. */}
        {projects !== null && projects.length === 0 ? <NoProjects /> : (
          <Section title="Projects" {...(projects !== null ? { count: projects.length } : {})}>
            <ProjectsBody projects={projects} phone={phone} error={entry.status === 'error' ? entry.message : null} onRemove={setRemoving} />
          </Section>
        )}
        <SubscriptionSummary phone={phone} />
        {phone && <HostPanel />}
      </Page>
      <AddProjectModal />
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}

interface ProjectsBodyProps {
  readonly projects: readonly Project[] | null;
  readonly phone: boolean;
  readonly error: string | null;
  readonly onRemove: (target: RemoveTarget) => void;
}

/** The projects as cards ending in Add project, or why there are none to show. */
function ProjectsBody({ projects, phone, error, onRemove }: ProjectsBodyProps) {
  if (projects === null) return error === null ? <ProjectsSkeleton /> : <LoadFailed message={error} />;
  return (
    <Grid cols={3}>
      {projects.map((project) => (
        <ProjectCard key={project.projectId} project={project} phone={phone} onRemove={() => onRemove({ projectId: project.projectId, path: project.path ?? null })} />
      ))}
      <Card dashed className="p-0">
        <button type="button" onClick={openAdd} className="flex min-h-13 w-full flex-1 flex-row items-center justify-center gap-2 rounded-lg p-4 text-sm font-medium outline-none hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:min-h-24 md:flex-col md:gap-1.5">
          <Icon name="plus" size={18} />Add project
        </button>
      </Card>
    </Grid>
  );
}

function LoadFailed({ message }: { readonly message: string }) {
  return (
    <div role="alert">
      <Panel tone="failed" title={<><StatusIcon tone="failed" />Couldn’t load projects</>}>
        <PanelRow><Text variant="small" muted>{message}</Text></PanelRow>
      </Panel>
    </div>
  );
}

/** Where the owner is wanted, one row per project and reason; absent when nothing is. */
function NeedsYou({ projects, phone }: { readonly projects: readonly Project[]; readonly phone: boolean }) {
  const rows = projects.flatMap((project) => [
    ...(project.summary.needs > 0 ? [{ project, key: 'lead', text: `Lead is waiting on ${plural(project.summary.needs, 'decision', 'decisions')}`, go: 'Open Lead', href: projectHref(project.projectId, 'lead') }] : []),
    ...(project.summary.releaseReady > 0 ? [{ project, key: 'releases', text: `${plural(project.summary.releaseReady, 'release is', 'releases are')} ready`, go: 'Releases', href: projectHref(project.projectId, 'releases') }] : []),
  ]);
  if (rows.length === 0) return null;
  return (
    <div role="region" aria-label="Needs you" className="tabular-nums">
      <Panel tone="attention" title={<><StatusIcon tone="needs_user" />Needs you</>} count={rows.length}>
        {rows.map((row) => (
          <PanelRow key={`${row.project.projectId}/${row.key}`} touch={phone} className="items-stretch gap-0 p-0">
            <a href={row.href} className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 outline-none hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
              <Monogram name={titleOf(row.project)} />
              {phone ? (
                <>
                  <Column gap={0} className="flex-1"><Text variant="label" truncate>{titleOf(row.project)}</Text><Text variant="small" muted truncate>{row.text}</Text></Column>
                  <Icon name="chevron-right" className="text-muted-foreground" />
                  <span className="sr-only">{row.go}</span>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-sm"><span className="font-medium">{titleOf(row.project)}</span> <span className="text-muted-foreground">· {row.text}</span></span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium">{row.go}<Icon name="arrow-right" size={14} className="text-muted-foreground" /></span>
                </>
              )}
            </a>
          </PanelRow>
        ))}
      </Panel>
    </div>
  );
}

const ENGINE: Readonly<Record<Project['engine'], { readonly label: string; readonly tone: StatusTone }>> = {
  active: { label: 'Active', tone: 'completed' },
  starting: { label: 'Starting', tone: 'building' },
  draining: { label: 'Stopping', tone: 'held' },
  cold: { label: 'Cold', tone: 'planned' },
};

const Count = ({ children }: { readonly children: ReactNode }) => <b className="font-semibold text-foreground tabular-nums">{children}</b>;

/** A project: its tile, name and folder open its Lead chat; `⋯` holds Remove; below, its engine, what it needs and its work. */
function ProjectCard({ project, phone, onRemove }: { readonly project: Project; readonly phone: boolean; readonly onRemove: () => void }) {
  const { summary } = project;
  const title = titleOf(project);
  const engine = ENGINE[project.engine];
  const quiet = summary.needs + summary.releaseReady + summary.active + summary.queued === 0;
  const work = (
    <>
      <span className="tabular-nums"><Count>{summary.active}</Count> building</span>
      <span className="tabular-nums"><Count>{summary.queued}</Count> queued</span>
    </>
  );
  const engineState = <Row gap={2} className="text-[13px] text-muted-foreground"><StatusDot tone={engine.tone} />{engine.label}</Row>;
  const badges = (
    <>
      {summary.needs > 0 && <StatusBadge tone="needs_user">Needs you</StatusBadge>}
      {summary.releaseReady > 0 && <StatusBadge tone="needs_user" icon={false}>Release ready</StatusBadge>}
    </>
  );
  return (
    <Card className="relative gap-2 p-3">
      <Row gap={3} align="start">
        <Monogram name={title} size="lg" />
        <Column gap={0} className="flex-1">
          <a href={projectHref(project.projectId, 'lead')} className="truncate rounded-sm text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-lg hover:underline focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-primary">{title}</a>
          {phone ? (
            <Row gap={2} wrap className="text-[13px] text-muted-foreground">{engineState}<span aria-hidden>·</span>{work}</Row>
          ) : (
            project.path !== undefined && <Text variant="caption" muted truncate>{project.path}</Text>
          )}
        </Column>
        <ActionMenu label={`More actions for ${title}`} variant="ghost" size={phone ? 'touch' : 'sm'} className="relative z-10" items={[{ id: 'remove', label: 'Remove project…', icon: 'trash-2', destructive: true, onSelect: onRemove }]} />
      </Row>
      {phone ? (
        (summary.needs > 0 || summary.releaseReady > 0) && <Row gap={2}>{badges}</Row>
      ) : (
        <>
          <Row gap={2} wrap>{engineState}{badges}{quiet && <Badge>Idle</Badge>}</Row>
          <div className="mt-auto grid grid-cols-2 gap-2 text-[13px] text-muted-foreground">{work}</div>
        </>
      )}
    </Card>
  );
}

function ProjectsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading projects">
      <Grid cols={3}>
        {[0, 1, 2].map((at) => <Skeleton key={at} className="h-32 rounded-lg" />)}
      </Grid>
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

function SubscriptionSummary({ phone }: { readonly phone: boolean }) {
  const entry = useView(SUBSCRIPTIONS_VIEW);
  const subscriptions = useLastReady(entry)?.subscriptions;
  const now = Date.now();
  const manage = phone
    ? <Button variant="ghost" size="touch" iconRight="arrow-right" onClick={openSubscriptions}>Manage subscriptions</Button>
    : <TextLink arrow onClick={openSubscriptions}>Manage subscriptions</TextLink>;
  return (
    <Panel title="Subscription usage" actions={manage}>
      <PanelRow top className="tabular-nums">
        {entry.status === 'error' ? <span role="alert" className="small text-destructive">{entry.message}</span>
          : subscriptions === undefined ? <div role="status" aria-label="Loading subscription usage" className="flex-1"><Skeleton className="h-16" /></div>
          : subscriptions.length === 0 ? <Text variant="small" muted>No subscriptions configured</Text>
          : <Grid className="min-w-0 flex-1">
              {subscriptions.map((subscription) => <QuotaSummary key={subscription.id} subscription={subscription} now={now} />)}
            </Grid>}
      </PanelRow>
    </Panel>
  );
}

function QuotaSummary({ subscription, now }: { readonly subscription: Subscription; readonly now: number }) {
  const { label, auth, providerKey, quotaWindows } = subscription;
  const windows = quotaWindowsFor(providerKey, quotaWindows);
  return (
    <Column gap={1} className="text-[13px] [overflow-wrap:anywhere]">
      <Text variant="label" truncate>{label}</Text>
      {!auth.signedIn ? <Text variant="small" muted>Signed out</Text>
        : subscription.status === 'error' ? <Text variant="small" muted>{subscription.lastError ?? 'Usage unavailable'}</Text>
        : windows.length === 0 ? <Text variant="small" muted>No usage reported yet</Text>
        : windows.map((window) => {
            const name = window.scope === null ? window.label : `${window.label} · ${window.scope}`;
            const quota = formatQuotaWindow(window, effectiveUsagePercent([window], now) ?? 0, now);
            const reset = resetNote(window, now);
            return (
              <Column key={window.id} gap={1}>
                <Row wrap gap={1} className="justify-between"><span>{name}</span><span>{quota.text}</span></Row>
                {quota.percent !== null && <Progress aria-label={`${label} · ${name}`} variant="meter" value={quota.percent} />}
                {quota.detail && <Text variant="caption" muted>{quota.detail}</Text>}
                {reset && <Text variant="caption" muted>{reset}</Text>}
              </Column>
            );
          })}
    </Column>
  );
}

const gb = (bytes: number): string => `${Math.round(bytes / 1e9)} GB`;

/** The version, engines, CPU and disk facts, as the pieces both Host strips lay out their own way. */
function hostFacts(host: ViewValue<'server'>) {
  return {
    version: <>Relay <Count>{shownVersion(host.version)}</Count></>,
    rest: [
      ...(host.engines !== undefined ? [<>Engines <Count>{host.engines.active}/{host.engines.total}</Count> active</>] : []),
      ...(host.cpu !== undefined ? [<>CPU <Count>{Math.round(host.cpu.percent)}%</Count></>] : []),
      <>Disk <Count>{gb(host.disk?.freeBytes ?? host.diskFreeBytes)}</Count> free</>,
    ],
    update: host.updateAvailable === null ? null : <TextLink onClick={openServer}>Update to {shownVersion(host.updateAvailable)}</TextLink>,
  };
}

/** The host line while the `server` view loads; labelled here because a Skeleton is decoration. */
function HostSkeleton() {
  return <span role="status" aria-label="Loading host status"><Skeleton className="h-2.5 w-40" /></span>;
}

/** The host at a glance for a desktop top bar, from the `server` view; the rest lives in Settings → Server & Updates. */
function HostMeta() {
  const entry = useView(SERVER_VIEW);
  const host = useLastReady(entry);
  return (
    <span role="region" aria-label="Host" className="flex items-center gap-1.5 tabular-nums">
      {host === null && entry.status === 'error' && <span>Host status unavailable</span>}
      {host === null && entry.status !== 'error' && <HostSkeleton />}
      {host !== null && <HostLine facts={hostFacts(host)} />}
    </span>
  );
}

function HostLine({ facts }: { readonly facts: ReturnType<typeof hostFacts> }) {
  return (
    <>
      <span>{facts.version}</span>
      {facts.rest.map((fact, at) => <span key={at}><span aria-hidden>· </span>{fact}</span>)}
      {facts.update}
    </>
  );
}

/** The host at a glance for a phone: the page's last panel, version over the rest, with the way to Server settings. */
function HostPanel() {
  const entry = useView(SERVER_VIEW);
  const host = useLastReady(entry);
  const facts = host === null ? null : hostFacts(host);
  return (
    <div role="region" aria-label="Host">
      <Panel>
        <PanelRow touch>
          <Column gap={0} className="flex-1 text-xs">
            {host === null && entry.status === 'error' && <span>Host status unavailable</span>}
            {host === null && entry.status !== 'error' && <HostSkeleton />}
            {facts !== null && (
              <>
                <span>{facts.version}</span>
                <span className="text-muted-foreground tabular-nums">{facts.rest.map((fact, at) => <span key={at}>{at > 0 && ' · '}{fact}</span>)}</span>
                {facts.update}
              </>
            )}
          </Column>
          <TextLink arrow onClick={openServer}>Server</TextLink>
        </PanelRow>
      </Panel>
    </div>
  );
}
