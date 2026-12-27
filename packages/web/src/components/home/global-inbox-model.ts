import type { GlobalInbox, InboxItem } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import { priorityOf } from '../inbox-model';

/** The pure side of Home's Inbox: every project's last reported items, in the order the owner reads them. */

type Project = ViewValue<'projects'>['projects'][number];
type Head = GlobalInbox['projects'][number];

export const titleOf = ({ projectId, summary }: Project): string => summary.title || projectId;

export const headsByProject = (inbox: GlobalInbox | null): ReadonlyMap<string, Head> =>
  new Map(inbox?.projects.map((head) => [head.projectId, head]));

/** The pill Home is narrowed to: everything, what belongs to no project, or one project. */
export type HomeScope = 'all' | 'host' | { readonly projectId: string };

interface HomeRow {
  /** Null for a host alert that belongs to no project. */
  readonly projectId: string | null;
  /** Triaged by the server rather than a project's engine. */
  readonly host?: boolean;
  readonly project: string;
  readonly iconUrl: string | null;
  /** Its engine stopped without reporting its last changes. */
  readonly stale: boolean;
  readonly item: InboxItem;
}

export interface HomeInbox {
  /** What waits, unordered: the list orders it. */
  readonly rows: readonly HomeRow[];
  /** The host's own; a project's snoozed and done items are only in its own Inbox. */
  readonly snoozed: readonly (HomeRow & { readonly until: number })[];
  readonly done: readonly (HomeRow & { readonly at: number; readonly how: 'done' })[];
  /** Exact, and may count more than the High rows carried. */
  readonly high: number;
  /** Projects with more waiting than their head carries: the rest are in their own Inbox. */
  readonly more: readonly { readonly projectId: string; readonly project: string; readonly count: number }[];
  readonly stale: readonly string[];
  /** Projects that have never reported: theirs is not an empty Inbox. */
  readonly unreported: number;
}

const inScope = (scope: HomeScope, projectId: string | null): boolean =>
  scope === 'all' || (scope === 'host' ? projectId === null : projectId === scope.projectId);

const isHigh = (item: InboxItem): boolean => priorityOf(item) === 'high';

/** How many of a head's items it counts but does not carry, High or waiting. */
function beyond({ counts, items }: Head): number {
  const high = (counts.high ?? 0) - items.filter(isHigh).length;
  const waiting = counts.needs + counts.ready - items.filter((item) => item.bucket !== 'activity').length;
  return Math.max(0, high, waiting);
}

/**
 * Home's Inbox, narrowed to `scope`. A host alert naming a project (a crashed preview) is that project's; one naming
 * none is the Host's. Each is carried once, beside the projects' own heads.
 */
export function homeInbox(inbox: GlobalInbox, projects: readonly Project[], scope: HomeScope = 'all'): HomeInbox {
  const heads = headsByProject(inbox);
  const refs = new Map(projects.map((project): [string, Omit<HomeRow, 'item'>] => [
    project.projectId,
    { projectId: project.projectId, project: titleOf(project), iconUrl: project.iconUrl ?? null, stale: heads.get(project.projectId)?.stale ?? false },
  ]));
  const listed = [...refs.values()].flatMap((ref) => {
    const head = heads.get(ref.projectId!);
    return head !== undefined && inScope(scope, ref.projectId) ? [{ ref, head }] : [];
  });
  const hostRows = <T extends { readonly projectId?: string; readonly item: InboxItem }>(entries: readonly T[] = []) => entries.flatMap((entry) => {
    const ref = entry.projectId === undefined ? { projectId: null, project: 'Host', iconUrl: null, stale: false } : refs.get(entry.projectId);
    return ref !== undefined && inScope(scope, ref.projectId) ? [{ ...entry, ...ref, host: true }] : [];
  });
  const hosted = hostRows(inbox.host?.items);
  // a head is cut short, so its own High total counts (a project's crashed preview among it); one not reporting it yet is
  // counted by what it lists
  const high = listed.reduce((total, { head }) => total + (head.counts.high ?? head.items.filter(isHigh).length), 0)
    + hosted.filter((row) => row.projectId === null && isHigh(row.item)).length;
  return {
    rows: [...listed.flatMap(({ ref, head }) => head.items.map((item): HomeRow => ({ ...ref, item }))), ...hosted],
    snoozed: hostRows(inbox.host?.snoozed),
    done: hostRows(inbox.host?.done).map((row) => ({ ...row, how: 'done' as const })),
    high,
    more: listed.flatMap(({ ref, head }) => {
      const count = beyond(head);
      return count > 0 ? [{ projectId: ref.projectId!, project: ref.project, count }] : [];
    }),
    stale: listed.filter(({ ref }) => ref.stale).map(({ ref }) => ref.project),
    unreported: projects.filter((project) => inScope(scope, project.projectId) && heads.get(project.projectId)?.syncedAt == null).length,
  };
}

/** The one number every attention badge shows. */
export const highBadge = (inbox: GlobalInbox, projects: readonly Project[], scope?: HomeScope): number =>
  homeInbox(inbox, projects, scope).high;
