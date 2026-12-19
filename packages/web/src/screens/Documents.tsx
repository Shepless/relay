import { recordUrlOf } from '@relay-v3/contract';
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useFileDrop, useFilePicker } from '../components/attachments';
import { CleanupSheet } from '../components/CleanupSheet';
import { DocEditorSheet } from '../components/DocEditorSheet';
import { AttachFilesDialog, DeleteFilesDialog } from '../components/FileAttachDialog';
import { FileThumb } from '../components/FileThumb';
import {
  filterProjectFiles, formatBytes, groupFilesByType, groupFilesByWork, kindCounts, KIND_LABEL, KIND_PLURAL, listRecent, RECENT_PAGE,
  type FileGroup, type GroupedFile, type GroupMode, type KindFilter, type ProjectFile,
} from '../components/files-grouping';
import { OpenedRecord } from '../components/records';
import { Badge } from '../components/relay/Badge';
import { Button, IconButton } from '../components/relay/Button';
import { Chip, Skeleton } from '../components/relay/Extras';
import { Checkbox, Input, Select, Textarea } from '../components/relay/Form';
import { Icon } from '../components/relay/Icon';
import { Text } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState, IconTile, Panel, PanelRow } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot, MILESTONE_STATUS_TONE } from '../components/relay/Status';
import { Tabs } from '../components/relay/Tabs';
import { Page, Sheet } from '../components/relay/Templates';
import { useDraft, useRemote, type Remote } from '../components/SettingsPanel';
import { ago } from '../components/work-index';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { uploadFile } from '../transport/uploads';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const TABS = [
  { value: 'files', label: 'Files', short: 'Files' },
  { value: 'rules', label: 'House rules', short: 'House rules' },
] as const;
type Tab = (typeof TABS)[number]['value'];

const isTab = (value: string | null): value is Tab => TABS.some((tab) => tab.value === value);

/**
 * Documents (`#/p/<id>/documents?tab=files|rules`): every file the project keeps (Living Docs, reports, designs,
 * screenshots and uploads), grouped by the work they belong to, and the house rules every agent follows. The tab lives in
 * the URL, so Back, Forward and bookmarks restore it (a retired `?tab=packs` link opens Files). A design only ever runs
 * inside the file viewer's sandboxed frame.
 */
export function Documents({ projectId }: { readonly projectId: string }) {
  const requested = useLocation().params.get('tab');
  const tab = isTab(requested) ? requested : 'files';
  if (tab === 'rules') return <HouseRules key={projectId} projectId={projectId} />;
  return <Files key={projectId} projectId={projectId} />;
}

interface DocumentsHeaderProps {
  readonly projectId: string;
  readonly tab: Tab;
  /** The page's own actions: New doc and Upload on Files. */
  readonly actions?: ReactNode;
}

/** The title and the two tabs: in the top bar on a desktop, the tabs sharing a row under it on a phone. */
function DocumentsHeader({ projectId, tab, actions }: DocumentsHeaderProps) {
  const phone = useMediaQuery(BELOW_MD);
  const tabs = (
    <Tabs
      variant={phone ? 'equal' : 'bar'}
      items={TABS.map((each) => ({ value: each.value, label: phone ? each.short : each.label }))}
      value={tab}
      onValueChange={(next) => navigate(projectHref(projectId, 'documents', { tab: next }))}
    />
  );
  if (phone) return <><PageHeader title="Documents" actions={actions} />{tabs}</>;
  return <PageHeader title="Documents" tabs={tabs} actions={actions} />;
}

/** A line of what is happening or what went wrong. */
function Said({ alert = false, children }: { readonly alert?: boolean; readonly children: ReactNode }) {
  return (
    <p role={alert ? 'alert' : 'status'} className={cn('small m-0 break-words', alert ? 'text-destructive' : 'text-muted-foreground')}>
      {children}
    </p>
  );
}

const KIND_FILTERS: readonly { readonly value: KindFilter; readonly label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'doc', label: KIND_PLURAL.doc },
  { value: 'report', label: KIND_PLURAL.report },
  { value: 'design', label: KIND_PLURAL.design },
  { value: 'screenshot', label: KIND_PLURAL.screenshot },
  { value: 'upload', label: KIND_PLURAL.upload },
];
const MODES: readonly { readonly value: GroupMode; readonly label: string }[] = [
  { value: 'work', label: 'Work' },
  { value: 'type', label: 'Type' },
  { value: 'recent', label: 'Recent' },
];

/** What the screen is filtered and laid out by. */
interface View {
  readonly query: string;
  readonly kind: KindFilter;
  readonly mode: GroupMode;
  readonly selecting: boolean;
  readonly counts: Readonly<Record<KindFilter, number>>;
  readonly onQuery: (query: string) => void;
  readonly onKind: (kind: KindFilter) => void;
  readonly onMode: (mode: GroupMode) => void;
  readonly onSelecting: (selecting: boolean) => void;
}

const SelectToggle = ({ view, size }: { readonly view: View; readonly size: 'sm' | 'touch' }) => (
  <Button size={size} variant={view.selecting ? 'primary' : 'ghost'} icon="square-check" aria-pressed={view.selecting} onClick={() => view.onSelecting(!view.selecting)}>Select</Button>
);

const modeControl = (view: View, size: 'sm' | 'touch') => <SegmentedControl size={size} aria-label="Layout" items={MODES} value={view.mode} onValueChange={(next) => view.onMode(next as GroupMode)} />;
const searchBox = (view: View, size: 'sm' | 'touch') => (
  <Input variant="quiet" icon="search" size={size} aria-label="Search files" type="search" placeholder="Search files, milestones, notes…" value={view.query} onChange={(event) => view.onQuery(event.currentTarget.value)} className="flex-1 md:basis-40" />
);

function Files({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const read = () => socket.call('files.list', {}, projectId);
  const list = useRemote(read);
  const reload = () => void list.run(read, 'Could not read');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [mode, setMode] = useState<GroupMode>('work');
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [filtering, setFiltering] = useState(false);
  const [opened, setOpened] = useState<{ readonly path: string; readonly attempt: number } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ readonly what: 'attach' | 'delete'; readonly paths: readonly string[] } | null>(null);
  const [editing, setEditing] = useState<{ readonly path: string | null } | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const upload = useUploads(projectId, reload);
  const drop = useFileDrop(upload.send);
  const chooser = useFilePicker(upload.send);

  const files = list.value?.files ?? null;
  const all = useMemo(() => files ?? [], [files]);
  const shown = useMemo(() => filterProjectFiles(all, query, kind), [all, query, kind]);
  const counts = useMemo(() => kindCounts(all, query), [all, query]);
  const chosen = useMemo(() => all.filter((file) => picked.has(file.path)), [all, picked]);
  const view: View = { query, kind, mode, selecting, counts, onQuery: setQuery, onKind: setKind, onMode: setMode, onSelecting: (on) => { setSelecting(on); setPicked(new Set()); } };
  const toggle = (path: string) => setPicked((now) => { const next = new Set(now); if (!next.delete(path)) next.add(path); return next; });
  const open = (path: string) => {
    setFailed(null);
    // a Living Doc is read and written in the editor; any other file opens in the viewer
    if (all.some((file) => file.path === path && file.kind === 'doc')) setEditing({ path });
    else setOpened((last) => ({ path, attempt: (last?.attempt ?? 0) + 1 }));
  };
  const notices = [upload.status, failed === null ? null : { text: failed, failed: true }, files === null || list.error === null ? null : { text: list.error, failed: true }];

  return (
    <>
      <DocumentsHeader projectId={projectId} tab="files" actions={<HeaderActions phone={phone} canClean={all.length > 0} onNewDoc={() => setEditing({ path: null })} onUpload={chooser.open} onCleanUp={() => setCleaning(true)} />} />
      {chooser.element}
      <Page>
        <div {...drop.handlers} className={cn('flex flex-1 flex-col gap-4 rounded-lg border border-transparent', drop.highlight)}>
          <FileFilters phone={phone} view={view} onFilters={() => setFiltering(true)} />
          {notices.map((notice, index) => notice !== null && <Said key={index} alert={notice.failed}>{notice.text}</Said>)}
          {selecting && <BulkBar chosen={chosen} onClear={() => setPicked(new Set())} onAttach={() => setAsking({ what: 'attach', paths: chosen.map((file) => file.path) })} onDelete={() => setAsking({ what: 'delete', paths: chosen.map((file) => file.path) })} />}
          <FilesBody files={files} error={list.error} shown={shown} mode={mode} projectId={projectId} phone={phone} selecting={selecting} picked={picked} onRetry={reload}
            onOpen={open} onToggle={toggle} onAttach={(path) => setAsking({ what: 'attach', paths: [path] })} onDelete={(path) => setAsking({ what: 'delete', paths: [path] })} />
        </div>
      </Page>
      {phone && <FilterSheet open={filtering} onOpenChange={setFiltering} view={view} />}
      {opened !== null && <OpenedRecord key={opened.attempt} record={{ path: opened.path, url: recordUrlOf(projectId, opened.path) }} onClose={() => setOpened(null)} onFail={setFailed} />}
      <OpenCleanup open={cleaning} projectId={projectId} onClose={() => setCleaning(false)} onCleaned={reload} />
      <EditedDoc projectId={projectId} editing={editing} files={all} onClose={() => setEditing(null)} onChanged={reload} />
      {asking !== null && <FileDialogs projectId={projectId} asking={asking} files={all} onClose={() => setAsking(null)} onAttached={reload} onDeleted={() => { setPicked(new Set()); reload(); }} />}
    </>
  );
}

/** The clean-up sheet while it is open: mounted afresh each time, so it always previews what is there now. */
const OpenCleanup = ({ open, ...rest }: ComponentProps<typeof CleanupSheet> & { readonly open: boolean }) => (open ? <CleanupSheet {...rest} /> : null);

interface EditedDocProps {
  readonly projectId: string;
  /** The Living Doc being edited (`path` null: a new one); null: none is. */
  readonly editing: { readonly path: string | null } | null;
  readonly files: readonly ProjectFile[];
  readonly onClose: () => void;
  readonly onChanged: () => void;
}

/** The editor for a new doc or an existing one; a doc that has left the list (deleted) has nothing to edit. */
function EditedDoc({ editing, files, ...rest }: EditedDocProps) {
  if (editing === null) return null;
  const file = editing.path === null ? null : files.find((each) => each.path === editing.path);
  if (file === undefined) return null;
  return <DocEditorSheet key={editing.path ?? 'new'} file={file} {...rest} />;
}

interface HeaderActionsProps {
  readonly phone: boolean;
  /** Clean up has nothing to offer while there are no files. */
  readonly canClean: boolean;
  readonly onNewDoc: () => void;
  readonly onUpload: () => void;
  readonly onCleanUp: () => void;
}

/** The page's actions: start a Living Doc, upload files, clean up. */
const HeaderActions = ({ phone, canClean, onNewDoc, onUpload, onCleanUp }: HeaderActionsProps) => (phone
  ? <><IconButton icon="plus" label="New doc" size="touch" onClick={onNewDoc} /><IconButton icon="upload" label="Upload" size="touch" onClick={onUpload} /><IconButton icon="eraser" label="Clean up" size="touch" disabled={!canClean} onClick={onCleanUp} /></>
  : <><Button variant="primary" icon="plus" onClick={onNewDoc}>New doc</Button><Button icon="upload" onClick={onUpload}>Upload</Button><Button icon="eraser" disabled={!canClean} onClick={onCleanUp}>Clean up…</Button></>);

function FileFilters({ phone, view, onFilters }: { readonly phone: boolean; readonly view: View; readonly onFilters: () => void }) {
  const count = view.counts[view.kind];
  const total = <span className="caption shrink-0 tabular-nums text-muted-foreground">{count} {count === 1 ? 'file' : 'files'}</span>;
  if (phone) return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        {searchBox(view, 'touch')}
        <Button variant="ghost" size="touch" icon="sliders-horizontal" onClick={onFilters}>Filter</Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-52">{modeControl(view, 'touch')}</div>
        {total}
      </div>
      {view.kind !== 'all' && <div><Chip removeLabel={`Remove ${KIND_PLURAL[view.kind]} filter`} onRemove={() => view.onKind('all')}>{KIND_PLURAL[view.kind]}</Chip></div>}
    </div>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      {searchBox(view, 'sm')}
      <Select variant="ghost" label="Kind" size="sm" value={view.kind} onValueChange={(next) => view.onKind(next as KindFilter)}
        options={KIND_FILTERS.map(({ value, label }) => ({
          value, label: <>{label}<span className="ml-2 tabular-nums text-muted-foreground in-[[data-slot=select-value]]:hidden">{view.counts[value]}</span></>,
        }))} />
      {modeControl(view, 'sm')}
      <SelectToggle view={view} size="sm" />
      {total}
    </div>
  );
}

interface FileDialogsProps {
  readonly projectId: string;
  readonly asking: { readonly what: 'attach' | 'delete'; readonly paths: readonly string[] };
  readonly files: readonly ProjectFile[];
  readonly onClose: () => void;
  readonly onAttached: () => void;
  readonly onDeleted: () => void;
}

/** The Attach to… or Delete dialog for the files asked about. */
function FileDialogs({ projectId, asking, files, onClose, onAttached, onDeleted }: FileDialogsProps) {
  if (asking.what === 'attach') return <AttachFilesDialog projectId={projectId} paths={asking.paths} onClose={onClose} onAttached={onAttached} />;
  return <DeleteFilesDialog projectId={projectId} files={files.filter((file) => asking.paths.includes(file.path))} onClose={onClose} onDeleted={onDeleted} />;
}

interface UploadStatus {
  readonly text: string;
  readonly failed: boolean;
}

/** Uploads picked or dropped files sequentially into the project, queueing overlapping batches; `onDone` once done if any succeeded. */
function useUploads(projectId: string, onDone: () => void) {
  const [status, setStatus] = useState<UploadStatus | null>(null);
  const queue = useRef<File[]>([]);
  const running = useRef(false);
  const live = useRef(true);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      queue.current.length = 0;
    };
  }, []);

  const drain = async () => {
    if (running.current) return;
    running.current = true;
    try {
      let total = 0;
      let uploaded = 0;
      const failures: string[] = [];
      while (live.current && queue.current.length > 0) {
        const file = queue.current.shift();
        if (file === undefined) break;
        total += 1;
        setStatus({ text: `Uploading ${file.name} (${total} of ${total + queue.current.length})…`, failed: false });
        try {
          await uploadFile(projectId, file);
          uploaded += 1;
        } catch (error) {
          failures.push(`${file.name}: ${messageOf(error)}`);
        }
      }
      if (!live.current) return;
      setStatus(failures.length === 0 ? null : { text: `${failures.length} of ${total} couldn't be uploaded. ${failures.join(' ')}`, failed: true });
      if (uploaded > 0) doneRef.current();
    } finally {
      running.current = false;
    }
  };

  const send = (picked: File[]) => {
    if (picked.length === 0) return;
    queue.current.push(...picked);
    void drain();
  };
  return { status, send };
}

interface FilesBodyProps {
  readonly files: readonly ProjectFile[] | null;
  readonly error: string | null;
  readonly shown: readonly ProjectFile[];
  readonly mode: GroupMode;
  readonly projectId: string;
  readonly phone: boolean;
  readonly selecting: boolean;
  readonly picked: ReadonlySet<string>;
  readonly onRetry: () => void;
  readonly onOpen: (path: string) => void;
  readonly onToggle: (path: string) => void;
  readonly onAttach: (path: string) => void;
  readonly onDelete: (path: string) => void;
}

const LIST_STYLE = 'rounded-none border-0 bg-transparent tabular-nums [&>header]:px-1';
const ROW_STYLE = 'px-1 md:min-h-11 md:py-1';

/** The file list, or why there is none: still being read, failed to read, none kept yet, or none matching. */
function FilesBody({ files, error, shown, mode, onRetry, ...rows }: FilesBodyProps) {
  if (files === null) {
    if (error !== null) {
      return (
        <Panel tone="failed">
          <PanelRow>
            <span role="alert" className="flex min-w-0 flex-1 flex-col">
              <span className="label">Couldn't load files</span>
              <span className="small break-words text-muted-foreground">{error}</span>
            </span>
            <Button size="sm" onClick={onRetry}>Retry</Button>
          </PanelRow>
        </Panel>
      );
    }
    return (
      <div role="status" aria-label="Reading the files" aria-busy="true">
        <Panel className={LIST_STYLE} title={<Skeleton className="h-3 w-28" />}>
          {[0, 1, 2].map((each) => (
            <PanelRow key={each} touch={rows.phone}>
              <Skeleton className="size-9" />
              <div className="flex flex-1 flex-col gap-1.5">
                <Skeleton className="h-3 w-2/5" />
                <Skeleton className="h-3 w-3/5" />
                {rows.phone && <Skeleton className="h-3 w-1/4" />}
              </div>
            </PanelRow>
          ))}
        </Panel>
      </div>
    );
  }
  if (files.length === 0) return <EmptyState size="page" icon="file-text" title="No files yet" description="Docs, reports, designs and screenshots from milestones, slices and Lead chats appear here." />;
  if (shown.length === 0) return <EmptyState size="inline" description="No files match." />;
  if (mode === 'recent') return <RecentList files={listRecent(shown)} {...rows} />;
  return <Groups groups={mode === 'work' ? groupFilesByWork(shown) : groupFilesByType(shown)} {...rows} />;
}

type RowActions = Omit<FilesBodyProps, 'files' | 'error' | 'shown' | 'mode' | 'onRetry'>;

/** Of `total` rows paged by `page`, how many show after `pages` pages were asked for, and how many the next page adds. */
function reveal(page: number, pages: number, total: number): { readonly count: number; readonly next: number } {
  const count = Math.min(page * pages, total);
  return { count, next: Math.min(page, total - count) };
}

function Groups({ groups, ...rows }: { readonly groups: readonly FileGroup[] } & RowActions) {
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const [more, setMore] = useState<Readonly<Record<string, number>>>({});
  return (
    <>
      {groups.map((group) => {
        const expanded = group.collapsed === flipped.has(group.key);
        const paged = group.page === null ? null : reveal(group.page, 1 + (more[group.key] ?? 0), group.files.length);
        return (
          <GroupPanel key={group.key} group={group} expanded={expanded} projectId={rows.projectId} phone={rows.phone}
            onToggle={() => setFlipped((now) => { const next = new Set(now); if (!next.delete(group.key)) next.add(group.key); return next; })}>
            {expanded && (
              <>
                {group.files.slice(0, paged?.count).map((entry) => <FileRow key={entry.file.path} entry={entry} unlinkedBadge={group.source === 'type'} archived={group.source === 'archived'} {...rows} />)}
                {paged !== null && paged.next > 0 && (
                  <Button variant="ghost" className="max-md:min-h-11" block onClick={() => setMore((now) => ({ ...now, [group.key]: (now[group.key] ?? 0) + 1 }))} icon="chevron-down">{`Show ${paged.next} more`}</Button>
                )}
              </>
            )}
          </GroupPanel>
        );
      })}
    </>
  );
}

interface GroupPanelProps {
  readonly group: FileGroup;
  readonly expanded: boolean;
  readonly projectId: string;
  readonly phone: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}

/** A group's panel: its title (which folds it), count, what it is, and for a milestone its status and a way into it. */
function GroupPanel({ group, expanded, projectId, phone, onToggle, children }: GroupPanelProps) {
  const { milestone } = group;
  const status = milestone === null ? null : MILESTONE_STATUS_TONE[milestone.status];
  const toMilestone = milestone === null ? null : () => navigate(projectHref(projectId, 'work', { milestone: milestone.id }));
  const title = (
    <button type="button" aria-expanded={expanded} onClick={onToggle} className="flex min-w-0 cursor-pointer max-md:min-h-11 items-center gap-2 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-primary">
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} className="text-muted-foreground" />
      <span className="truncate">{group.title}</span>
    </button>
  );
  const actions = (
    <>
      {status !== null && <span className="caption inline-flex shrink-0 items-center gap-1.5 text-muted-foreground"><StatusDot tone={status.tone} />{status.word}</span>}
      {!phone && group.caption !== null && <span className="caption font-normal text-muted-foreground">{group.caption}</span>}
      {toMilestone !== null && (phone ? <IconButton icon="external-link" label={`Open milestone ${group.title}`} size="touch" onClick={toMilestone} /> : <Button size="sm" variant="ghost" onClick={toMilestone}>Open milestone</Button>)}
    </>
  );
  return <Panel className={LIST_STYLE} title={title} count={group.files.length} actions={actions}>{children}</Panel>;
}

function RecentList({ files, ...rows }: { readonly files: readonly GroupedFile[] } & RowActions) {
  const [pages, setPages] = useState(1);
  const { count, next } = reveal(RECENT_PAGE, pages, files.length);
  return (
    <Panel className={LIST_STYLE}>
      {files.slice(0, count).map((entry) => <FileRow key={entry.file.path} entry={entry} unlinkedBadge {...rows} />)}
      {next > 0 && <Button variant="ghost" className="max-md:min-h-11" block onClick={() => setPages((now) => now + 1)}>{`Load ${next} older`}</Button>}
    </Panel>
  );
}

const stop = { onClick: (event: { stopPropagation: () => void }) => event.stopPropagation() };

interface FileRowProps extends RowActions {
  readonly entry: GroupedFile;
  /** Say it when a file nothing is attached to sits outside a group that already says so. */
  readonly unlinkedBadge: boolean;
  /** Whether the row sits in an archived milestone group, so `+N` describes archived milestones. */
  readonly archived?: boolean;
}

/** What made a file or holds it: its trigger or playbook, else the first milestone it is attached to, else Visual QA. */
function sourceOf(file: ProjectFile): string | null {
  const { origin } = file;
  if (origin?.kind === 'trigger') return origin.triggerName;
  if (origin?.kind === 'playbook') return origin.workflowTitle;
  const attached = file.attachments[0];
  if (attached !== undefined) return attached.milestoneCode ?? attached.milestoneTitle;
  return origin?.kind === 'visual_qa' ? 'Visual QA' : null;
}

/** A Living Doc says whether every prompt carries it; any other file says what it is and what made it or holds it. */
function rowFacts(file: ProjectFile): { readonly detail: string; readonly cue: string } {
  const size = formatBytes(file.bytes);
  if (file.kind === 'doc') return { detail: file.summary ?? 'No summary', cue: `Edited ${ago(file.mtimeMs)} · ${size}` };
  return { detail: [KIND_LABEL[file.kind], sourceOf(file), size].filter((part) => part !== null).join(' · '), cue: ago(file.mtimeMs) };
}

const extraTitle = (extra: number, archived: boolean): string =>
  `Also attached to ${extra} more ${archived ? 'archived' : 'active'} ${extra === 1 ? 'milestone' : 'milestones'}`;

/** The row's title line: a report's or design's title, else its file name, then what is worth saying about it. */
function FileTitle({ entry, unlinkedBadge, archived = false }: { readonly entry: GroupedFile; readonly unlinkedBadge: boolean; readonly archived?: boolean }) {
  const { file, extra } = entry;
  const titled = file.kind === 'report' || file.kind === 'design';
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {titled ? <Text truncate className="label">{file.title}</Text> : <Text variant="code" truncate>{file.name}</Text>}
      {file.kind === 'doc' && (file.alwaysInclude ? <Badge className="bg-primary/12 text-primary"><Icon name="pin" size={12} />Always include</Badge> : <Badge variant="outline">Indexed</Badge>)}
      {extra > 0 && <Badge variant="outline" title={extraTitle(extra, archived)}>{`+${extra}`}</Badge>}
      {unlinkedBadge && file.kind !== 'doc' && file.attachments.length === 0 && <Badge variant="outline">Unlinked</Badge>}
    </span>
  );
}

interface FileActionsProps {
  readonly file: ProjectFile;
  readonly phone: boolean;
  readonly onAttach: (path: string) => void;
  readonly onDelete: (path: string) => void;
}

/** Attach to… and Delete: two icon buttons on a desktop, a menu on a phone. */
function FileActions({ file, phone, onAttach, onDelete }: FileActionsProps) {
  const actions = [
    { id: 'attach', label: 'Attach to…', icon: 'paperclip', onSelect: () => onAttach(file.path) },
    { id: 'delete', label: 'Delete', icon: 'trash-2', destructive: true, onSelect: () => onDelete(file.path) },
  ] as const;
  return (
    <span {...stop} className="flex shrink-0 items-center">
      {phone ? <ActionMenu label={`Actions for ${file.name}`} variant="ghost" size="touch" items={actions} /> : (
        <>
          <IconButton icon="paperclip" size="sm" label={`Attach ${file.name}`} title="Attach to…" onClick={() => onAttach(file.path)} />
          <IconButton icon="trash-2" size="sm" label={`Delete ${file.name}`} title="Delete" className="hover:text-destructive" onClick={() => onDelete(file.path)} />
        </>
      )}
    </span>
  );
}

function FileRow({ entry, unlinkedBadge, archived = false, projectId, phone, selecting, picked, onOpen, onToggle, onAttach, onDelete }: FileRowProps) {
  const { file } = entry;
  const { detail, cue } = rowFacts(file);
  return (
    <PanelRow className={ROW_STYLE} touch={phone} onClick={() => (selecting ? onToggle(file.path) : onOpen(file.path))}>
      {selecting && <span {...stop}><Checkbox checked={picked.has(file.path)} onCheckedChange={() => onToggle(file.path)}><span className="sr-only">{`Select ${file.name}`}</span></Checkbox></span>}
      <FileThumb projectId={projectId} file={file} />
      <div className="flex min-w-0 flex-1 flex-col">
        <FileTitle entry={entry} unlinkedBadge={unlinkedBadge} archived={archived} />
        <span className="small truncate text-muted-foreground">{detail}</span>
        {phone && <span className="caption text-muted-foreground">{cue}</span>}
      </div>
      {!phone && <span className="caption shrink-0 tabular-nums text-muted-foreground">{cue}</span>}
      {!selecting && <FileActions file={file} phone={phone} onAttach={onAttach} onDelete={onDelete} />}
    </PanelRow>
  );
}

interface BulkBarProps {
  readonly chosen: readonly ProjectFile[];
  readonly onClear: () => void;
  readonly onAttach: () => void;
  readonly onDelete: () => void;
}

function BulkBar({ chosen, onClear, onAttach, onDelete }: BulkBarProps) {
  const none = chosen.length === 0;
  return (
    <section aria-label="Bulk actions" className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 rounded-lg bg-card px-4 py-2 tabular-nums max-md:[&>button]:min-h-11">
      <Icon name="square-check" size={14} className="text-primary" />
      <span className="label min-w-0 flex-1 max-md:basis-3/4">
        {`${chosen.length} selected`}
        <span className="font-normal text-muted-foreground">{` · ${formatBytes(chosen.reduce((sum, file) => sum + file.bytes, 0))}`}</span>
      </span>
      <Button size="sm" variant="ghost" disabled={none} onClick={onClear}>Clear</Button>
      <Button size="sm" icon="paperclip" disabled={none} onClick={onAttach}>Attach to…</Button>
      <Button size="sm" variant="danger" icon="trash-2" disabled={none} onClick={onDelete}>Delete selected</Button>
    </section>
  );
}

/** A phone's filters: the kind and Select, which the desktop filter line holds. */
function FilterSheet({ open, onOpenChange, view }: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void; readonly view: View }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} kind="form" title="Filter files" footer={<Button variant="primary" size="touch" block onClick={() => onOpenChange(false)}>Done</Button>}>
      <div className="flex flex-col gap-4 p-4">
        <div role="group" aria-label="Kind" className="flex flex-col">
          {KIND_FILTERS.map(({ value, label }) => (
            <Button key={value} size="touch" variant="ghost" aria-pressed={view.kind === value} onClick={() => view.onKind(value)}>
              {label}<span className="ml-auto tabular-nums text-muted-foreground">{view.counts[value]}</span>
              {view.kind === value && <Icon name="check" size={16} />}
            </Button>
          ))}
        </div>
        <SelectToggle view={view} size="touch" />
      </div>
    </Sheet>
  );
}

interface RuleSet {
  readonly id: 'global' | 'project';
  readonly title: string;
  readonly scope: string;
  readonly description: string;
  /** What the server last answered; null while it is read. */
  readonly value: { readonly content: string; readonly importedFromV2At?: number | null | undefined } | null;
  readonly busy: boolean;
  readonly error: string | null;
  /** Writes the rules; resolves to null on success, or an error message on failure. */
  readonly write: (content: string) => Promise<string | null>;
}

async function writeRules<T>(remote: Remote<T>, commit: () => Promise<T>): Promise<string | null> {
  let failure: string | null = null;
  const ok = await remote.run(async () => {
    try {
      return await commit();
    } catch (error) {
      failure = `Not saved: ${messageOf(error)}`;
      throw error;
    }
  });
  return ok ? null : (failure ?? 'Not saved');
}

/** The two rule sets every prompt carries: the host's, then the project's; each opens in its own sheet to edit. */
function HouseRules({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const global = useRemote(() => socket.call('global.rules', { op: 'get' }));
  const project = useRemote(() => socket.call('roadmap.rules', { op: 'get' }, projectId));
  const [editing, setEditing] = useState<RuleSet['id'] | null>(null);
  const sets: readonly RuleSet[] = [
    { id: 'global', title: 'Global engineering standards', scope: 'Every project', description: "Followed by every project's agents, on top of each project's own rules.", value: global.value, busy: global.busy, error: global.error, write: (content) => writeRules(global, () => socket.call('global.rules', { op: 'set', content })) },
    { id: 'project', title: 'Project house rules', scope: 'This project', description: "This project's own rules for its agents.", value: project.value, busy: project.busy, error: project.error, write: (content) => writeRules(project, () => socket.call('roadmap.rules', { op: 'set', content }, projectId)) },
  ];
  const editor = sets.find((each) => each.id === editing);
  return (
    <>
      <DocumentsHeader projectId={projectId} tab="rules" />
      <Page width="narrow">
        <Panel className="border-0 tabular-nums [&>div]:divide-y-0" title="House rules" count={sets.length} actions={<span className="caption font-normal text-muted-foreground">Always included in every prompt</span>}>
          {sets.map((set) => <RulesRow key={set.id} set={set} onEdit={() => setEditing(set.id)} />)}
        </Panel>
      </Page>
      {editor !== undefined && <RulesSheet key={editor.id} set={editor} onClose={() => setEditing(null)} />}
    </>
  );
}

const sizeOfText = (content: string): string => formatBytes(new TextEncoder().encode(content).length);

function RulesRow({ set, onEdit }: { readonly set: RuleSet; readonly onEdit: () => void }) {
  return (
    <PanelRow>
      <IconTile icon="scroll-text" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5 max-md:flex-wrap"><Text className="label" truncate>{set.title}</Text><Badge variant="outline">{set.scope}</Badge></span>
        {set.error !== null && set.value === null ? <Said alert>{set.error}</Said> : <span className="small truncate text-muted-foreground">{set.description}</span>}
      </div>
      {set.busy && !set.value ? <Skeleton className="h-3 w-10" /> : <span className="caption shrink-0 tabular-nums text-muted-foreground">{set.value && sizeOfText(set.value.content)}</span>}
      <Button size="sm" className="max-md:min-h-11" disabled={set.value === null} onClick={onEdit} aria-label={`Edit ${set.title}`}>Edit</Button>
    </PanelRow>
  );
}

/** One rule set's text in a sheet: Save writes it and closes the sheet, a refusal says why and keeps the text. */
function RulesSheet({ set, onClose }: { readonly set: RuleSet; readonly onClose: () => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const [content, setContent] = useDraft(set.value?.content ?? '');
  const [saveError, setSaveError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const save = async () => {
    setSaveError(null);
    const error = await set.write(content);
    if (!live.current) return;
    if (error === null) onClose();
    else setSaveError(error);
  };
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="form" title={set.title} badges={<Badge variant="outline">{set.scope}</Badge>}
      footer={<RulesFooter set={set} phone={phone} unchanged={set.value === null || content === set.value.content} onCancel={onClose} onSave={() => void save()} />}>
      <div className="flex flex-col gap-2 p-4 md:px-6">
        {set.value !== null
          ? <Textarea code aria-label={set.title} rows={phone ? 16 : 18} className="field-sizing-fixed resize-y" value={content} onChange={(event) => setContent(event.currentTarget.value)} />
          : set.error === null && <Skeleton className="h-40 w-full" />}
        <ImportedNote at={set.value?.importedFromV2At ?? null} />
        {saveError !== null && <Said alert>{saveError}</Said>}
      </div>
    </Sheet>
  );
}

interface RulesFooterProps {
  readonly set: RuleSet;
  readonly phone: boolean;
  readonly unchanged: boolean;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}

function RulesFooter({ set, phone, unchanged, onCancel, onSave }: RulesFooterProps) {
  const size = phone ? 'touch' : 'md';
  return (
    <>
      <Button size={size} onClick={onCancel}>Cancel</Button>
      <Button variant="primary" size={size} disabled={unchanged} loading={set.busy} onClick={onSave}>{set.busy ? 'Saving…' : 'Save'}</Button>
    </>
  );
}

const ImportedNote = ({ at }: { readonly at: number | null }) =>
  at === null ? null : <Text variant="small" muted>Imported from v2 on {new Date(at).toLocaleDateString()}</Text>;
