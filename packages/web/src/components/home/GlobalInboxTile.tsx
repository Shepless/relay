import { canDismiss } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { useLastReady, useRetryView, useView } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { useInboxActions, useReportedRows } from '../inbox-actions';
import { InboxPanel, type InboxView } from '../InboxPanel';
import { Button } from '../relay/Button';
import { homeInbox, titleOf, type HomeInbox, type HomeScope } from './global-inbox-model';
import { HomeTile } from './HomeTile';

const GLOBAL_INBOX_VIEW = { name: 'globalInbox' } as const;

type Projects = ViewValue<'projects'>['projects'];

const NOTHING: HomeInbox = { rows: [], snoozed: [], done: [], high: 0, more: [], stale: [], unreported: 0 };

/**
 * Every project's Inbox from the host's cached `globalInbox` view, so reading it wakes no engine; only acting on an item
 * reaches the project that owns it.
 */
export function GlobalInboxTile({ projects }: { readonly projects: Projects }) {
  const entry = useView(GLOBAL_INBOX_VIEW);
  const retry = useRetryView(GLOBAL_INBOX_VIEW);
  const inbox = useLastReady(entry);
  const [picked, setScope] = useState<HomeScope>('all');
  // a removed project's pill is gone, so its filter goes with it
  const scope = typeof picked === 'object' && !projects.some((project) => project.projectId === picked.projectId) ? 'all' : picked;
  const actions = useInboxActions();
  // every project's rows, so a move is remembered while another pill is up
  useReportedRows(actions, useMemo(() => (inbox === null ? null : homeInbox(inbox, projects).rows), [inbox, projects]));
  const model = inbox === null ? NOTHING : homeInbox(inbox, projects, scope);
  /** Clears each shown project that has such items (it clears all its pages), and the host's shown ones. */
  const clear = (priority: 'normal' | 'low') => {
    const shown = model.rows.filter(({ item }) => item.priority === priority && canDismiss(item));
    actions.clear(priority, new Set(shown.flatMap((row) => (!row.host && row.projectId !== null ? [row.projectId] : []))),
      shown.filter((row) => row.host).map((row) => row.item));
  };
  return (
    <HomeTile title="Inbox">
      {model.stale.length > 0 && (
        <p role="status" className="caption m-0 pb-2 text-muted-foreground wrap-anywhere">May be out of date: {model.stale.join(', ')}. Showing what was last reported.</p>
      )}
      <InboxPanel
        message
        beside={<Pills projects={projects} scope={scope} onScope={setScope} />}
        rows={model.rows}
        snoozed={model.snoozed}
        done={model.done}
        totals={{ high: model.high }}
        onClearPriority={clear}
        actions={actions}
        loading={inbox === null}
        error={entry.status === 'error' ? entry.message : null}
        onRetry={retry}
        older={(view) => <Elsewhere view={view} model={model} scope={scope} />}
      />
    </HomeTile>
  );
}

interface PillsProps {
  readonly projects: Projects;
  readonly scope: HomeScope;
  readonly onScope: (scope: HomeScope) => void;
}

function Pills({ projects, scope, onScope }: PillsProps) {
  const current = typeof scope === 'object' ? scope.projectId : null;
  const pills: readonly { readonly key: string; readonly label: string; readonly on: boolean; readonly scope: HomeScope }[] = [
    { key: 'all', label: 'All', on: scope === 'all', scope: 'all' },
    ...projects.map((project) => ({ key: `p:${project.projectId}`, label: titleOf(project), on: current === project.projectId, scope: { projectId: project.projectId } })),
    { key: 'host', label: 'Host', on: scope === 'host', scope: 'host' },
  ];
  return (
    <div role="group" aria-label="Project" className="flex min-w-0 flex-wrap gap-1">
      {pills.map((pill) => (
        <Button key={pill.key} variant="ghost" size="sm" aria-pressed={pill.on} onClick={() => onScope(pill.scope)}
          className={cn('max-w-40 min-w-0 rounded-full border border-edge', pill.on ? 'bg-selected text-foreground' : 'text-muted-foreground')}>
          <span className="truncate">{pill.label}</span>
        </Button>
      ))}
    </div>
  );
}

/** What this list cannot hold, and where it is. */
function Elsewhere({ view, model, scope }: { readonly view: InboxView; readonly model: HomeInbox; readonly scope: HomeScope }) {
  if (view !== 'todo') {
    if (scope === 'host') return null;
    return <p className="caption m-0 py-2 text-muted-foreground">Project items you snooze or finish are kept in that project’s Inbox.</p>;
  }
  return (
    <>
      {model.more.map(({ projectId, project, count }) => (
        <Button key={projectId} variant="ghost" size="sm" iconRight="arrow-right" className="max-w-full min-w-0 self-start" onClick={() => navigate(projectHref(projectId, 'lead', { panel: 'inbox' }))}>
          <span className="truncate">{count} more in {project}</span>
        </Button>
      ))}
      {model.unreported > 0 && <p className="caption m-0 py-2 text-muted-foreground">Some projects haven’t reported yet. Theirs show up once they have run.</p>}
    </>
  );
}
