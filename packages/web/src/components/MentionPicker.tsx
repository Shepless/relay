import { sliceStatusOf } from '@relay-v3/contract';
import { AtSign, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { cn } from '../ui/cn';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import { mentionId, type Mention } from './composer-trigger';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { MILESTONE_STATUS_TONE, SLICE_STATUS_TONE, StatusBadge, StatusDot, WorkTypeLabel, workTypeFromSlug, type StatusTone } from './relay/Status';

/** How long typing rests before the roadmap is searched, so a code typed quickly is searched once. */
export const MENTION_SEARCH_MS = 120;

/** Where the `@` picker searches: the project (for its rows' live status) and `roadmap.search` on it. */
export interface MentionSource {
  readonly projectId: string;
  readonly search: (query: string) => Promise<readonly Mention[]>;
}

type Found = { readonly status: 'ready'; readonly candidates: readonly Mention[] } | { readonly status: 'loading' } | { readonly status: 'error' };

/**
 * The `@` picker's state for the mention being typed (`query`, null while none is): the roadmap searched once typing
 * rests, milestones listed ahead of slices, and the row the arrow keys have reached. What a search found stays shown
 * while the next one runs, so the list never blinks between keystrokes.
 */
export function useMentionPicker(source: MentionSource | undefined, query: string | null) {
  const [found, setFound] = useState<Found | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [active, setActive] = useState<{ readonly of: Found | null; readonly index: number }>({ of: null, index: 0 });
  // closing forgets the list, so the next `@` never opens on an old search's rows
  if (query === null && found !== null) setFound(null);
  const search = source?.search;
  useEffect(() => {
    if (query === null || search === undefined) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      search(query).then(
        (candidates) => live && setFound({ status: 'ready', candidates }),
        () => live && setFound({ status: 'error' }),
      );
    }, MENTION_SEARCH_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, query, attempt]);
  const shown: Found = found ?? { status: 'loading' };
  const options = useMemo(() => (shown.status === 'ready' ? grouped(shown.candidates) : NO_MENTIONS), [shown]);
  // a new list starts on its first row
  const index = active.of === found ? Math.min(active.index, Math.max(options.length - 1, 0)) : 0;
  const open = query !== null && source !== undefined;
  return {
    open,
    found: shown,
    options,
    index,
    setIndex: (next: number) => setActive({ of: found, index: next }),
    retry: () => {
      setFound(null);
      setAttempt((now) => now + 1);
    },
    /**
     * The picker's keys while it is open: Up and Down move through the rows, Enter or Tab picks the one reached, Escape
     * closes it. Answers whether it took the key; with no rows, Enter is left to send the message.
     */
    onKey(event: KeyboardEvent, pick: (mention: Mention) => void, dismiss: () => void): boolean {
      const count = options.length;
      const action = open ? keyAction(event, count) : null;
      if (action === null) return false;
      event.preventDefault();
      if (action === 'dismiss') dismiss();
      else if (action === 'pick') pick(options[index]!);
      else setActive({ of: found, index: (index + action + count) % count });
      return true;
    },
  };
}

type Picker = ReturnType<typeof useMentionPicker>;

/** What a key does to an open picker of `count` rows: close it, pick the row reached, step by a row, or nothing (null). */
function keyAction(event: KeyboardEvent, count: number): 'dismiss' | 'pick' | 1 | -1 | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === 'Escape') return 'dismiss';
  if (count === 0) return null;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return event.key === 'ArrowDown' ? 1 : -1;
  return !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab') ? 'pick' : null;
}

const NO_MENTIONS: readonly Mention[] = [];
const grouped = (candidates: readonly Mention[]): readonly Mention[] => [
  ...candidates.filter((mention) => mention.kind === 'milestone'),
  ...candidates.filter((mention) => mention.kind === 'slice'),
];

/** The ids the text box names for assistive tech while the picker is open: its listbox and the row reached. */
export function useMentionIds() {
  const base = useId();
  return { listbox: `${base}-mentions`, option: (index: number) => `${base}-mention-${index}` };
}

interface MentionPickerProps {
  readonly source: MentionSource | undefined;
  readonly picker: Picker;
  readonly ids: ReturnType<typeof useMentionIds>;
  readonly onPick: (mention: Mention) => void;
  readonly onDismiss: () => void;
  /** The text box it hangs from: it keeps the focus, and a click in it never closes the picker. */
  readonly children: ReactNode;
}

/**
 * The `@` picker over the message box: milestones and slices matching what follows the `@`, each with its code, title,
 * work type and live status. The box keeps the focus and drives the list (`aria-activedescendant`), so it is a plain
 * listbox, not a second focus stop.
 */
export function MentionPicker({ source, picker, ids, onPick, onDismiss, children }: MentionPickerProps) {
  const open = picker.open && source !== undefined;
  return (
    <Popover open={open} onOpenChange={(next) => !next && onDismiss()}>
      <PopoverAnchor asChild data-mention-anchor="">
        {children}
      </PopoverAnchor>
      {open && (
        <PopoverContent
          side="top"
          align="start"
          className="flex w-[min(26rem,calc(100vw-1.5rem))] flex-col p-0"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // a click in the text box moves its caret, which opens or closes the picker by itself
            if (event.target instanceof Element && event.target.closest('[data-mention-anchor]') !== null) event.preventDefault();
          }}
        >
          <div className="caption flex items-center gap-1.5 border-b border-border px-3 py-2 text-muted-foreground">
            <AtSign className="size-3.5 shrink-0" />
            <span>Mention a milestone or slice</span>
          </div>
          <MentionBody projectId={source.projectId} picker={picker} ids={ids} onPick={onPick} />
          <p className="caption hidden border-t border-border px-3 py-1.5 text-muted-foreground sm:block">↑ ↓ to move · Enter or Tab to insert · Esc to close</p>
        </PopoverContent>
      )}
    </Popover>
  );
}

function MentionBody({ projectId, picker, ids, onPick }: { readonly projectId: string; readonly picker: Picker; readonly ids: ReturnType<typeof useMentionIds>; readonly onPick: (mention: Mention) => void }) {
  const { found, options, index } = picker;
  useEffect(() => {
    document.getElementById(ids.option(index))?.scrollIntoView?.({ block: 'nearest' });
  }, [ids, index]);
  if (found.status === 'loading') {
    return (
      <div role="status" aria-busy="true" className="caption flex items-center gap-2 px-3 py-3 text-muted-foreground">
        <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" /> Searching the roadmap…
      </div>
    );
  }
  if (found.status === 'error') {
    return (
      <div role="alert" className="caption flex items-center gap-2 px-3 py-2.5">
        <TriangleAlert className="size-3.5 shrink-0 text-destructive" />
        <span className="flex-1">Couldn’t search the roadmap.</span>
        <Button size="sm" onMouseDown={(event) => event.preventDefault()} onClick={picker.retry}>
          Retry
        </Button>
      </div>
    );
  }
  if (options.length === 0) {
    return (
      <p role="status" className="caption px-3 py-3 text-muted-foreground">
        No milestone or slice matches. Try a code like <span className="tabular-nums">M36</span> or <span className="tabular-nums">M36/01</span>, or a title word.
      </p>
    );
  }
  return <MentionList projectId={projectId} picker={picker} ids={ids} onPick={onPick} />;
}

const GROUPS = [
  { kind: 'milestone', title: 'Milestones' },
  { kind: 'slice', title: 'Slices' },
] as const;

/** The rows, grouped; each row's live status read once for the whole list (`roadmapScope` on the rows shown). */
function MentionList({ projectId, picker, ids, onPick }: { readonly projectId: string; readonly picker: Picker; readonly ids: ReturnType<typeof useMentionIds>; readonly onPick: (mention: Mention) => void }) {
  const { options, index } = picker;
  const scopeIds = useMemo(() => ({
    sliceIds: options.flatMap((mention) => (mention.kind === 'slice' ? [mention.sliceId] : [])),
    milestoneIds: options.flatMap((mention) => (mention.kind === 'milestone' ? [mention.milestoneId] : [])),
  }), [options]);
  const scope = useLastReady(useView({ name: 'roadmapScope', projectId, ...scopeIds }));
  const live = useMemo(() => ({
    slices: new Map((scope?.slices ?? []).map((slice) => [slice.sliceId as string, slice])),
    milestones: new Map((scope?.milestones ?? []).map((milestone) => [milestone.milestoneId as string, milestone])),
  }), [scope]);
  return (
    <div id={ids.listbox} role="listbox" aria-label="Mention" className="max-h-64 overflow-y-auto py-1">
      {GROUPS.map(({ kind, title }) => {
        const rows = options.flatMap((mention, at) => (mention.kind === kind ? [{ mention, at }] : []));
        if (rows.length === 0) return null;
        return (
          <div key={kind} role="group" aria-label={title}>
            <div className="relay-overline px-3 pt-1.5 pb-1 text-muted-foreground">{title}</div>
            {rows.map(({ mention, at }) => (
              <div
                key={mentionId(mention)}
                id={ids.option(at)}
                role="option"
                aria-selected={at === index}
                // the text box keeps the focus: a press picks without blurring it
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onPick(mention)}
                onMouseMove={() => at !== index && picker.setIndex(at)}
                className={cn('flex min-h-11 min-w-0 cursor-pointer items-center gap-2 px-3 text-sm sm:min-h-9', at === index && 'bg-secondary text-foreground shadow-[inset_2px_0_0_var(--primary)]')}
              >
                {mention.kind === 'milestone' ? <MilestoneRow mention={mention} live={live.milestones.get(mention.milestoneId)} /> : <SliceRow mention={mention} live={live.slices.get(mention.sliceId)} />}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

type Scope = ViewValue<'roadmapScope'>;

const Code = ({ code }: { readonly code: string | null }) => (code === null ? null : <span className="caption shrink-0 font-medium">{code}</span>);
const Title = ({ title }: { readonly title: string }) => <span className="min-w-0 flex-1 truncate text-muted-foreground" title={title}>{title}</span>;

/** A row's status: a dot below `sm`, the badge from `sm` up; the dot is named, since the word is hidden there. */
function RowStatus({ tone, word }: { readonly tone: StatusTone; readonly word: string }) {
  return (
    <>
      <span role="img" aria-label={word} className="flex sm:hidden">
        <StatusDot tone={tone} />
      </span>
      <span className="hidden sm:inline-flex">
        <StatusBadge tone={tone}>{word}</StatusBadge>
      </span>
    </>
  );
}

function MilestoneRow({ mention, live }: { readonly mention: Mention & { readonly kind: 'milestone' }; readonly live: Scope['milestones'][number] | undefined }) {
  const style = live === undefined ? null : MILESTONE_STATUS_TONE[live.status];
  return (
    <>
      <Icon name="flag" size={14} className="text-muted-foreground" />
      <Code code={mention.code} />
      <Title title={mention.title} />
      {style !== null && <RowStatus tone={style.tone} word={style.word} />}
    </>
  );
}

function SliceRow({ mention, live }: { readonly mention: Mention & { readonly kind: 'slice' }; readonly live: Scope['slices'][number] | undefined }) {
  const status = live === undefined ? null : sliceStatusOf(live);
  return (
    <>
      <Code code={mention.code} />
      <Title title={mention.title} />
      {live !== undefined && (
        <span className="hidden sm:inline-flex">
          <WorkTypeLabel type={workTypeFromSlug(live.workflowSlug)} />
        </span>
      )}
      {status !== null && <RowStatus tone={SLICE_STATUS_TONE[status.kind]} word={status.label} />}
    </>
  );
}
