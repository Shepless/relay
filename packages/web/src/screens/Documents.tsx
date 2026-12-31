import { recordUrlOf, type RpcInput } from '@relay-v3/contract';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFileDrop, useFilePicker } from '../components/attachments';
import { CleanupSheet } from '../components/CleanupSheet';
import { DocEditorSheet } from '../components/DocEditorSheet';
import { AttachFilesDialog, DeleteFilesDialog } from '../components/FileAttachDialog';
import { FileThumb } from '../components/FileThumb';
import {
  filterProjectFiles, formatBytes, groupFilesByType, groupFilesByWork, kindCounts, KIND_LABEL, KIND_PLURAL, listRecent, RECENT_PAGE,
  type FileGroup, type GroupedFile, type GroupMode, type KindFilter, type ProjectFile,
} from '../components/files-grouping';
import { useOwnerDraft } from '../components/owner-draft-handoff';
import { OwnerList } from '../components/OwnerList';
import { OpenedRecord } from '../components/records';
import { Button, IconButton } from '../components/relay/Button';
import { Chip, Skeleton } from '../components/relay/Extras';
import { Checkbox, Input, Select, Switch } from '../components/relay/Form';
import { Icon } from '../components/relay/Icon';
import { Text } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { PickRow } from '../components/relay/Mobile';
import { EmptyState, FlatGroup, FlatList, FlatListRow, pressable } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot, MILESTONE_STATUS_TONE } from '../components/relay/Status';
import { Page, Sheet } from '../components/relay/Templates';
import { MobileTabBar, Tabs } from '../components/relay/Tabs';
import { ErrorNote } from '../components/relay/ErrorNote';
import { StandardsEditor } from '../components/StandardsEditor';
import { useRemote } from '../components/SettingsPanel';
import { ago } from '../components/work-index';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf, rawTextOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { RpcFailure } from '../transport/rpc';
import { useStore } from '../transport/store';
import { uploadFile } from '../transport/uploads';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ExitPresence } from '../ui/presence';

export function Documents({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const tab = useLocation().params.get('tab') === 'standards' ? 'standards' : 'files';
  const tabs = <Tabs items={[{ value: 'files', label: 'Files' }, { value: 'standards', label: 'Standards & modules' }]}
    value={tab} variant={phone ? 'touch' : 'bar'}
    onValueChange={next => navigate(projectHref(projectId, 'documents', { tab: next === 'files' ? undefined : next }))} />;
  const header = (actions?: ReactNode) => (
    <>
      <PageHeader title="Documents" tabs={phone ? undefined : tabs} actions={actions} />
      {phone && <MobileTabBar>{tabs}</MobileTabBar>}
    </>
  );
  return (
    <Fragment key={projectId}>
      <DocumentPanel active={tab === 'files'}>
        <Files projectId={projectId} phone={phone} header={tab === 'files' ? header : undefined} />
      </DocumentPanel>
      <DocumentPanel active={tab === 'standards'}>
        {tab === 'standards' && header()}
        <Page width="narrow" gap={4}>
          <ProjectStandards projectId={projectId} />
          <ProjectOwners projectId={projectId} />
        </Page>
      </DocumentPanel>
    </Fragment>
  );
}

// Defer the first read, then keep drafts and pending uploads alive across tab changes.
function DocumentPanel({ active, children }: { readonly active: boolean; readonly children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  if (!active && !visited) return null;
  return <div hidden={!active} className={active ? 'contents' : undefined}>{children}</div>;
}

function ProjectStandards({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const online = useStore(socket.connection, status => status === 'open');
  const readHost = () => socket.call('global.rules', { op: 'standards' });
  const projectStandards = async (input: RpcInput<'global.rules'>) => {
    const result = await socket.call('roadmap.rules', input, projectId);
    if (!('tokens' in result)) throw new Error('Expected project standards but received modules.');
    return result;
  };
  const readProject = () => projectStandards({ op: 'standards' });
  const host = useRemote(readHost);
  const project = useRemote(readProject);
  const failed = host.failed ?? project.failed;
  const retry = () => {
    if (host.failed) void host.run(readHost, 'Could not read host standards');
    if (project.failed) void project.run(readProject, 'Could not read project standards');
  };
  const editingHost = useLocation().settings?.tab === 'rules';
  const wasEditingHost = useRef(editingHost);
  useEffect(() => {
    // Host settings open over this page. Refresh inherited rows without losing the project draft.
    if (wasEditingHost.current && !editingHost) void host.run(readHost, 'Could not read host standards');
    wasEditingHost.current = editingHost;
  }, [editingHost]);

  return (
    <>
      {failed && <div><ErrorNote {...failed} /><Button size="sm" onClick={retry}>Retry</Button></div>}
      {host.value && project.value ? (
        <StandardsEditor inherited={host.value.rows} saved={project.value} disabled={!online} onSave={async input => {
          try {
            return await projectStandards({ op: 'saveStandards', ...input });
          } catch (error) {
            if (error instanceof RpcFailure && error.code === 'conflict') void project.run(readProject, 'Could not read project standards');
            throw error;
          }
        }} />
      ) : !failed && <Skeleton className="h-48 w-full" />}
    </>
  );
}

function ProjectOwners({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const online = useStore(socket.connection, status => status === 'open');
  const call = (input: RpcInput<'roadmap.rules'>) => socket.call('roadmap.rules', input, projectId);
  const list = async (input: Extract<RpcInput<'roadmap.rules'>, { op: 'owners' | 'saveOwners' }>) => {
    const result = await call(input);
    if (!('configured' in result)) throw new Error('Expected the project modules.');
    return { ...result, rows: [...result.rows], missing: result.missing ?? [] };
  };
  const read = () => list({ op: 'owners' });
  const owners = useRemote(read);
  const reload = () => owners.run(read, 'Could not read modules');
  const { draft: handoff, clear } = useOwnerDraft(projectId, useLocation().params.get('protect'));

  return <>
    {owners.failed && <div><ErrorNote {...owners.failed} /><Button size="sm" onClick={reload}>Retry</Button></div>}
    {owners.value ? <OwnerList saved={owners.value} disabled={!online} handoff={handoff} onHandoffDone={clear}
      onDraft={async () => {
        const result = await call({ op: 'draftOwners' });
        if (!('hasCode' in result)) throw new Error('Expected a draft list of modules.');
        return result;
      }}
      onPreview={async (proposal, cursor) => {
        try {
          const result = await call({ op: 'previewOwners', ...proposal, ...(cursor && { cursor }) });
          if (!('impacted' in result)) throw new Error('Expected a module preview.');
          return result;
        } catch (error) {
          void reload();
          throw error;
        }
      }}
      onLookup={async (id, cursor) => {
        const result = await call({ op: 'lookupOwner', id, ...(cursor && { cursor }) });
        if (!('sites' in result)) throw new Error('Expected outside uses.');
        return result;
      }}
      onSave={async proposal => {
        try {
          const saved = await list({ op: 'saveOwners', ...proposal });
          await owners.run(async () => saved);
        } catch (error) {
          // A target change can arrive as an ordinary engine failure. Refresh without remounting the sheet.
          void reload();
          if (error instanceof RpcFailure && rawTextOf(error) === 'Missing or invalid module path') {
            throw new Error('A module path is missing or invalid. Check that each file or folder is committed.');
          }
          throw error;
        }
      }}
    /> : !owners.failed && <Skeleton className="h-32 w-full" />}
  </>;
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

const SelectToggle = ({ view, size }: { readonly view: View; readonly size: 'sm' | 'md' }) => (
  <Button size={size} variant={view.selecting ? 'primary' : 'ghost'} icon="square-check" aria-pressed={view.selecting} className="rounded-full" onClick={() => view.onSelecting(!view.selecting)}>Select</Button>
);

const modeControl = (view: View, size: 'sm' | 'touch', block = false) => (
  <SegmentedControl size={size} block={block} aria-label="Layout" items={MODES} value={view.mode} onValueChange={(next) => view.onMode(next as GroupMode)} />
);
const searchBox = (view: View, phone: boolean) => (
  <Input
    variant="toolbar"
    icon="search"
    size={phone ? 'md' : 'sm'}
    aria-label="Search files"
    type="search"
    placeholder={phone ? 'Search files…' : 'Search files, milestones, notes…'}
    value={view.query}
    onChange={(event) => view.onQuery(event.currentTarget.value)}
    className={cn('min-w-0 flex-1', !phone && 'md:w-72 md:flex-none')}
  />
);

function Files({ projectId, phone, header }: { readonly projectId: string; readonly phone: boolean; readonly header: ((actions: ReactNode) => ReactNode) | undefined }) {
  const socket = useTransport();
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
      {header?.(<HeaderActions phone={phone} canClean={all.length > 0} onNewDoc={() => setEditing({ path: null })} onUpload={chooser.open} onCleanUp={() => setCleaning(true)} />)}
      {chooser.element}
      <Page>
        <div {...drop.handlers} className={cn('flex flex-1 flex-col gap-3 rounded-lg border border-transparent md:gap-4', drop.highlight)}>
          <FileFilters phone={phone} view={view} onFilters={() => setFiltering(true)} />
          {notices.map((notice, index) => notice !== null && <Said key={index} alert={notice.failed}>{notice.text}</Said>)}
          {selecting && <BulkBar chosen={chosen} onClear={() => setPicked(new Set())} onAttach={() => setAsking({ what: 'attach', paths: chosen.map((file) => file.path) })} onDelete={() => setAsking({ what: 'delete', paths: chosen.map((file) => file.path) })} />}
          <FilesBody files={files} error={list.error} shown={shown} mode={mode} projectId={projectId} phone={phone} selecting={selecting} picked={picked} onRetry={reload}
            onOpen={open} onToggle={toggle} onAttach={(path) => setAsking({ what: 'attach', paths: [path] })} onDelete={(path) => setAsking({ what: 'delete', paths: [path] })} />
        </div>
      </Page>
      {phone && <FilterSheet open={filtering} onOpenChange={setFiltering} view={view} />}
      {opened !== null && <OpenedRecord key={opened.attempt} record={{ path: opened.path, url: recordUrlOf(projectId, opened.path) }} onClose={() => setOpened(null)} onFail={setFailed} />}
      <ExitPresence value={cleaning || null}>{() => <CleanupSheet projectId={projectId} onClose={() => setCleaning(false)} onCleaned={reload} />}</ExitPresence>
      <EditedDoc projectId={projectId} editing={editing} files={all} onClose={() => setEditing(null)} onChanged={reload} />
      <ExitPresence value={asking}>{(shown) => <FileDialogs projectId={projectId} asking={shown} files={all} onClose={() => setAsking(null)} onAttached={reload} onDeleted={() => { setPicked(new Set()); reload(); }} />}</ExitPresence>
    </>
  );
}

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
  const file = editing === null || editing.path === null ? null : files.find((each) => each.path === editing.path);
  const target = editing === null || file === undefined ? null : { key: editing.path ?? 'new', file };
  return <ExitPresence value={target}>{({ key, file: shown }) => <DocEditorSheet key={key} file={shown} {...rest} />}</ExitPresence>;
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
const HeaderActions = ({ phone, canClean, onNewDoc, onUpload, onCleanUp }: HeaderActionsProps) => (phone ? (
  <>
    <IconButton icon="plus" label="New doc" size="md" onClick={onNewDoc} />
    <ActionMenu
      label="More document actions"
      variant="ghost"
      size="md"
      items={[
        { id: 'upload', label: 'Upload', icon: 'upload', onSelect: onUpload },
        { id: 'cleanup', label: 'Clean up…', icon: 'eraser', disabled: !canClean, onSelect: onCleanUp },
      ]}
    />
  </>
) : (
  <>
    <Button variant="primary" icon="plus" onClick={onNewDoc}>New doc</Button>
    <Button icon="upload" onClick={onUpload}>Upload</Button>
    <Button icon="eraser" disabled={!canClean} onClick={onCleanUp}>Clean up…</Button>
  </>
));

function FileFilters({ phone, view, onFilters }: { readonly phone: boolean; readonly view: View; readonly onFilters: () => void }) {
  const count = view.counts[view.kind];
  const total = <span className="caption ml-auto shrink-0 tabular-nums text-muted-foreground">{count} {count === 1 ? 'file' : 'files'}</span>;
  if (phone) {
    const modeLabel = MODES.find((each) => each.value === view.mode)?.label ?? view.mode;
    const active = view.kind !== 'all' || view.selecting;
    return (
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          {searchBox(view, true)}
          <Button variant="toolbar" size="md" icon="sliders-horizontal" aria-haspopup="dialog" onClick={onFilters} className="shrink-0 rounded-full">
            Filter
            {active && <StatusDot tone="primary" label="Filters active" />}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <span className="caption text-muted-foreground">{`${modeLabel} layout${view.selecting ? ' · selecting' : ''}`}</span>
          {total}
        </div>
        {view.kind !== 'all' && <div><Chip removeLabel={`Remove ${KIND_PLURAL[view.kind]} filter`} onRemove={() => view.onKind('all')}>{KIND_PLURAL[view.kind]}</Chip></div>}
      </div>
    );
  }
  return (
    <div role="toolbar" aria-label="Filter files" className="flex flex-wrap items-center gap-2">
      {searchBox(view, false)}
      <Select
        variant="ghost"
        label="Kind"
        size="sm"
        value={view.kind}
        onValueChange={(next) => view.onKind(next as KindFilter)}
        className="rounded-full border border-raised-edge bg-edge px-2.5 enabled:hover:bg-glass-edge aria-expanded:bg-glass-edge"
        options={KIND_FILTERS.map(({ value, label }) => ({
          value, label: <>{label}<span className="ml-1.5 tabular-nums text-muted-foreground">{view.counts[value]}</span></>,
        }))}
      />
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

const FILE_ROW_DIVIDER = 'before:left-16 md:before:left-15';
const SELECT_ROW_DIVIDER = 'before:left-24 md:before:left-23';

/** The file list, or why there is none: still being read, failed to read, none kept yet, or none matching. */
function FilesBody({ files, error, shown, mode, onRetry, ...rows }: FilesBodyProps) {
  if (files === null) {
    if (error !== null) {
      return (
        <EmptyState
          size="page"
          tone="error"
          icon="circle-alert"
          title="Couldn't load files"
          description={error}
          action={<Button size="sm" icon="rotate-cw" onClick={onRetry}>Retry</Button>}
        />
      );
    }
    return (
      <div role="status" aria-label="Reading the files" aria-busy="true" className="flex min-w-0 flex-col pt-1 max-md:-mx-4">
        <div className="flex h-8 shrink-0 items-center px-4 md:px-0">
          <Skeleton className="h-3 w-28" />
        </div>
        <FlatList aria-label="Loading files">
          {[0, 1, 2].map((each) => (
            <FlatListRow key={each} className={FILE_ROW_DIVIDER}>
              <div className="flex min-h-14 items-center gap-3 px-4 py-2 md:min-h-12 md:px-3 md:py-1.5">
                <Skeleton className="size-9 rounded-md" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className={each === 1 ? 'h-3 w-1/3' : 'h-3 w-2/5'} />
                  <Skeleton className={each === 2 ? 'h-3 w-2/5' : 'h-3 w-3/5'} />
                </div>
                <Skeleton className="hidden h-3 w-6 md:block" />
              </div>
            </FlatListRow>
          ))}
        </FlatList>
      </div>
    );
  }
  if (files.length === 0) return <EmptyState size="page" icon="file-text" title="No files yet" description="Docs, reports, designs and screenshots from milestones, slices and Lead chats appear here." />;
  if (shown.length === 0) return <EmptyState size="inline" role="status" description="No files match." />;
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
    <div className="flex min-w-0 flex-col max-md:-mx-4">
      {groups.map((group) => {
        const expanded = group.collapsed === flipped.has(group.key);
        const paged = group.page === null ? null : reveal(group.page, 1 + (more[group.key] ?? 0), group.files.length);
        return (
          <GroupSection
            key={group.key}
            group={group}
            expanded={expanded}
            projectId={rows.projectId}
            phone={rows.phone}
            onToggle={() => setFlipped((now) => { const next = new Set(now); if (!next.delete(group.key)) next.add(group.key); return next; })}
          >
            {expanded && (
              <>
                <FlatList aria-label={group.title}>
                  {group.files.slice(0, paged?.count).map((entry) => (
                    <FileRow key={entry.file.path} entry={entry} unlinkedBadge={group.source === 'type'} archived={group.source === 'archived'} {...rows} />
                  ))}
                </FlatList>
                {paged !== null && paged.next > 0 && (
                  <div className="flex justify-center pt-1">
                    <Button variant="ghost" onClick={() => setMore((now) => ({ ...now, [group.key]: (now[group.key] ?? 0) + 1 }))} icon="chevron-down">{`Show ${paged.next} more`}</Button>
                  </div>
                )}
              </>
            )}
          </GroupSection>
        );
      })}
    </div>
  );
}

interface GroupSectionProps {
  readonly group: FileGroup;
  readonly expanded: boolean;
  readonly projectId: string;
  readonly phone: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}

function groupActions(group: FileGroup, phone: boolean, toMilestone: (() => void) | null): ReactNode {
  const status = group.milestone === null ? null : MILESTONE_STATUS_TONE[group.milestone.status];
  const caption = !phone && group.caption !== null ? group.caption : null;
  if (status === null && caption === null && toMilestone === null) return undefined;
  return (
    <>
      {status !== null && <span className="caption hidden shrink-0 text-muted-foreground md:inline">{status.word}</span>}
      {caption !== null && <span className="caption shrink-0 font-normal text-muted-foreground">{caption}</span>}
      {toMilestone !== null && (phone
        ? <IconButton icon="arrow-right" label={`Open milestone ${group.title}`} size="md" onClick={toMilestone} />
        : <Button size="sm" variant="ghost" iconRight="arrow-right" onClick={toMilestone}>Open milestone</Button>)}
    </>
  );
}

/** A collapsible FlatGroup: single milestone status dot beside the title, desktop status word, and a link into the milestone. */
function GroupSection({ group, expanded, projectId, phone, onToggle, children }: GroupSectionProps) {
  const { milestone } = group;
  const status = milestone === null ? null : MILESTONE_STATUS_TONE[milestone.status];
  const toMilestone = milestone === null ? null : () => navigate(projectHref(projectId, 'work', { milestone: milestone.id }));
  return (
    <FlatGroup
      label={group.title}
      count={group.files.length}
      leading={status !== null ? <StatusDot tone={status.tone} /> : undefined}
      expanded={expanded}
      onToggle={onToggle}
      actions={groupActions(group, phone, toMilestone)}
    >
      {children}
    </FlatGroup>
  );
}

function RecentList({ files, ...rows }: { readonly files: readonly GroupedFile[] } & RowActions) {
  const [pages, setPages] = useState(1);
  const { count, next } = reveal(RECENT_PAGE, pages, files.length);
  return (
    <div className="flex min-w-0 flex-col gap-2 max-md:-mx-4">
      <FlatList aria-label="Recent files">
        {files.slice(0, count).map((entry) => <FileRow key={entry.file.path} entry={entry} unlinkedBadge {...rows} />)}
      </FlatList>
      {next > 0 && <div className="flex justify-center pt-1"><Button variant="ghost" onClick={() => setPages((now) => now + 1)}>{`Load ${next} older`}</Button></div>}
    </div>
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
  if (attached !== undefined) return attached.milestoneCode ?? attached.milestoneTitle ?? 'Quick task';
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

/** The row's title line: a report's or design's title, else its file name, then quiet inline metadata. */
function FileTitle({ entry, unlinkedBadge, archived = false }: { readonly entry: GroupedFile; readonly unlinkedBadge: boolean; readonly archived?: boolean }) {
  const { file, extra } = entry;
  const titled = file.kind === 'report' || file.kind === 'design';
  return (
    <span className="flex min-w-0 items-center gap-2">
      {titled ? <Text truncate className="label">{file.title}</Text> : <Text variant="code" truncate>{file.name}</Text>}
      {file.kind === 'doc' && (file.alwaysInclude
        ? <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal whitespace-nowrap text-primary"><Icon name="pin" size={12} />Always include</span>
        : <span className="shrink-0 text-xs font-normal whitespace-nowrap text-muted-foreground">Indexed</span>)}
      {extra > 0 && <span className="shrink-0 text-xs font-normal tabular-nums whitespace-nowrap text-muted-foreground max-sm:hidden" title={extraTitle(extra, archived)}>{`+${extra}`}</span>}
      {unlinkedBadge && file.kind !== 'doc' && file.attachments.length === 0 && <span className="shrink-0 text-xs font-normal whitespace-nowrap text-muted-foreground">Unlinked</span>}
    </span>
  );
}

interface FileActionsProps {
  readonly file: ProjectFile;
  readonly cue: string;
  readonly onAttach: (path: string) => void;
  readonly onDelete: (path: string) => void;
}

/** Desktop fixed right slot: quiet age cue that swaps for Attach to… and Delete on hover or focus-within. */
function DesktopFileSlot({ file, cue, onAttach, onDelete }: FileActionsProps) {
  return (
    <span className="relative flex h-7 w-16 shrink-0 items-center justify-end">
      <span className="caption tabular-nums whitespace-nowrap text-muted-foreground transition-opacity duration-130 group-hover/row:opacity-0 group-focus-within/row:opacity-0">{cue}</span>
      <span {...stop} className="absolute inset-0 flex items-center justify-end gap-0.5 opacity-0 transition-opacity duration-130 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
        <IconButton icon="paperclip" size="sm" label={`Attach ${file.name}`} title="Attach to…" onClick={() => onAttach(file.path)} />
        <IconButton icon="trash-2" size="sm" label={`Delete ${file.name}`} title="Delete" className="hover:text-destructive" onClick={() => onDelete(file.path)} />
      </span>
    </span>
  );
}

function MobileFileMenu({ file, onAttach, onDelete }: Omit<FileActionsProps, 'cue'>) {
  const actions = [
    { id: 'attach', label: 'Attach to…', icon: 'paperclip', onSelect: () => onAttach(file.path) },
    { id: 'delete', label: 'Delete', icon: 'trash-2', destructive: true, onSelect: () => onDelete(file.path) },
  ] as const;
  return <span {...stop} className="shrink-0"><ActionMenu label={`Actions for ${file.name}`} variant="ghost" size="md" items={actions} /></span>;
}

function FileRow({ entry, unlinkedBadge, archived = false, projectId, phone, selecting, picked, onOpen, onToggle, onAttach, onDelete }: FileRowProps) {
  const { file } = entry;
  const { detail, cue } = rowFacts(file);
  const checked = selecting && picked.has(file.path);
  return (
    <FlatListRow selected={checked} className={cn('group/row', selecting ? SELECT_ROW_DIVIDER : FILE_ROW_DIVIDER)}>
      <div
        {...pressable(() => (selecting ? onToggle(file.path) : onOpen(file.path)))}
        className={cn(
          'flex min-w-0 cursor-pointer items-center gap-3 px-4 py-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:min-h-12 md:px-3 md:py-1.5',
          phone ? 'min-h-14 pr-1 active:bg-foreground/12' : 'min-h-12',
          selecting && 'pr-4',
        )}
      >
        {selecting && <span {...stop}><Checkbox checked={checked} onCheckedChange={() => onToggle(file.path)}><span className="sr-only">{`Select ${file.name}`}</span></Checkbox></span>}
        <FileThumb projectId={projectId} file={file} />
        <div className="flex min-w-0 flex-1 flex-col">
          <FileTitle entry={entry} unlinkedBadge={unlinkedBadge} archived={archived} />
          <span className="small truncate text-muted-foreground">{detail}</span>
          {phone && <span className="caption tabular-nums text-muted-foreground">{cue}</span>}
        </div>
        {!phone && (selecting
          ? <span className="caption shrink-0 tabular-nums text-muted-foreground">{cue}</span>
          : <DesktopFileSlot file={file} cue={cue} onAttach={onAttach} onDelete={onDelete} />)}
        {phone && !selecting && <MobileFileMenu file={file} onAttach={onAttach} onDelete={onDelete} />}
      </div>
    </FlatListRow>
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
    <section aria-label="Bulk actions" className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 rounded-lg border border-edge bg-card px-4 py-2 tabular-nums">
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

/** A phone's filters: layout, kind picker rows with counts, and Select toggle. */
function FilterSheet({ open, onOpenChange, view }: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void; readonly view: View }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} kind="form" title="Filter files" footer={<Button variant="primary" size="md" block onClick={() => onOpenChange(false)}>Done</Button>}>
      <div className="flex flex-col pb-2">
        <div className="px-4 pt-3 pb-1">{modeControl(view, 'touch', true)}</div>
        <div className="px-4 pt-3 pb-1"><span className="relay-overline text-muted-foreground">Kind</span></div>
        <div role="group" aria-label="Kind" className="flex flex-col">
          {KIND_FILTERS.map(({ value, label }) => (
            <PickRow
              key={value}
              selected={view.kind === value}
              trailing={<span className="text-xs tabular-nums text-muted-foreground">{view.counts[value]}</span>}
              onClick={() => view.onKind(value)}
            >
              {label}
            </PickRow>
          ))}
        </div>
        <div className="mt-1 border-t border-hairline">
          <div
            {...pressable(() => view.onSelecting(!view.selecting))}
            className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 active:bg-foreground/12 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
          >
            <Icon name="square-check" size={18} className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 text-sm leading-5 font-medium">Select files</span>
            <Switch touch checked={view.selecting} onCheckedChange={view.onSelecting} aria-label="Select files" />
          </div>
        </div>
      </div>
    </Sheet>
  );
}
