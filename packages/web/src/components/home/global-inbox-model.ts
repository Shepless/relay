import type { GlobalInbox, InboxItem } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import { grouped, type ActivityEntry } from '../inbox-model';

/** The pure side of Home's Inbox: every project's last reported items, in the order the owner reads them. */

type Project = ViewValue<'projects'>['projects'][number];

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
  /** Projects with more waiting than their head carries: the rest are in their own Inbox. */
  readonly more: readonly (ProjectRef & { readonly count: number })[];
  readonly stale: readonly string[];
  /** Projects that have never reported: theirs is not an empty Inbox. */
  readonly unreported: number;
}

const newestFirst = (a: GlobalRow, b: GlobalRow): number => b.item.occurredAt - a.item.occurredAt;
const occurredAt = ({ entry }: GlobalActivity): number => (entry.type === 'item' ? entry.item.occurredAt : entry.occurredAt);

export const titleOf = ({ projectId, summary }: Project): string => summary.title || projectId;

export function globalInboxModel(inbox: GlobalInbox, projects: readonly Project[]): GlobalInboxModel {
  const heads = new Map(inbox.projects.map((head) => [head.projectId, head]));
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
  const sum = (of: (head: GlobalInbox['projects'][number]) => number) => listed.reduce((total, { head }) => total + of(head), 0);
  const more = listed.flatMap(({ ref, head }) => {
    const carried = head.items.filter((item) => item.bucket !== 'activity').length;
    const count = head.counts.needs + head.counts.ready - carried;
    return count > 0 ? [{ ...ref, count }] : [];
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

/**
 * How many things wait on the owner in one project, open questions among them: what its Inbox head counts, so a card and
 * the Inbox agree; the project's summary until it has reported one.
 */
export function waitingOn(project: Project, inbox: GlobalInbox | null): number {
  const head = inbox?.projects.find((each) => each.projectId === project.projectId);
  return head === undefined || head.syncedAt === null ? project.summary.needs : head.counts.needs;
}
