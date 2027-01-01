import { recordTitleOf, recordUrlOf, type RpcInput, type SliceAttachment } from '@relay-v3/contract';
import { useCallback, useEffect, useLayoutEffect, useRef, type ReactElement, type ReactNode, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { OwnerSurface } from './relay/OwnerSurface';
import { Skeleton } from './relay/Extras';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { OpenedRecord, recordIcon } from './records';
import { FileThumb } from './FileThumb';
import type { ProjectFile } from './files-grouping';
import { messageOf } from '../transport/error';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button, IconButton } from './relay/Button';
import { Input } from './relay/Form';
import { Icon, Spinner } from './relay/Icon';

/** The slice or milestone records are attached to. */
type AttachTarget = RpcInput<'roadmap.item'>;

/** An attached record; `source: 'milestone'` marks one a slice inherits, read-only here. */
type ShownAttachment = Pick<SliceAttachment, 'path' | 'kind' | 'note'> & { readonly source?: SliceAttachment['source'] };

/** The picker's note is kept to one short line; the contract allows longer, which only Lead tends to write. */
const NOTE_MAX = 120;

/**
 * The project's files of every kind (`files.list`), read once `wanted` (there are attachments to check) or on the first `reload` (the picker
 * opened), and again on each `reload`; null until read, or when the read failed.
 */
function useRecordList(projectId: string, wanted: boolean) {
  const socket = useTransport();
  const [state, setState] = useState<{ readonly records: readonly ProjectFile[] | null; readonly error: string | null }>({ records: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const read = wanted || attempt > 0;
  useEffect(() => {
    if (!read) return undefined;
    let live = true;
    socket.call('files.list', {}, projectId).then(({ files }) => live && setState({ records: files, error: null }), (error: unknown) => live && setState({ records: null, error: messageOf(error) }));
    return () => void (live = false);
  }, [socket, projectId, read, attempt]);
  const reload = useCallback(() => {
    setState((now) => (now.error === null ? now : { records: null, error: null })); // a retry shows loading again; a fresh list replaces the last in place
    setAttempt((now) => now + 1);
  }, []);
  return { ...state, reload };
}
type RecordList = ReturnType<typeof useRecordList>;

type EditableLineProps = {
  readonly projectId: string;
  readonly attachments: readonly ShownAttachment[];
  readonly onError: (message: string) => void;
  readonly variant: 'slice' | 'milestone';
  readonly target: AttachTarget;
  readonly targetLabel?: string | undefined;
  readonly milestoneLabel?: string | undefined;
  /** Shows the records without Attach or Detach (an archived milestone). */
  readonly readOnly?: boolean;
};

type ChatLineProps = {
  readonly variant: 'chat';
  readonly attachments: readonly (Pick<ShownAttachment, 'path' | 'kind'> & { readonly title?: string })[];
  readonly onOpen: ((path: string) => void) | null;
};

interface Row extends ShownAttachment { readonly title: string; readonly missing: boolean }
const inherited = (row: ShownAttachment): boolean => row.source === 'milestone';

export function AttachmentLine(props: EditableLineProps | ChatLineProps) {
  return props.variant === 'chat' ? <ChatAttachmentLine {...props} /> : <EditableAttachmentLine {...props} />;
}

function ChatAttachmentLine({ attachments, onOpen }: ChatLineProps) {
  if (!attachments.length) return null;
  return (
    <div className="min-w-0 [--under:var(--card)]">
      <TooltipProvider>
        <ChipRow labelled={false} loading={false} picker={null}>
          {attachments.map(({ path, kind, title }, index) => (
            <AttachmentChip key={`${path}:${index}`} row={{ path, kind, title: title ?? recordTitleOf(path), note: '', missing: false }}
              busy={false} open={onOpen} active={false} />
          ))}
        </ChipRow>
      </TooltipProvider>
    </div>
  );
}

function EditableAttachmentLine(props: EditableLineProps) {
  const { projectId, attachments, onError, variant } = props;
  const socket = useTransport();
  const list = useRecordList(projectId, attachments.length > 0);
  const [opened, setOpened] = useState<string | null>(null);
  const [detaching, setDetaching] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const close = useCallback(() => setOpened(null), []);
  const detach = (path: string) => {
    close();
    setError(null);
    setDetaching((now) => new Set(now).add(path));
    void socket.call('roadmap.detach', { ...props.target, path }, projectId)
      .catch((reason: unknown) => setError(`Couldn't detach ${recordTitleOf(path)}: ${messageOf(reason)}`))
      .finally(() => setDetaching((now) => { const next = new Set(now); next.delete(path); return next; }));
  };
  // Only a successful listing proves a file is missing.
  const kept = useMemo(() => list.records && new Set(list.records.map((file) => file.path)), [list.records]);
  const rows = attachments.map((item) => ({ ...item, title: recordTitleOf(item.path), missing: kept !== null && !kept.has(item.path) }));
  const current = rows.find((row) => row.path === opened);
  const controls = props.readOnly ? {} : { detach, milestone: props.milestoneLabel ?? 'milestone' };
  const picker = !props.readOnly && <AttachRecordPopover {...props} list={list} targetLabel={props.targetLabel} milestoneLabel={props.milestoneLabel} />;
  return (
    <section aria-label="Attached records" className={cn('min-w-0', variant === 'slice' ? '[--under:var(--card)]' : '[--under:var(--background)]')}>
      <ChipRow labelled loading={rows.length > 0 && kept === null && list.error === null} picker={picker} showEmptyLabel={variant === 'slice'}>
        {rows.map((row) => <AttachmentChip key={row.path} row={row} busy={detaching.has(row.path)} open={setOpened} active={row === current} {...controls} />)}
      </ChipRow>
      {error && <p role="alert" className="caption wrap-anywhere text-destructive">{error}</p>}
      {current && <OpenedRecord key={current.path} record={{ path: current.path, url: recordUrlOf(projectId, current.path) }}
        note={current.note} actions={<RecordAction row={current} {...controls} />} onClose={close} onFail={onError} />}
    </section>
  );
}

type Controls = { readonly detach?: (path: string) => void; readonly milestone?: string };

function RecordAction({ row, detach, milestone, onDismiss }: Controls & { readonly row: Row; readonly onDismiss?: () => void }) {
  if (!detach) return null;
  if (inherited(row)) return <span className="caption text-muted-foreground">From {milestone}</span>;
  return <Button size="sm" variant="ghost" aria-label={`Detach ${row.title}`} className="hover:text-destructive" onClick={() => { onDismiss?.(); detach(row.path); }}>Detach</Button>;
}

interface ChipProps extends Controls {
  readonly row: Row;
  readonly busy: boolean;
  readonly active: boolean;
  readonly open: ((path: string) => void) | null;
}

function ChipIcon({ row, busy }: Pick<ChipProps, 'row' | 'busy'>) {
  return busy ? <Spinner size={14} /> : <Icon name={row.missing ? 'triangle-alert' : recordIcon(row.kind, row.path)} size={14} className={row.missing ? 'text-warning' : 'text-muted-foreground'} />;
}

function AttachmentChip({ row, busy, active, open, ...controls }: ChipProps) {
  const { detach, milestone } = controls;
  const [missingOpen, setMissingOpen] = useState(false);
  const trigger = (
    <Button variant="ghost" disabled={busy || open === null} aria-label={row.missing ? `${row.title} (missing)` : row.title} onClick={() => { if (!row.missing) open?.(row.path); }}
      className="h-8 min-w-0 shrink rounded-sm border-0 px-2.5 text-sm font-normal text-foreground hover:bg-transparent aria-expanded:bg-transparent touch-target pointer-coarse:h-8 md:h-6 md:px-2 md:text-xs">
      <ChipIcon row={row} busy={busy} />
      <span className={cn('max-w-[22ch] truncate md:max-w-[18ch]', row.missing && 'text-muted-foreground')}>{row.title}</span>
      {inherited(row) && milestone && <span className="caption inline-flex shrink-0 items-center gap-0.5 text-muted-foreground" aria-label={`From milestone ${milestone}`}><Icon name="flag" size={12} />{milestone}</span>}
    </Button>
  );
  return (
    <span data-attachment={row.path} aria-busy={busy} data-active={active || missingOpen}
      className="group/chip relative inline-flex max-w-full items-center rounded-sm [--hi:color-mix(in_srgb,var(--foreground)_11%,var(--under))] bg-[color-mix(in_srgb,var(--foreground)_6%,var(--under))] hover:bg-(--hi) focus-within:bg-(--hi) aria-busy:opacity-50 data-[active=true]:bg-(--hi)">
      <Popover open={missingOpen} onOpenChange={setMissingOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            {row.missing ? <PopoverTrigger asChild>{trigger}</PopoverTrigger> : trigger}
          </TooltipTrigger>
          <TooltipContent>{row.title}{row.note && <div>{row.note}</div>}<div className="text-muted-foreground">{row.path}</div></TooltipContent>
        </Tooltip>
        {row.missing && <PopoverContent aria-label="Missing file" className="max-w-[calc(100vw-2rem)] p-3">
          <p className="text-warning">No longer on disk</p>
          <p className="caption wrap-anywhere">{row.path}</p>
          <RecordAction row={row} {...controls} onDismiss={() => setMissingOpen(false)} />
        </PopoverContent>}
      </Popover>
      {detach && !inherited(row) && (
        <IconButton icon="x" size="sm" label={`Detach ${row.title}`} disabled={busy} onClick={() => detach(row.path)}
          className="pointer-events-none absolute right-0.5 hidden size-5 bg-(--hi) opacity-0 group-focus-within/chip:pointer-events-auto group-focus-within/chip:opacity-100 group-hover/chip:pointer-events-auto group-hover/chip:opacity-100 hover:bg-(--hi) hover:text-destructive pointer-fine:inline-flex" />
      )}
    </span>
  );
}

function ChipRow({ children, loading, picker, labelled, showEmptyLabel = false }: {
  readonly labelled: boolean; readonly children: readonly ReactElement[]; readonly loading: boolean; readonly picker: ReactNode; readonly showEmptyLabel?: boolean;
}) {
  const count = children.length;
  const phone = useMediaQuery(BELOW_MD);
  const line = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(count);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const node = line.current;
    if (!node || phone || loading || !count) return;
    // Collapsed items stay measurable off the flex line, including after fonts or the drawer width change.
    const chips = Array.from(node.querySelectorAll<HTMLElement>('[data-chip]'));
    const measure = () => {
      if (!node.clientWidth) return;
      const gap = parseFloat(getComputedStyle(node).columnGap) || 0;
      const width = (element: Element) => element.getBoundingClientRect().width + gap;
      const fixed = Array.from(node.querySelectorAll('[data-fixed]')).reduce((sum, item) => sum + width(item), 0);
      const available = node.clientWidth + gap - fixed;
      const widths = chips.map(width);
      let total = widths.reduce((sum, value) => sum + value, 0);
      let visible = widths.length;
      if (total > available) {
        const more = width(node.querySelector('[data-more]')!);
        const digit = node.querySelector('[data-digit]')!.getBoundingClientRect().width;
        do {
          total -= widths[--visible]!;
        } while (visible && total + more + (String(count - visible).length - 1) * digit > available);
      }
      setFit(visible);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of Array.from(node.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [children, count, phone, loading]);
  const limit = phone ? count : fit;
  const overflow = count > limit;
  return (
    <div ref={line} className="relative flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-3 max-md:-my-1.5 max-md:flex-nowrap max-md:overflow-x-auto max-md:overflow-y-hidden max-md:py-1.5 max-md:scrollbar-none md:gap-y-1.5">
      {labelled && <AttachedLabel count={count} showEmptyLabel={showEmptyLabel} />}
      {loading ? (
        <span aria-busy="true" className="flex min-w-0 flex-1 gap-1.5"><Skeleton className="h-8 w-24 md:h-6" /><Skeleton className="h-8 w-16 md:h-6" /></span>
      ) : children.map((child, index) => (
        <span key={child.key} data-chip className={cn('inline-flex w-max max-w-full shrink-0 md:shrink', !expanded && index >= limit && 'invisible absolute left-0 top-0')}>{child}</span>
      ))}
      {!loading && !phone && count > 0 && <>
        <span data-more aria-hidden className="invisible absolute left-0 px-1.5 text-xs tabular-nums">+<span data-digit>1</span> more</span>
        {overflow && <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="border-0 px-1.5 text-xs font-normal">{expanded ? 'Show fewer' : `+${count - limit} more`}</Button>}
      </>}
      {picker && <span data-fixed className="inline-flex shrink-0">{picker}</span>}
    </div>
  );
}

/** The editable line's "Attached N" label; with nothing attached it shows only where `showEmptyLabel` asks, beside "No attachments yet". */
function AttachedLabel({ count, showEmptyLabel }: { readonly count: number; readonly showEmptyLabel: boolean }) {
  return <>
    {(count > 0 || showEmptyLabel) && <span data-fixed className="label inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums">
      <Icon name="paperclip" size={14} className="md:hidden" /><span className="hidden md:inline">Attached</span>{count > 0 && count}
    </span>}
    {count === 0 && <span className="caption shrink-0 whitespace-nowrap text-muted-foreground">No attachments yet</span>}
  </>;
}

const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

interface AttachRecordPopoverProps {
  readonly projectId: string;
  readonly target: AttachTarget;
  readonly attachments: readonly ShownAttachment[];
  readonly list: RecordList;
  readonly targetLabel: string | undefined;
  readonly milestoneLabel: string | undefined;
}

/** `+ Attach`: pick one project file (filtered by name), add an optional note, and attach it. */
function AttachRecordPopover({ projectId, target, attachments, list, targetLabel, milestoneLabel }: AttachRecordPopoverProps) {
  const socket = useTransport();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const { reload } = list;
  const toggle = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setQuery(''); setChosen(null); setNote(''); setSending({ busy: false, error: null });
    reload(); // records kept since the last listing show up
  };
  const taken = new Map(attachments.map((each) => [each.path, inherited(each) ? `On ${milestoneLabel ?? 'milestone'}` : 'Attached']));
  const needle = query.trim().toLowerCase();
  const shown = [...(list.records ?? [])].sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
    .filter((record) => needle === '' || record.title.toLowerCase().includes(needle) || record.path.toLowerCase().includes(needle));
  const attach = () => {
    if (chosen === null) return;
    const trimmed = note.trim();
    setSending({ busy: true, error: null });
    socket.call('roadmap.attach', { ...target, path: chosen, ...(trimmed === '' ? {} : { note: trimmed }) }, projectId).then(
      () => setOpen(false),
      (error: unknown) => setSending({ busy: false, error: messageOf(error) }),
    );
  };
  const ready = list.records !== null && list.records.length > 0;
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" icon="plus">Attach</Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="Attach a project file" className="flex w-[min(340px,calc(100vw-2rem))] flex-col gap-2 p-0">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2 font-medium">
          <span className="min-w-0 flex-1 truncate">{targetLabel === undefined ? 'Attach a file' : `Attach to ${targetLabel}`}</span>
          <IconButton icon="x" size="sm" label="Close picker" onClick={() => setOpen(false)} />
        </div>
        <div className="flex flex-col gap-2 px-3">
          <Input icon="search" aria-label="Filter files" placeholder="Filter by name" value={query} onChange={(event) => setQuery(event.target.value)} />
          <Listing projectId={projectId} list={list} shown={shown} taken={taken} chosen={chosen} onChoose={setChosen} />
          {ready && (
            <div className="flex flex-col gap-1">
              <Input aria-label="Note" placeholder="Optional note, e.g. Concept 3C" maxLength={NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} />
              <span className="caption self-end text-muted-foreground">{`${note.length} / ${NOTE_MAX}`}</span>
            </div>
          )}
          {sending.error !== null && <OwnerSurface variant="inline" failure={sending.error} />}
        </div>
        <div className="flex justify-end gap-1.5 border-t border-border px-3 py-2">
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={!ready || chosen === null || sending.busy} onClick={attach}>Attach</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface ListingProps {
  readonly projectId: string;
  readonly list: RecordList;
  readonly shown: readonly ProjectFile[];
  /** Records already attached, with why each cannot be picked. */
  readonly taken: ReadonlyMap<string, string>;
  readonly chosen: string | null;
  readonly onChoose: (path: string) => void;
}

/** The files to pick from, or why there are none: still loading, none kept, none matching, or a failed listing to retry. */
function Listing({ projectId, list, shown, taken, chosen, onChoose }: ListingProps) {
  if (list.error !== null) {
    return (
      <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/12 p-2 text-destructive">
        <span className="inline-flex items-center gap-1.5"><Icon name="triangle-alert" size={14} />Couldn't list project files.</span>
        <Button size="sm" variant="outline" onClick={list.reload}>Retry</Button>
      </div>
    );
  }
  if (list.records === null) {
    return (
      <div aria-busy="true" className="flex flex-col gap-1.5">
        <Skeleton className="h-6" /><Skeleton className="h-6 w-4/5" /><Skeleton className="h-6 w-11/12" />
        <span className="caption text-muted-foreground">Loading project files…</span>
      </div>
    );
  }
  if (list.records.length === 0) return <p className="p-1 text-muted-foreground">No project files yet.</p>;
  if (shown.length === 0) return <p className="p-1 text-muted-foreground">No files match.</p>;
  return (
    <ul aria-label="Project files" className="-mx-1 flex max-h-52 flex-col overflow-y-auto">
      {shown.map((record) => {
        const why = taken.get(record.path);
        const picked = record.path === chosen;
        return (
          <li key={record.path}>
            <Button type="button" variant="ghost" aria-pressed={picked} disabled={why !== undefined} title={why === undefined ? record.path : `${why}: ${record.path}`} onClick={() => onChoose(record.path)}
              className={cn('h-auto w-full justify-start gap-2 px-2 py-1.5 text-xs font-normal', picked && 'bg-primary/12 shadow-[inset_0_0_0_1px] shadow-primary/45')}>
              <FileThumb projectId={projectId} file={record} compact />
              <span className="min-w-0 flex-1 truncate text-left">{record.title}</span>
              {picked ? <Icon name="check" size={14} className="text-primary" /> : <span className="caption text-muted-foreground">{why ?? day(record.mtimeMs)}</span>}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
