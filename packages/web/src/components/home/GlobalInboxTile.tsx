import { useState } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { useLastReady, useRetryView, useView } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { BELOW_DESKTOP, useMediaQuery } from '../../ui/use-media-query';
import { useInboxActions } from '../inbox-actions';
import { asksOwner, CheckChoices, InlineAnswer, kindIcon, openLabel } from '../inbox-item-parts';
import { inboxHref, inboxKey } from '../inbox-model';
import { Monogram } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { EmptyState, FlatList, FlatListRow } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { ago } from '../work-index';
import { globalInboxModel, leftOut, type GlobalActivity, type GlobalFilter, type GlobalInboxModel, type GlobalRow } from './global-inbox-model';
import { HomeTile } from './HomeTile';

const GLOBAL_INBOX_VIEW = { name: 'globalInbox' } as const;

type Actions = ReturnType<typeof useInboxActions>;

/**
 * Every project's Inbox from the host's cached `globalInbox` view, so reading it wakes no engine; only acting on an item
 * reaches the project that owns it.
 */
export function GlobalInboxTile({ projects }: { readonly projects: ViewValue<'projects'>['projects'] }) {
  const entry = useView(GLOBAL_INBOX_VIEW);
  const retry = useRetryView(GLOBAL_INBOX_VIEW);
  const inbox = useLastReady(entry);
  const failed = entry.status === 'error' ? entry.message : null;
  const [filter, setFilter] = useState<GlobalFilter>('all');
  const phone = useMediaQuery(BELOW_DESKTOP);
  const actions = useInboxActions();
  const model = inbox === null ? null : globalInboxModel(inbox, projects);
  const filters = model !== null && <Filters counts={model.counts} value={filter} onChange={setFilter} phone={phone} />;
  return (
    <HomeTile title="Inbox" actions={phone ? undefined : filters}>
      {phone && filters}
      {actions.error !== null && <p role="alert" className="caption py-1 text-destructive wrap-anywhere">{actions.error}</p>}
      {failed !== null && <Failed message={failed} stale={model !== null} onRetry={retry} />}
      {model !== null ? <Lists model={model} filter={filter} onFilter={setFilter} actions={actions} /> : failed === null && <Loading />}
    </HomeTile>
  );
}

interface FiltersProps {
  readonly counts: GlobalInboxModel['counts'];
  readonly value: GlobalFilter;
  readonly onChange: (filter: GlobalFilter) => void;
  readonly phone: boolean;
}

function Filters({ counts, value, onChange, phone }: FiltersProps) {
  return (
    <SegmentedControl
      size={phone ? 'touch' : 'sm'}
      block={phone}
      aria-label="Show"
      items={[
        { value: 'all', label: 'All' },
        { value: 'needs', label: 'Needs you', ...(counts.needs ? { count: counts.needs } : {}) },
        { value: 'ready', label: 'Ready to land', ...(counts.ready ? { count: counts.ready } : {}) },
        { value: 'activity', label: 'Activity' },
      ]}
      value={value}
      onValueChange={(next) => onChange(next as GlobalFilter)}
    />
  );
}

/** A failed read. With a `stale` value still shown beneath, it says that one may be out of date. */
function Failed({ message, stale, onRetry }: { readonly message: string; readonly stale: boolean; readonly onRetry: () => void }) {
  return (
    <div role="alert" className="flex min-w-0 flex-wrap items-center gap-3 py-2">
      <p className="caption m-0 min-w-0 flex-1 text-destructive wrap-anywhere">
        {stale ? 'Couldn’t update the Inbox, so this may be out of date.' : 'Couldn’t load the Inbox.'} {message}
      </p>
      <Button size="sm" icon="rotate-cw" onClick={onRetry}>Retry</Button>
    </div>
  );
}

function Loading() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading your inbox" className="flex flex-col gap-3 py-2">
      {['w-1/2', 'w-1/3', 'w-3/5'].map((width) => <Skeleton key={width} className={cn('h-9', width)} />)}
    </div>
  );
}

interface ListsProps {
  readonly model: GlobalInboxModel;
  readonly filter: GlobalFilter;
  readonly onFilter: (filter: GlobalFilter) => void;
  readonly actions: Actions;
}

const EMPTY_TITLE: Readonly<Record<GlobalFilter, string>> = { all: 'All caught up', needs: 'Nothing needs you', ready: 'Nothing ready to land', activity: 'No activity yet' };

function Lists({ model, filter, onFilter, actions }: ListsProps) {
  const shows = (section: GlobalFilter) => filter === 'all' || filter === section;
  const needs = shows('needs') ? model.needs : [];
  const ready = shows('ready') ? model.ready : [];
  const more = leftOut(model, filter);
  const quiet = filter === 'all' ? model.counts.activity : 0;
  const activity = filter === 'activity' ? model.activity : [];
  const empty = needs.length + ready.length + more.length + quiet + activity.length === 0;
  return (
    <div className="flex min-w-0 flex-col">
      {model.stale.length > 0 && (
        <p role="status" className="caption m-0 py-1 text-muted-foreground wrap-anywhere">May be out of date: {model.stale.join(', ')}. Showing what was last reported.</p>
      )}
      <Section label="Needs you" rows={needs} actions={actions} />
      <Section label="Ready to land" rows={ready} actions={actions} />
      {activity.length > 0 && (
        <FlatList aria-label="Activity">
          {activity.map((each) => <ActivityRow key={`${each.projectId}/${each.entry.type === 'item' ? inboxKey(each.entry.item) : each.entry.key}`} activity={each} actions={actions} />)}
        </FlatList>
      )}
      {more.map(({ projectId, project, count }) => (
        <Button key={projectId} variant="ghost" size="sm" iconRight="arrow-right" className="my-1 max-w-full min-w-0 self-start" onClick={() => navigate(projectHref(projectId, 'inbox'))}>
          <span className="truncate">{count} more in {project}</span>
        </Button>
      ))}
      {quiet > 0 && (
        <div className="mt-1 flex min-h-9 items-center gap-3 border-t border-hairline pt-1 text-muted-foreground">
          <p className="m-0 min-w-0 flex-1 text-[13px] tabular-nums">{quiet} {quiet === 1 ? 'thing' : 'things'} finished quietly</p>
          <Button variant="ghost" size="sm" onClick={() => onFilter('activity')}>See activity</Button>
        </div>
      )}
      {empty && (
        <EmptyState
          icon="inbox"
          title={EMPTY_TITLE[filter]}
          description={model.unreported > 0 ? 'Some projects haven’t reported yet. Theirs show up once they have run.' : 'Questions, approvals and finished work will show up here.'}
        />
      )}
    </div>
  );
}

function Section({ label, rows, actions }: { readonly label: string; readonly rows: readonly GlobalRow[]; readonly actions: Actions }) {
  if (rows.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col">
      <h3 className="m-0 flex h-8 items-center text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">{label}</h3>
      <FlatList aria-label={label}>{rows.map((row) => <ItemRow key={`${row.projectId}/${inboxKey(row.item)}`} row={row} actions={actions} />)}</FlatList>
    </div>
  );
}

function ActivityRow({ activity, actions }: { readonly activity: GlobalActivity; readonly actions: Actions }) {
  const [open, setOpen] = useState(false);
  const { entry, ...project } = activity;
  if (entry.type === 'item') return <ItemRow row={{ ...project, item: entry.item }} actions={actions} />;
  return (
    <>
      <FlatListRow>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:min-h-10">
          <Icon name="circle-check" className="text-success" />
          <span className="min-w-0 flex-1 text-[13px] font-medium tabular-nums wrap-anywhere">{entry.title}</span>
          <span className="flex max-w-1/2 min-w-0 text-xs text-muted-foreground tabular-nums">
            <span className="truncate">{activity.project}</span>
            <span className="shrink-0 whitespace-pre"> · {ago(entry.occurredAt)}</span>
          </span>
          <Icon name="chevron-down" size={14} className={cn('text-muted-foreground transition-transform duration-150', !open && '-rotate-90')} />
        </button>
      </FlatListRow>
      {open && entry.items.map((item) => <ItemRow key={inboxKey(item)} row={{ ...project, item }} actions={actions} />)}
    </>
  );
}

function ItemRow({ row, actions }: { readonly row: GlobalRow; readonly actions: Actions }) {
  const [answering, setAnswering] = useState(false);
  const { projectId, project, iconUrl, stale, item } = row;
  const icon = kindIcon(item);
  return (
    <FlatListRow data-item={`${projectId}/${inboxKey(item)}`}>
      <div className="flex min-w-0 flex-col gap-2 px-2 py-2">
        <div className="flex min-w-0 flex-col gap-2 md:flex-row md:items-center md:gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Icon name={icon.name} className={cn('mt-0.5', icon.tone)} />
            <div className="min-w-0 flex-1">
              <h4 className="m-0 text-[13px] leading-[18px] font-medium wrap-anywhere">{item.title}</h4>
              <p className="m-0 mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums wrap-anywhere">
                <Monogram name={project} iconUrl={iconUrl} />
                <b className="font-medium text-foreground">{project}</b>
                <span>{item.subtitle} · {ago(item.occurredAt)}</span>
                {stale && <span className="text-warning">May be out of date</span>}
              </p>
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 pl-7 md:pl-0">
            {item.kind === 'checks' ? <CheckChoices projectId={projectId} actions={actions} /> : <>
              {asksOwner(item) && <Button variant="outline" size="sm" aria-expanded={answering} onClick={() => setAnswering(!answering)}>{answering ? 'Close' : item.kind === 'approval' ? 'Review' : 'Answer'}</Button>}
              <Button variant="ghost" size="sm" className="max-w-full min-w-0" onClick={() => navigate(inboxHref(projectId, item))}><span className="truncate">{openLabel(item) ?? `Open ${project}`}</span></Button>
              <IconButton icon="clock" size="sm" label="Snooze until tomorrow 9:00 AM" onClick={() => actions.snooze(projectId, item)} />
              <IconButton icon="check" size="sm" label="Done" onClick={() => actions.done(projectId, item)} />
            </>}
          </div>
        </div>
        {answering && <InlineAnswer projectId={projectId} item={item} />}
      </div>
    </FlatListRow>
  );
}
