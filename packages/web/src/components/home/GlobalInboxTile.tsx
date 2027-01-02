import { describeSurface } from '../../transport/error';
import type { SliceId } from '@relay-v3/contract';
import { SliceSlideOver } from '../SliceSlideOver';
import { useMemo, useState } from 'react';
import { projectHref, settingsCloseHref, useLocation } from '../../layouts/nav';
import { useLastReady, useRetryView, useView } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { pillActive, pillControl } from '../../ui/pill';
import { useInboxActions, useReportedRows } from '../inbox-actions';
import { InboxPanel, type InboxView } from '../InboxPanel';
import { Select } from '../relay/Form';
import { Button } from '../relay/Button';
import { homeInbox, titleOf, type HomeInbox, type HomeScope } from './global-inbox-model';
import { HomeTile } from './HomeTile';

const GLOBAL_INBOX_VIEW = { name: 'globalInbox' } as const;

type Projects = ViewValue<'projects'>['projects'];

const NOTHING: HomeInbox = { rows: [], snoozed: [], high: 0, more: [], stale: [], unreported: 0 };

/**
 * Every project's Inbox from the host's cached `globalInbox` view, so reading it wakes no engine; only acting on an item
 * reaches the project that owns it.
 */
export function useGlobalInbox(projects: Projects | null) {
  const entry = useView(GLOBAL_INBOX_VIEW);
  const retry = useRetryView(GLOBAL_INBOX_VIEW);
  const inbox = useLastReady(entry);
  const all = useMemo(() => inbox && projects ? homeInbox(inbox, projects) : null, [inbox, projects]);
  return { entry, retry, inbox, all };
}

/** The slice opened from an Inbox row, over the page it was opened on: leaving that page closes it, while settings opened over the page keep it. */
export function useInboxSlice() {
  const page = settingsCloseHref(useLocation());
  const [slice, setSlice] = useState<{ projectId: string; sliceId: SliceId; page: string } | null>(null);
  if (slice && slice.page !== page) setSlice(null);
  const open = (projectId: string, sliceId: SliceId) => setSlice({ projectId, sliceId, page });
  const drawer = slice && <SliceSlideOver projectId={slice.projectId} sliceId={slice.sliceId} onClose={() => setSlice(null)} onOpenSlice={id => open(slice.projectId, id)} />;
  return { open, drawer };
}

export function GlobalInboxTile({ projects }: { readonly projects: Projects }) {
  const source = useGlobalInbox(projects);
  const slice = useInboxSlice();
  return <HomeTile title="Inbox"><GlobalInboxPanel projects={projects} source={source} onOpenSlice={slice.open} />{slice.drawer}</HomeTile>;
}

interface PanelProps {
  readonly projects: Projects;
  readonly source: ReturnType<typeof useGlobalInbox>;
  readonly drawerScope?: HomeScope;
  readonly onOpenSlice: (projectId: string, sliceId: SliceId) => void;
  readonly onNavigate?: () => void;
}

export function GlobalInboxPanel({ projects, source: { entry, retry, inbox, all }, drawerScope, onNavigate, onOpenSlice }: PanelProps) {
  const [picked, setScope] = useState<HomeScope>(drawerScope ?? 'all');
  // a removed project's pill is gone, so its filter goes with it
  const scope = typeof picked === 'object' && !projects.some((project) => project.projectId === picked.projectId) ? 'all' : picked;
  const actions = useInboxActions(onNavigate, onOpenSlice);
  // every project's rows, so a move is remembered while another pill is up
  useReportedRows(actions, all?.rows ?? null);
  const model = useMemo(() => {
    if (!inbox || !all) return NOTHING;
    if (scope === 'all') return all;
    const scoped = homeInbox(inbox, projects, scope);
    // Home also shows global decisions under each project. A drawer filter is exclusive.
    if (!drawerScope || scope === 'host') return scoped;
    return { ...scoped, rows: scoped.rows.filter(row => row.projectId !== null), snoozed: scoped.snoozed.filter(row => row.projectId !== null) };
  }, [all, drawerScope, inbox, projects, scope]);
  return (
    <>
      {model.stale.length > 0 && (
        <p role="status" className="caption m-0 pb-2 text-muted-foreground wrap-anywhere">May be out of date: {model.stale.join(', ')}. Showing what was last reported.</p>
      )}
      <InboxPanel
        message
        beside={<Pills compact={!!drawerScope} projects={projects} scope={scope} onScope={setScope} />}
        rows={model.rows}
        snoozed={model.snoozed}
        uncarried={model.more.reduce((total, { count }) => total + count, 0)}
        actions={actions}
        loading={all === null}
        error={entry.status === 'error' ? describeSurface(entry.failure) : null}
        onRetry={retry}
        older={(view) => <Elsewhere view={view} model={model} scope={scope} openDestination={actions.openDestination} />}
      />
    </>
  );
}

interface PillsProps {
  readonly compact: boolean;
  readonly projects: Projects;
  readonly scope: HomeScope;
  readonly onScope: (scope: HomeScope) => void;
}

function Pills({ compact, projects, scope, onScope }: PillsProps) {
  const current = typeof scope === 'object' ? scope.projectId : null;
  const pills: readonly { readonly key: string; readonly label: string; readonly on: boolean; readonly scope: HomeScope }[] = [
    { key: 'all', label: 'All', on: scope === 'all', scope: 'all' },
    ...projects.map((project) => ({ key: `p:${project.projectId}`, label: titleOf(project), on: current === project.projectId, scope: { projectId: project.projectId } })),
    { key: 'host', label: 'Host', on: scope === 'host', scope: 'host' },
  ];
  if (compact) {
    return <Select aria-label="Inbox scope" size="sm" className="min-w-0 max-w-full truncate"
      value={pills.find(pill => pill.on)?.key ?? 'all'}
      options={pills.map(({ key, label }) => ({ value: key, label }))}
      onValueChange={key => onScope(pills.find(pill => pill.key === key)?.scope ?? 'all')} />;
  }
  return (
    <div role="group" aria-label="Project" className="flex min-w-0 flex-wrap gap-1">
      {pills.map((pill) => (
        <Button key={pill.key} variant="ghost" size="sm" aria-pressed={pill.on} onClick={() => onScope(pill.scope)}
          className={cn('max-w-40 min-w-0', pillControl, pill.on ? pillActive : 'text-muted-foreground')}>
          <span className="truncate">{pill.label}</span>
        </Button>
      ))}
    </div>
  );
}

/** What this list cannot hold, and where it is. */
function Elsewhere({ view, model, scope, openDestination }: {
  readonly view: InboxView;
  readonly model: HomeInbox;
  readonly scope: HomeScope;
  readonly openDestination: (href: string) => void;
}) {
  if (view !== 'todo') {
    if (scope === 'host') return null;
    return <p className="caption m-0 py-2 text-muted-foreground">Project items you snooze are kept in that project’s Inbox.</p>;
  }
  return (
    <>
      {model.more.map(({ projectId, project, count }) => (
        <Button key={projectId} variant="ghost" size="sm" iconRight="arrow-right" className="max-w-full min-w-0 self-start" onClick={() => openDestination(projectHref(projectId, 'lead', { panel: 'inbox' }))}>
          <span className="truncate">{count} more in {project}</span>
        </Button>
      ))}
      {model.unreported > 0 && <p className="caption m-0 py-2 text-muted-foreground">Some projects haven’t reported yet. Theirs show up once they have run.</p>}
    </>
  );
}
