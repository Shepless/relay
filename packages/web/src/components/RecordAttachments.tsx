import { recordTitleOf, recordUrlOf, type RecordKind, type RpcInput, type SliceAttachment } from '@relay-v3/contract';
import { Check, Flag, Paperclip, Plus, Search, TriangleAlert, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { cn } from '../ui/cn';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Skeleton } from '../ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { listRecords, OpenedRecord, RECORD_KIND_STYLE, type RecordFile } from './records';
import { messageOf } from './release-parts';

/**
 * The kept records (designs, reports, Visual QA screenshots) a slice or milestone is built from: a rich list in a
 * slice's Overview (`section`), or calm compact chips in a milestone's header (`header`), each opening in the viewer,
 * each own one detachable, and an Attach picker over the project's records.
 */

/** The slice or milestone records are attached to. */
type AttachTarget = RpcInput<'roadmap.item'>;

/** An attached record; `source: 'milestone'` marks one a slice inherits, read-only here. */
type ShownAttachment = Pick<SliceAttachment, 'path' | 'kind' | 'note'> & { readonly source?: SliceAttachment['source'] };

/** The picker's note is kept to one short line; the contract allows longer, which only Lead tends to write. */
const NOTE_MAX = 120;

interface AttachmentChipsProps {
  readonly projectId: string;
  readonly target: AttachTarget;
  readonly attachments: readonly ShownAttachment[];
  readonly variant: 'section' | 'header';
  /** What the picker attaches to (`M60/06`). */
  readonly targetLabel?: string | undefined;
  /** The milestone inherited records come from (`M60`). */
  readonly milestoneLabel?: string | undefined;
  readonly onError: (message: string) => void;
}

/**
 * The project's records, read once `wanted` (there are attachments to check) or on the first `reload` (the picker
 * opened), and again on each `reload`; null until read, or when the read failed.
 */
function useRecordList(projectId: string, wanted: boolean) {
  const [state, setState] = useState<{ readonly records: readonly RecordFile[] | null; readonly error: string | null }>({ records: null, error: null });
  const [attempt, setAttempt] = useState(0);
  const read = wanted || attempt > 0;
  useEffect(() => {
    if (!read) return undefined;
    let live = true;
    listRecords(projectId).then((records) => live && setState({ records, error: null }), (error: unknown) => live && setState({ records: null, error: messageOf(error) }));
    return () => void (live = false);
  }, [projectId, read, attempt]);
  const reload = useCallback(() => {
    setState((now) => (now.error === null ? now : { records: null, error: null })); // a retry shows loading again; a fresh list replaces the last in place
    setAttempt((now) => now + 1);
  }, []);
  return { ...state, reload };
}
type RecordList = ReturnType<typeof useRecordList>;

export function AttachmentChips({ projectId, target, attachments, variant, targetLabel, milestoneLabel, onError }: AttachmentChipsProps) {
  const socket = useTransport();
  const heading = useId();
  const list = useRecordList(projectId, attachments.length > 0);
  const [opened, setOpened] = useState<{ readonly path: string; readonly attempt: number } | null>(null);
  const [detaching, setDetaching] = useState<ReadonlySet<string>>(new Set());
  // a record is missing only once a listing proves it: an unread or failed listing marks nothing
  const kept = useMemo(() => (list.records === null ? null : new Set(list.records.map((record) => record.path))), [list.records]);
  const rows = attachments.map((attachment) => ({ ...attachment, title: recordTitleOf(attachment.path), missing: kept !== null && !kept.has(attachment.path) }));
  const open = (path: string) => setOpened((last) => ({ path, attempt: (last?.attempt ?? 0) + 1 }));
  const close = useCallback(() => setOpened(null), []);
  const detach = (path: string) => {
    setDetaching((now) => new Set(now).add(path));
    void socket.call('roadmap.detach', { ...target, path }, projectId)
      .catch((error: unknown) => onError(`Couldn't detach ${recordTitleOf(path)}: ${messageOf(error)}`))
      .finally(() => setDetaching((now) => { const next = new Set(now); next.delete(path); return next; }));
  };
  const picker = <AttachRecordPopover projectId={projectId} target={target} attachments={attachments} list={list} targetLabel={targetLabel} milestoneLabel={milestoneLabel} />;
  const viewer = opened !== null && <OpenedRecord key={opened.attempt} record={{ path: opened.path, url: recordUrlOf(projectId, opened.path) }} onClose={close} onFail={onError} />;
  if (variant === 'header') {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {rows.map((row) => <HeaderChip key={row.path} row={row} busy={detaching.has(row.path)} onOpen={open} onDetach={detach} />)}
        {picker}
        {viewer}
      </div>
    );
  }
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Paperclip aria-hidden className="size-3.5 text-muted-foreground" />
        <h4 id={heading} className="flex-1 text-xs font-semibold">Designs &amp; specs</h4>
        {picker}
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
          {milestoneLabel === undefined ? 'No designs or specs yet.' : `No designs or specs yet. Attach one here, or on milestone ${milestoneLabel} to share it with every slice.`}
        </p>
      ) : (
        <ul aria-label="Attached records" className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {rows.map((row) => <SectionRow key={row.path} row={row} milestoneLabel={milestoneLabel} busy={detaching.has(row.path)} onOpen={open} onDetach={detach} />)}
        </ul>
      )}
      {viewer}
    </section>
  );
}

interface Row extends ShownAttachment { readonly title: string; readonly missing: boolean }
interface RowProps {
  readonly row: Row;
  readonly busy: boolean;
  readonly onOpen: (path: string) => void;
  readonly onDetach: (path: string) => void;
}

const inherited = (row: ShownAttachment): boolean => row.source === 'milestone';
const kindIcon = (row: Row) => (row.missing ? <TriangleAlert aria-label="Missing" className="size-4 shrink-0 text-warning" /> : RECORD_KIND_STYLE[row.kind].icon);

/** A compact chip: the record's title and note open it; its `×` shows on hover or focus where there is a pointer to hover with. */
function HeaderChip({ row, busy, onOpen, onDetach }: RowProps) {
  return (
    <span data-attachment={row.path} className="group inline-flex max-w-full min-w-0 items-center overflow-hidden rounded-sm border border-border bg-secondary text-xs">
      <button type="button" title={row.note === '' ? row.path : `${row.path} · ${row.note}`} onClick={() => onOpen(row.path)}
        className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 px-2 py-0.5 outline-none hover:bg-accent focus-visible:shadow-[inset_0_0_0_2px_var(--ring)]">
        {kindIcon(row)}
        <span className={cn('min-w-0 truncate', row.missing && 'text-muted-foreground')}>{row.title}</span>
        {row.note !== '' && <span className="max-w-[12ch] truncate text-muted-foreground before:content-['·_']">{row.note}</span>}
      </button>
      {!inherited(row) && (
        <button type="button" aria-label={`Detach ${row.title}`} disabled={busy} onClick={() => onDetach(row.path)}
          className="inline-flex w-6 cursor-pointer items-center justify-center self-stretch border-l border-border text-muted-foreground outline-none hover:bg-destructive/12 hover:text-destructive focus-visible:shadow-[inset_0_0_0_2px_var(--ring)] disabled:opacity-50 pointer-fine:w-0 pointer-fine:border-l-0 pointer-fine:opacity-0 pointer-fine:group-focus-within:w-6 pointer-fine:group-focus-within:border-l pointer-fine:group-focus-within:opacity-100 pointer-fine:group-hover:w-6 pointer-fine:group-hover:border-l pointer-fine:group-hover:opacity-100">
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

/** A full row: kind, title (opening it), where it comes from, its note, and detach (own ones only). */
function SectionRow({ row, milestoneLabel = 'milestone', busy, onOpen, onDetach }: RowProps & { readonly milestoneLabel?: string | undefined }) {
  return (
    <li data-attachment={row.path} className="flex min-w-0 items-center gap-2.5 px-2.5 py-2 hover:bg-accent">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-secondary">{kindIcon(row)}</span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <button type="button" onClick={() => onOpen(row.path)}
            className={cn('min-w-0 cursor-pointer truncate text-left text-[13px] underline-offset-2 outline-none hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring', row.missing && 'text-muted-foreground')}>
            {row.title}
          </button>
          {inherited(row) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="secondary" size="xs" shape="pill" tabIndex={0} className="font-mono"><Flag aria-hidden />{milestoneLabel}</Badge>
              </TooltipTrigger>
              <TooltipContent>{`Attached to milestone ${milestoneLabel}. Detach it there.`}</TooltipContent>
            </Tooltip>
          )}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {row.missing && <span className="text-warning">No longer on disk · </span>}
          {[RECORD_KIND_STYLE[row.kind].label, ...(row.note === '' ? [] : [row.note])].join(' · ')}
        </span>
      </div>
      {inherited(row) ? <span aria-hidden className="w-7 shrink-0" /> : (
        <Button size="icon" variant="ghost" className="size-7 shrink-0 cursor-pointer text-muted-foreground hover:text-destructive" aria-label={`Detach ${row.title}`} disabled={busy} onClick={() => onDetach(row.path)}>
          <X className="size-3.5" />
        </Button>
      )}
    </li>
  );
}

type KindFilter = 'all' | RecordKind;
const KINDS = [
  { value: 'all', label: 'All' }, { value: 'design', label: 'Designs' }, { value: 'report', label: 'Specs' }, { value: 'screenshot', label: 'QA' },
] as const satisfies readonly { readonly value: KindFilter; readonly label: string }[];

const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

interface AttachRecordPopoverProps {
  readonly projectId: string;
  readonly target: AttachTarget;
  readonly attachments: readonly ShownAttachment[];
  readonly list: RecordList;
  readonly targetLabel: string | undefined;
  readonly milestoneLabel: string | undefined;
}

/** `+ Attach`: pick one kept record (filtered by name and kind), add an optional note, and attach it. */
function AttachRecordPopover({ projectId, target, attachments, list, targetLabel, milestoneLabel }: AttachRecordPopoverProps) {
  const socket = useTransport();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [chosen, setChosen] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const { reload } = list;
  const toggle = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setQuery(''); setKind('all'); setChosen(null); setNote(''); setSending({ busy: false, error: null });
    reload(); // records kept since the last listing show up
  };
  const taken = new Map(attachments.map((each) => [each.path, inherited(each) ? `On ${milestoneLabel ?? 'milestone'}` : 'Attached']));
  const needle = query.trim().toLowerCase();
  const shown = (list.records ?? []).filter((record) =>
    (kind === 'all' || record.kind === kind) && (needle === '' || recordTitleOf(record.path).toLowerCase().includes(needle) || record.path.toLowerCase().includes(needle)));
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
        <Button size="sm" variant="ghost" className="h-7 cursor-pointer px-2 text-xs"><Plus />Attach</Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="Attach a saved record" className="flex w-[min(340px,calc(100vw-2rem))] flex-col gap-2 p-0">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2 font-medium">
          <span className="min-w-0 flex-1 truncate">{targetLabel === undefined ? 'Attach a record' : `Attach to ${targetLabel}`}</span>
          <Button size="icon" variant="ghost" className="size-6 cursor-pointer" aria-label="Close picker" onClick={() => setOpen(false)}><X className="size-3.5" /></Button>
        </div>
        <div className="flex flex-col gap-2 px-3">
          <label className="relative flex items-center">
            <Search aria-hidden className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
            <Input aria-label="Filter records" placeholder="Filter by name" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 pl-8" />
          </label>
          <ButtonGroup label="Record kind" options={KINDS} value={kind} onChange={setKind} fill className="[&>button]:cursor-pointer" />
          <Listing list={list} shown={shown} taken={taken} chosen={chosen} onChoose={setChosen} />
          {ready && (
            <div className="flex flex-col gap-1">
              <Input aria-label="Note" placeholder="Optional note, e.g. Concept 3C" maxLength={NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} className="h-8" />
              <span className="self-end font-mono text-[10.5px] text-muted-foreground">{`${note.length} / ${NOTE_MAX}`}</span>
            </div>
          )}
          {sending.error !== null && <p role="alert" className="text-destructive">{sending.error}</p>}
        </div>
        <div className="flex justify-end gap-1.5 border-t border-border px-3 py-2">
          <Button size="sm" variant="ghost" className="cursor-pointer" onClick={() => setOpen(false)}>Cancel</Button>
          <Button size="sm" className="cursor-pointer" disabled={!ready || chosen === null || sending.busy} onClick={attach}>Attach</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface ListingProps {
  readonly list: RecordList;
  readonly shown: readonly RecordFile[];
  /** Records already attached, with why each cannot be picked. */
  readonly taken: ReadonlyMap<string, string>;
  readonly chosen: string | null;
  readonly onChoose: (path: string) => void;
}

/** The records to pick from, or why there are none: still loading, none kept, none matching, or a failed listing to retry. */
function Listing({ list, shown, taken, chosen, onChoose }: ListingProps) {
  if (list.error !== null) {
    return (
      <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/12 p-2 text-destructive">
        <span className="inline-flex items-center gap-1.5"><TriangleAlert className="size-3.5" />Couldn't list saved records.</span>
        <Button size="sm" variant="outline" className="h-7 cursor-pointer" onClick={list.reload}>Retry</Button>
      </div>
    );
  }
  if (list.records === null) {
    return (
      <div aria-busy="true" className="flex flex-col gap-1.5">
        <Skeleton className="h-6" /><Skeleton className="h-6 w-4/5" /><Skeleton className="h-6 w-11/12" />
        <span className="text-[11px] text-muted-foreground">Loading saved records…</span>
      </div>
    );
  }
  if (list.records.length === 0) return <p className="p-1 text-muted-foreground">No saved designs, reports or screenshots yet.</p>;
  if (shown.length === 0) return <p className="p-1 text-muted-foreground">No records match.</p>;
  return (
    <ul aria-label="Saved records" className="-mx-1 flex max-h-52 flex-col overflow-y-auto">
      {shown.map((record) => {
        const why = taken.get(record.path);
        const picked = record.path === chosen;
        return (
          <li key={record.path}>
            <Button type="button" variant="ghost" aria-pressed={picked} disabled={why !== undefined} title={why === undefined ? record.path : `${why}: ${record.path}`} onClick={() => onChoose(record.path)}
              className={cn('h-auto w-full cursor-pointer justify-start gap-2 px-2 py-1.5 text-xs font-normal', picked && 'bg-primary/12 shadow-[inset_0_0_0_1px] shadow-primary/45')}>
              {RECORD_KIND_STYLE[record.kind].icon}
              <span className="min-w-0 flex-1 truncate text-left">{recordTitleOf(record.path)}</span>
              {picked ? <Check className="size-3.5 text-primary" /> : <span className="text-[11px] text-muted-foreground">{why ?? day(record.mtimeMs)}</span>}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
