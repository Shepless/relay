import type { GlobalInbox, InboxItem } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import { priorityOf } from '../inbox-model';
import type { Attention } from '../relay/Badge';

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

/**
 * A project's High total, `hosted` of them listed from the host, and how many items (High or waiting) are only in its
 * own Inbox. The reported total can fall short of what is listed: a head without priorities is counted by the server's
 * reading of its buckets, not {@link priorityOf}'s.
 */
function totalsOf({ counts, items }: Head, hosted: number): { readonly high: number; readonly beyond: number } {
  const listed = items.filter(isHigh).length + hosted;
  const waiting = Math.max(0, counts.needs + counts.ready - items.filter((item) => item.bucket !== 'activity').length);
  // with no priorities, whatever waits is High, so what was cut off is too
  const cut = items.every((item) => item.priority === undefined) ? waiting : 0;
  const high = Math.max(counts.high ?? 0, listed + cut);
  return { high, beyond: Math.max(high - listed, waiting) };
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
  const hostRows = <T extends { readonly projectId?: string; readonly item: InboxItem }>(entries: readonly T[] = []) => entries.flatMap((entry) => {
    const ref = entry.projectId === undefined ? { projectId: null, project: 'Host', iconUrl: null, stale: false } : refs.get(entry.projectId);
    return ref !== undefined && inScope(scope, ref.projectId) ? [{ ...entry, ...ref, host: true }] : [];
  });
  const hosted = hostRows(inbox.host?.items);
  const hostedHigh = (projectId: string | null) => hosted.filter((row) => row.projectId === projectId && isHigh(row.item)).length;
  const listed = [...refs.values()].flatMap((ref) => {
    const head = heads.get(ref.projectId!);
    return head !== undefined && inScope(scope, ref.projectId) ? [{ ref, head, totals: totalsOf(head, hostedHigh(ref.projectId)) }] : [];
  });
  return {
    rows: [...listed.flatMap(({ ref, head }) => head.items.map((item): HomeRow => ({ ...ref, item }))), ...hosted],
    snoozed: hostRows(inbox.host?.snoozed),
    done: hostRows(inbox.host?.done).map((row) => ({ ...row, how: 'done' as const })),
    high: listed.reduce((total, { totals }) => total + totals.high, hostedHigh(null)),
    more: listed.flatMap(({ ref, totals }) => (
      totals.beyond > 0 ? [{ projectId: ref.projectId!, project: ref.project, count: totals.beyond }] : [])),
    stale: listed.filter(({ ref }) => ref.stale).map(({ ref }) => ref.project),
    unreported: projects.filter((project) => inScope(scope, project.projectId) && heads.get(project.projectId)?.syncedAt == null).length,
  };
}

/** The one number every attention badge shows. */
export const highBadge = (inbox: GlobalInbox, projects: readonly Project[], scope?: HomeScope): number =>
  homeInbox(inbox, projects, scope).high;

/** {@link highBadge} for each project, with how far it can be trusted; `outdated`: the view itself is no longer kept up to date. */
export function attentionByProject(inbox: GlobalInbox, projects: readonly Project[], outdated: boolean): ReadonlyMap<string, Attention> {
  const heads = headsByProject(inbox);
  return new Map(projects.map(({ projectId }): [string, Attention] => {
    const head = heads.get(projectId);
    return [projectId, { high: highBadge(inbox, projects, { projectId }), stale: outdated || head?.stale === true, unknown: head?.syncedAt == null }];
  }));
}
