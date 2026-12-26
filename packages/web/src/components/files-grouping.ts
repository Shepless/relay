import type { RecordKind, RpcOutput } from '@relay-v3/contract';

/** One project file as `files.list` answers it. */
export type ProjectFile = RpcOutput<'files.list'>['files'][number];
type Attachment = ProjectFile['attachments'][number];
/** An attachment to a milestone or one of its slices, not to a standalone quick task. */
type MilestoneAttachment = Attachment & { readonly milestoneId: string; readonly milestoneTitle: string; readonly milestonePosition: number; readonly milestoneStatus: NonNullable<Attachment['milestoneStatus']> };

export type GroupMode = 'work' | 'type' | 'recent';
export type KindFilter = 'all' | RecordKind;

/** Unlinked / Scratch shows this many rows before `Show N more`. */
const UNLINKED_PAGE = 10;
/** Recent shows this many rows before `Load N older`. */
export const RECENT_PAGE = 50;

/** A file in a group; `extra` is how many more active (or, in an archived group, archived) milestones it is attached to (the `+N` pill). */
export interface GroupedFile {
  readonly file: ProjectFile;
  readonly extra: number;
}

export interface FileGroup {
  readonly key: string;
  readonly title: string;
  /** Where the group comes from, for its header. */
  readonly source: 'docs' | 'milestone' | 'quick' | 'origin' | 'archived' | 'unlinked' | 'type';
  /** The milestone a milestone or archived group is, for its status and `Open milestone` link. */
  readonly milestone: { readonly id: string; readonly status: MilestoneAttachment['milestoneStatus'] } | null;
  /** What the group is, shown quietly in its header. */
  readonly caption: string | null;
  readonly collapsed: boolean;
  /** Rows shown before the rest are paged in; null: all. */
  readonly page: number | null;
  readonly files: readonly GroupedFile[];
}

const TYPE_ORDER: readonly { readonly kind: RecordKind; readonly title: string }[] = [
  { kind: 'doc', title: 'Docs' },
  { kind: 'report', title: 'Reports' },
  { kind: 'design', title: 'Designs' },
  { kind: 'screenshot', title: 'Screenshots' },
  { kind: 'upload', title: 'Uploads' },
];

export const KIND_LABEL: Readonly<Record<RecordKind, string>> = { doc: 'Living Doc', report: 'Report', design: 'Design', screenshot: 'Screenshot', upload: 'Upload' };
export const KIND_PLURAL: Readonly<Record<RecordKind, string>> = { doc: 'Docs', report: 'Reports', design: 'Designs', screenshot: 'Screenshots', upload: 'Uploads' };

/** Newest first; by path between equals, so the order is the same on every read. */
const newestFirst = (a: ProjectFile, b: ProjectFile): number => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path);

const sorted = (files: readonly ProjectFile[]): ProjectFile[] => [...files].sort(newestFirst);
const plain = (files: readonly ProjectFile[]): GroupedFile[] => files.map((file) => ({ file, extra: 0 }));

/** Text the search reads: names, titles, summaries, milestones, notes and what made the file. */
function searchable(file: ProjectFile): string {
  const attached = file.attachments.flatMap((each) => [each.code, each.title, each.note, each.milestoneCode, each.milestoneTitle]);
  const origin = file.origin?.kind === 'trigger' ? [file.origin.triggerName] : file.origin?.kind === 'playbook' ? [file.origin.workflowTitle] : [];
  return [file.name, file.title, file.summary, ...attached, ...origin].filter((part): part is string => part !== null && part !== '').join('\n').toLowerCase();
}

/** The files matching `query` (case-insensitive, in any searched text), then those of `kind`. */
export function filterProjectFiles(files: readonly ProjectFile[], query: string, kind: KindFilter): ProjectFile[] {
  const needle = query.trim().toLowerCase();
  return files.filter((file) => (kind === 'all' || file.kind === kind) && (needle === '' || searchable(file).includes(needle)));
}

/** How many files each kind filter would show, for the files matching `query`. */
export function kindCounts(files: readonly ProjectFile[], query: string): Readonly<Record<KindFilter, number>> {
  const counts: Record<KindFilter, number> = { all: 0, doc: 0, report: 0, design: 0, screenshot: 0, upload: 0 };
  for (const file of filterProjectFiles(files, query, 'all')) {
    counts.all += 1;
    counts[file.kind] += 1;
  }
  return counts;
}

/** The newest milestone among attachments: highest position, then highest id so a tie never flips between reads. */
function newestMilestone(attachments: readonly MilestoneAttachment[]): MilestoneAttachment {
  return attachments.reduce((best, each) => (each.milestonePosition !== best.milestonePosition ? (each.milestonePosition > best.milestonePosition ? each : best) : each.milestoneId.localeCompare(best.milestoneId) > 0 ? each : best));
}

const inMilestone = (each: Attachment): each is MilestoneAttachment => each.milestoneId !== null;

const milestoneTitle = (each: MilestoneAttachment): string => (each.milestoneCode === null ? each.milestoneTitle : `${each.milestoneCode} · ${each.milestoneTitle}`);

interface MilestoneBucket {
  readonly anchor: MilestoneAttachment;
  readonly files: GroupedFile[];
}

/** Files under the newest of the live (or, `archived`, the archived) milestones they are attached to, grouped by that milestone. */
function bucketByMilestone(files: readonly ProjectFile[], archived: boolean): MilestoneBucket[] {
  const buckets = new Map<string, MilestoneBucket>();
  for (const file of files) {
    const mine = file.attachments.filter(inMilestone).filter((each) => each.milestoneArchived === archived);
    if (mine.length === 0) continue;
    const anchor = newestMilestone(mine);
    const extra = new Set(mine.map((each) => each.milestoneId)).size - 1;
    const bucket = buckets.get(anchor.milestoneId) ?? { anchor, files: [] };
    bucket.files.push({ file, extra });
    buckets.set(anchor.milestoneId, bucket);
  }
  return [...buckets.values()].sort((a, b) => b.anchor.milestonePosition - a.anchor.milestonePosition || b.anchor.milestoneId.localeCompare(a.anchor.milestoneId));
}

function milestoneGroup(bucket: MilestoneBucket, archived: boolean): FileGroup {
  const { anchor } = bucket;
  return {
    key: `${archived ? 'archived' : 'milestone'}:${anchor.milestoneId}`,
    title: milestoneTitle(anchor),
    source: archived ? 'archived' : 'milestone',
    milestone: { id: anchor.milestoneId, status: anchor.milestoneStatus },
    caption: null,
    collapsed: archived,
    page: null,
    files: bucket.files.sort((a, b) => newestFirst(a.file, b.file)),
  };
}

/** Files nothing attached them to but a trigger's or Playbook's run made, one group per trigger (or run), the group with the newest file first. */
function originGroups(files: readonly ProjectFile[]): FileGroup[] {
  const groups = new Map<string, { title: string; caption: string | null; files: ProjectFile[] }>();
  for (const file of files) {
    const { origin } = file;
    if (origin === null || origin.kind === 'visual_qa') continue;
    const key = origin.kind === 'trigger' ? `trigger:${origin.triggerId}` : `playbook:${origin.runId}`;
    const group = groups.get(key) ?? (origin.kind === 'trigger' ? { title: origin.triggerName, caption: origin.schedule === null ? 'Trigger' : `Trigger · ${origin.schedule}`, files: [] } : { title: origin.workflowTitle, caption: 'Playbook', files: [] });
    group.files.push(file);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({ key: `origin:${key}`, title: group.title, source: 'origin' as const, milestone: null, caption: group.caption, collapsed: false, page: null, files: plain(sorted(group.files)) }))
    .sort((a, b) => Math.max(...b.files.map(({ file }) => file.mtimeMs)) - Math.max(...a.files.map(({ file }) => file.mtimeMs)) || a.key.localeCompare(b.key));
}

/**
 * The Work lens: Living Docs; active milestones' files (each once, under the newest milestone it is attached to);
 * the rest of the files attached to standalone quick tasks; Trigger and Playbook output; archived milestones' files (collapsed); and the rest, unlinked. Empty groups are left out.
 */
export function groupFilesByWork(files: readonly ProjectFile[]): FileGroup[] {
  const docs = files.filter((file) => file.kind === 'doc').sort((a, b) => a.name.localeCompare(b.name));
  const others = files.filter((file) => file.kind !== 'doc');
  const active = bucketByMilestone(others, false);
  const placed = new Set(active.flatMap((bucket) => bucket.files.map(({ file }) => file.path)));
  const quick = sorted(others.filter((file) => !placed.has(file.path) && !file.attachments.every(inMilestone)));
  for (const file of quick) placed.add(file.path);
  const archived = bucketByMilestone(others.filter((file) => !placed.has(file.path)), true);
  for (const bucket of archived) for (const { file } of bucket.files) placed.add(file.path);
  const loose = others.filter((file) => !placed.has(file.path));
  const made = originGroups(loose.filter((file) => file.origin?.kind === 'trigger' || file.origin?.kind === 'playbook'));
  const scratch = sorted(loose.filter((file) => file.origin?.kind !== 'trigger' && file.origin?.kind !== 'playbook'));
  const groups: FileGroup[] = [
    { key: 'docs', title: 'Living Docs', source: 'docs', milestone: null, caption: 'Indexed into every prompt', collapsed: false, page: null, files: plain(docs) },
    ...active.map((bucket) => milestoneGroup(bucket, false)),
    { key: 'quick', title: 'Quick tasks', source: 'quick', milestone: null, caption: null, collapsed: false, page: null, files: plain(quick) },
    ...made,
    ...archived.map((bucket) => milestoneGroup(bucket, true)),
    { key: 'unlinked', title: 'Unlinked / Scratch', source: 'unlinked', milestone: null, caption: 'Not attached to a milestone or slice', collapsed: false, page: UNLINKED_PAGE, files: plain(scratch) },
  ];
  return groups.filter((group) => group.files.length > 0);
}

/** The Type lens: one group per kind, in a fixed order, newest first. Empty groups are left out. */
export function groupFilesByType(files: readonly ProjectFile[]): FileGroup[] {
  return TYPE_ORDER.map(({ kind, title }) => ({
    key: `type:${kind}`,
    title,
    source: 'type' as const,
    milestone: null,
    caption: null,
    collapsed: false,
    page: null,
    files: plain(sorted(files.filter((file) => file.kind === kind))),
  })).filter((group) => group.files.length > 0);
}

/** The Recent lens: every file in one list, newest first. */
export const listRecent = (files: readonly ProjectFile[]): GroupedFile[] => plain(sorted(files));

/** A byte count as `212 KB` or `1.4 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
