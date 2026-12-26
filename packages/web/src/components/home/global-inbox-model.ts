import type { GlobalInbox, InboxItem, InboxPriority } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import { byPriority, grouped, priorityOf, type ActivityEntry, type PriorityGroups } from '../inbox-model';

/** The pure side of Home's Inbox: every project's last reported items, in the order the owner reads them. */

type Project = ViewValue<'projects'>['projects'][number];
type Head = GlobalInbox['projects'][number];

export type GlobalFilter = 'all' | 'needs' | 'ready' | 'activity';

interface ProjectRef {
  readonly projectId: string;
  readonly project: string;
  readonly iconUrl: string | null;
  /** Its engine stopped without reporting its last changes. */
  readonly stale: boolean;
}

export interface GlobalRow extends ProjectRef {
  readonly item: InboxItem;
}

export interface GlobalActivity extends ProjectRef {
  readonly entry: ActivityEntry;
}

export interface GlobalInboxModel {
  readonly needs: readonly GlobalRow[];
  readonly ready: readonly GlobalRow[];
  readonly activity: readonly GlobalActivity[];
  /** The engines' own totals, which may count more than the rows a project's head carries. */
  readonly counts: { readonly needs: number; readonly ready: number; readonly activity: number };
  /** Projects with more waiting than their head carries, by section: the rest are in their own Inbox. */
  readonly more: readonly (ProjectRef & { readonly needs: number; readonly ready: number })[];
  readonly stale: readonly string[];
  /** Projects that have never reported: theirs is not an empty Inbox. */
  readonly unreported: number;
}

const newestFirst = (a: GlobalRow, b: GlobalRow): number => b.item.occurredAt - a.item.occurredAt;
const occurredAt = ({ entry }: GlobalActivity): number => (entry.type === 'item' ? entry.item.occurredAt : entry.occurredAt);

export const titleOf = ({ projectId, summary }: Project): string => summary.title || projectId;

export const headsByProject = (inbox: GlobalInbox | null): ReadonlyMap<string, Head> =>
  new Map(inbox?.projects.map((head) => [head.projectId, head]));

export function globalInboxModel(inbox: GlobalInbox, projects: readonly Project[]): GlobalInboxModel {
  const heads = headsByProject(inbox);
  const listed = projects.flatMap((project) => {
    const head = heads.get(project.projectId);
    if (head === undefined) return [];
    const ref: ProjectRef = { projectId: project.projectId, project: titleOf(project), iconUrl: project.iconUrl ?? null, stale: head.stale };
    return [{ ref, head }];
  });
  const rows = listed.flatMap(({ ref, head }) => head.items.map((item): GlobalRow => ({ ...ref, item })));
  const bucket = (name: InboxItem['bucket']) => rows.filter((row) => row.item.bucket === name).sort(newestFirst);
  // grouped one project at a time: two projects may name a milestone alike
  const activity = listed
    .flatMap(({ ref, head }) => grouped(head.items.filter((item) => item.bucket === 'activity')).map((entry): GlobalActivity => ({ ...ref, entry })))
    .sort((a, b) => occurredAt(b) - occurredAt(a));
  const sum = (of: (head: Head) => number) => listed.reduce((total, { head }) => total + of(head), 0);
  const more = listed.flatMap(({ ref, head }) => {
    const beyond = (total: number, name: InboxItem['bucket']) => Math.max(0, total - head.items.filter((item) => item.bucket === name).length);
    const needs = beyond(head.counts.needs, 'needs_you');
    const ready = beyond(head.counts.ready, 'ready_to_land');
    return needs + ready > 0 ? [{ ...ref, needs, ready }] : [];
  });
  return {
    needs: bucket('needs_you'),
    ready: bucket('ready_to_land'),
    activity,
    counts: {
      needs: sum((head) => head.counts.needs),
      ready: sum((head) => head.counts.ready),
      activity: rows.filter((row) => row.item.bucket === 'activity').length,
    },
    more,
    stale: listed.filter(({ ref }) => ref.stale).map(({ ref }) => ref.project),
    unreported: projects.filter((project) => heads.get(project.projectId)?.syncedAt == null).length,
  };
}

/** Per project, how many items the sections `filter` shows leave out. */
export function leftOut({ more }: GlobalInboxModel, filter: GlobalFilter): (ProjectRef & { readonly count: number })[] {
  return more.flatMap(({ needs, ready, ...ref }) => {
    const count = { all: needs + ready, needs, ready, activity: 0 }[filter];
    return count > 0 ? [{ ...ref, count }] : [];
  });
}

/**
 * How many things wait on the owner in one project, open questions among them: what its Inbox head counts, so a card and
 * the Inbox agree; the project's summary until it has reported one.
 */
export function waitingOn(project: Project, head: Head | undefined): number {
  return head === undefined || head.syncedAt === null ? project.summary.needs : head.counts.needs;
}

/** The pill Home is narrowed to: everything, what belongs to no project, or one project. */
export type HomeScope = 'all' | 'host' | { readonly projectId: string };

interface PriorityRow extends Omit<ProjectRef, 'projectId'> {
  /** Null for a host alert that belongs to no project. */
  readonly projectId: string | null;
  readonly item: InboxItem;
}

export interface HomeInbox {
  readonly groups: PriorityGroups<PriorityRow>;
  /** `high` is exact, and may count more than the rows carried; `normal` and `low` count the rows. */
  readonly counts: Readonly<Record<InboxPriority, number>>;
}

const inScope = (scope: HomeScope, projectId: string | null): boolean =>
  scope === 'all' || (scope === 'host' ? projectId === null : projectId === scope.projectId);

/**
 * Home's Inbox by priority, narrowed to `scope`. A host alert naming a project (a crashed preview) is that project's;
 * one naming none is the Host's. Each is carried once, beside the projects' own heads.
 */
export function homeInbox(inbox: GlobalInbox, projects: readonly Project[], scope: HomeScope = 'all'): HomeInbox {
  const heads = headsByProject(inbox);
  const refs = new Map(projects.map((project): [string, Omit<PriorityRow, 'item'>] => [
    project.projectId,
    { projectId: project.projectId, project: titleOf(project), iconUrl: project.iconUrl ?? null, stale: heads.get(project.projectId)?.stale ?? false },
  ]));
  const listed = [...refs.values()].flatMap((ref) => {
    const head = heads.get(ref.projectId!);
    return head !== undefined && inScope(scope, ref.projectId) ? [{ ref, head }] : [];
  });
  const hosted = (inbox.host?.items ?? []).flatMap(({ projectId, item }): PriorityRow[] => {
    const ref = projectId === undefined ? { projectId: null, project: 'Host', iconUrl: null, stale: false } : refs.get(projectId);
    return ref !== undefined && inScope(scope, ref.projectId) ? [{ ...ref, item }] : [];
  });
  const groups = byPriority([...listed.flatMap(({ ref, head }) => head.items.map((item): PriorityRow => ({ ...ref, item }))), ...hosted], (row) => row.item);
  // a head is cut short, so its own High total counts (a project's crashed preview among it); one not reporting it yet is
  // counted by what it lists
  const high = listed.reduce((total, { head }) => total + (head.counts.high ?? head.items.filter((item) => priorityOf(item) === 'high').length), 0)
    + hosted.filter((row) => row.projectId === null && priorityOf(row.item) === 'high').length;
  return { groups, counts: { high, normal: groups.normal.length, low: groups.low.length } };
}

/** The one number every attention badge shows. */
export const highBadge = (inbox: GlobalInbox, projects: readonly Project[], scope?: HomeScope): number =>
  homeInbox(inbox, projects, scope).counts.high;
