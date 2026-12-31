import { projectDisplayName, type GlobalInbox, type InboxItem, type ProjectInbox } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import type { Attention } from '../relay/Badge';

/** The pure side of Home's Inbox: every project's last reported items, in the order the owner reads them. */

type Project = ViewValue<'projects'>['projects'][number];
/** What naming a project's rows needs of it. */
type Named = Pick<Project, 'projectId' | 'iconUrl' | 'path'> & { readonly summary: Pick<Project['summary'], 'title'> };
type Head = GlobalInbox['projects'][number];

export const titleOf = ({ path, summary }: Named): string => projectDisplayName(summary.title, path);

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
  /** The host's own; a project's snoozed items are only in its own Inbox. */
  readonly snoozed: readonly (HomeRow & { readonly until: number })[];
  /** Exact, and may count more than the High rows carried. */
  readonly high: number;
  /** Projects with more High items than their head carries: the rest are in their own Inbox. */
  readonly more: readonly { readonly projectId: string; readonly project: string; readonly count: number }[];
  readonly stale: readonly string[];
  /** Projects that have never reported: theirs is not an empty Inbox. */
  readonly unreported: number;
}

const inScope = (scope: HomeScope, projectId: string | null): boolean =>
  projectId === null || scope === 'all' || (scope !== 'host' && projectId === scope.projectId);

export type InboxProject = Pick<HomeRow, 'project' | 'iconUrl'>;

function hostRows<T extends { readonly projectId?: string }>(scope: HomeScope, entries: readonly T[] = [], label?: InboxProject) {
  return entries.filter((entry) => inScope(scope, entry.projectId ?? null))
    .map(({ projectId, ...entry }) => ({ ...entry, ...(projectId === undefined ? {} : label), projectId: projectId ?? null, host: true }));
}

const isHigh = (item: InboxItem): boolean => item.priority === 'high';

function hostedCounts(inbox: GlobalInbox) {
  const counts = new Map<string, number>();
  for (const { projectId, item } of inbox.host?.items ?? []) {
    if (projectId !== undefined && isHigh(item)) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
  }
  return counts;
}

function totals(head: Head | undefined, hosted = 0) {
  const carried = (head?.items.filter(isHigh).length ?? 0) + hosted;
  const high = Math.max(head?.counts.high ?? 0, carried);
  return { high, beyond: high - carried };
}

/** Home heads already count project-owned host alerts. Only the unlisted balance belongs in "more". */
export function homeInbox(inbox: GlobalInbox, projects: readonly Named[], scope: HomeScope = 'all'): HomeInbox {
  const heads = headsByProject(inbox);
  const refs = new Map(projects.map((project): [string, Omit<HomeRow, 'item'>] => [
    project.projectId,
    { projectId: project.projectId, project: titleOf(project), iconUrl: project.iconUrl ?? null, stale: heads.get(project.projectId)?.stale ?? false },
  ]));
  const named = <T extends { readonly projectId: string | null }>(entries: readonly T[]) => entries.flatMap((entry) => {
    const ref = entry.projectId === null ? { project: 'Host', iconUrl: null, stale: false } : refs.get(entry.projectId);
    return ref === undefined ? [] : [{ ...entry, ...ref }];
  });
  const hosted = named(hostRows(scope, inbox.host?.items));
  const counts = hostedCounts(inbox);
  const listed = [...refs].flatMap(([projectId, ref]) => {
    const head = heads.get(projectId);
    if (!head || !inScope(scope, projectId)) return [];
    return [{ ref, head, ...totals(head, counts.get(projectId)) }];
  });
  const rows = [...listed.flatMap(({ ref, head }) => head.items.map((item): HomeRow => ({ ...ref, item }))), ...hosted];
  return {
    rows,
    snoozed: named(hostRows(scope, inbox.host?.snoozed)),
    high: listed.reduce((total, { beyond }) => total + beyond, rows.filter(({ item }) => isHigh(item)).length),
    more: listed.flatMap(({ ref, head, beyond }) => (
      beyond > 0 ? [{ projectId: head.projectId, project: ref.project, count: beyond }] : [])),
    stale: listed.filter(({ ref }) => ref.stale).map(({ ref }) => ref.project),
    unreported: projects.filter((project) => inScope(scope, project.projectId) && heads.get(project.projectId)?.syncedAt == null).length,
  };
}

/** The live first page counts older local items too. The global head never supplies local rows or counts here. */
export function projectPanel(projectId: string, inbox: ProjectInbox | null, global: GlobalInbox | null, label?: InboxProject) {
  const scope = { projectId };
  const local = { projectId, ...label };
  const hosted = hostRows(scope, global?.host?.items, label);
  const items = inbox?.items ?? [];
  const { high, normal, low } = inbox?.counts ?? { high: 0, normal: 0, low: 0 };
  return {
    rows: [...items.map((item) => ({ ...local, item })), ...hosted],
    snoozed: [...(inbox?.snoozed ?? []).map((entry) => ({ ...local, ...entry })), ...hostRows(scope, global?.host?.snoozed, label)],
    high: high + hosted.filter(({ item }) => isHigh(item)).length,
    uncarried: Math.max(0, high + normal + low - items.length),
  };
}

/** Project badges count only the project's share of Home, even though its Inbox also shows global decisions. */
export function highBadge(inbox: GlobalInbox, projects: readonly Project[], scope: HomeScope = 'all'): number {
  if (typeof scope === 'string') return homeInbox(inbox, projects, scope).high;
  const head = inbox.projects.find(({ projectId }) => projectId === scope.projectId);
  return totals(head, hostedCounts(inbox).get(scope.projectId)).high;
}

/** {@link highBadge} for each project, with how far it can be trusted; `outdated`: the view itself is no longer kept up to date. */
export function attentionByProject(inbox: GlobalInbox, projects: readonly Project[], outdated: boolean): ReadonlyMap<string, Attention> {
  const heads = headsByProject(inbox);
  const counts = hostedCounts(inbox);
  return new Map(projects.map(({ projectId }): [string, Attention] => {
    const head = heads.get(projectId);
    return [projectId, { high: totals(head, counts.get(projectId)).high, stale: outdated || head?.stale === true, unknown: head?.syncedAt == null }];
  }));
}
