import { FileIcon } from './file-icons';
import type { Syntax } from './highlight';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { messageOf } from '../../transport/error';
import { Button } from '../relay/Button';
import { Checkbox } from '../relay/Form';
import { Icon } from '../relay/Icon';
import { EmptyState } from '../relay/Panel';
import { DiffRow, SplitDiffRow, type Highlight, type SplitSideData } from './DiffRow';
import { lineKey, pairSplitLines, type DiffMatch, type SplitCell } from './diff-search';
import { covers, lineAnchor, type DiffFileData, type DiffLineData, type Side } from './diff-state';
import { LineThread, ReviewerCallout, type ThreadControls } from './LineThread';
import type { Focus, LookItem } from './LookClosely';

export function useSyntax(file: DiffFileData, enabled = true) {
  const [syntax, setSyntax] = useState<Syntax>();
  useEffect(() => {
    if (!enabled || file.binary || !file.hunks.length) return;
    let active = true;
    async function colorize() {
      const { highlightDiff } = await import('./highlight');
      if (!active) return;
      const lines = file.hunks.flatMap(hunk => hunk.lines);
      const tokens = await highlightDiff(file.path, lines);
      if (active && tokens) setSyntax(tokens);
    }
    void colorize().catch(error => console.warn('Syntax highlighting unavailable', error));
    return () => { active = false; };
  }, [file, enabled]);
  return enabled ? syntax : undefined;
}

export function hasChanges(file: DiffFileData) {
  return file.additions > 0 || file.deletions > 0;
}

/** `+58 −21`, in the diff's own colours. */
export const DiffStat = ({ additions, deletions }: { readonly additions: number; readonly deletions: number }) => (
  <span className="inline-flex gap-1.5 font-mono text-xs tabular-nums">
    <span className="text-add">{`+${additions}`}</span><span className="text-del">{`−${deletions}`}</span>
  </span>
);

interface DiffFileProps {
  /** The element id the file jump list scrolls to. */
  readonly id: string;
  /** The file as listed, or as read whole once `loaded`. */
  readonly file: DiffFileData;
  /** True once `Load full file` has replaced `file` with its full read. */
  readonly loaded: boolean;
  /** Hands the full read up to the owner of the diff, so the inline list and the full-screen view share it. */
  readonly onLoaded: (file: DiffFileData) => void;
  /** Comments and the composer; null where nothing can be commented on. */
  readonly controls: ThreadControls | null;
  readonly onLine: (path: string, side: Side, n: number) => void;
  /** Reads this one file alone, within the larger single-file bounds. */
  readonly load: (path: string) => Promise<DiffFileData>;
  /** The reviewer's callouts shown on this file's lines. */
  readonly looks?: readonly LookItem[];
  /** The jump asked for: unfolds this file if it is the target and scrolls to its line. */
  readonly focus?: Focus | null;
  /** Ticked once the owner has read the file: its diff folds away. Held by the caller so a sidebar and a search can read it too. */
  readonly viewed: boolean;
  readonly onViewed: (path: string, viewed: boolean) => void;
  /** Folded to its header until opened; absent where the file is always open (the full-screen view). */
  readonly folded?: boolean | undefined;
  readonly onFold?: ((path: string, folded: boolean) => void) | undefined;
  /** Unified lines, or each hunk side by side. */
  readonly layout?: 'unified' | 'split' | undefined;
  /** Search hits by line and the one the search bar is stopped on. */
  readonly search?: FileSearch | undefined;
}

/** The file's change as one letter, in its signal colour. */
const KIND = {
  added: ['A', 'text-add'], modified: ['M', 'text-warning'], deleted: ['D', 'text-del'], renamed: ['R', 'text-info'],
} as const;

export function ChangeBadge({ status }: { readonly status: DiffFileData['status'] }) {
  const [letter, tone] = KIND[status];
  return <span title={status} className={`inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-secondary font-mono text-[11px] font-bold ${tone}`}>{letter}</span>;
}

/** The change badge and path; rtl on the clipping box ellipsises the start of a long path, so the filename stays visible. */
const FileName = ({ file }: { readonly file: DiffFileData }) => (
  <span className="flex min-w-0 flex-1 items-center gap-3 text-foreground">
    <ChangeBadge status={file.status} />
    <FileIcon name={file.path.slice(file.path.lastIndexOf('/') + 1)} />
    <span className="min-w-0 flex-1 truncate text-left font-mono text-xs [direction:rtl]" title={file.path}><bdi>{file.oldPath === null ? file.path : `${file.oldPath} → ${file.path}`}</bdi></span>
  </span>
);

export interface FileSearch {
  readonly byLine: ReadonlyMap<string, readonly DiffMatch[]>;
  readonly current: DiffMatch | null;
}

/** The element id of a line a reviewer callout points at. */
const lineId = (fileId: string, line: number | null | undefined): string => `${fileId}-L${line}`;

const REASON = { file_too_large: 'This file is too large to show in the overview.', diff_budget_exceeded: 'The overview ran out of room before this file.' } as const;

type HunksProps = Pick<DiffFileProps, 'id' | 'file' | 'controls' | 'looks' | 'layout' | 'search'> & {
  readonly syntax?: Syntax | undefined;
  readonly compact?: boolean;
  readonly onLine?: DiffFileProps['onLine'];
};

type Hunk = DiffFileData['hunks'][number];

// Git positions a zero-length range after its start line.
function omittedBefore(hunk: Hunk, previous?: Hunk) {
  const before = hunk.oldStart - (hunk.oldLines ? 1 : 0);
  const end = previous ? previous.oldStart + Math.max(0, previous.oldLines - 1) : 0;
  return before - end;
}

function HunkGap({ count }: { count: number }) {
  return count > 0 ? (
    <div className="border-y border-hairline px-6 py-1 font-mono text-xs text-muted-foreground tabular-nums">
      {count} unchanged {count === 1 ? 'line' : 'lines'}
    </div>
  ) : null;
}

export function Hunks({ syntax, id, file, controls, compact = false, onLine, looks = [], layout = 'unified', search }: HunksProps) {
  const { path } = file;
  const mode = compact ? 'compact' : onLine ? 'review' : hasChanges(file) ? 'sheet' : 'plain';
  const marked = (side: Side, n: number) => controls !== null && (controls.composer !== null && covers(controls.composer, path, side, n) || controls.drafts.some((draft) => covers(draft, path, side, n)));
  const endsHere = (side: Side, n: number) => ({
    drafts: controls?.drafts.filter((draft) => draft.path === path && draft.side === side && draft.to === n && draft.id !== controls.composer?.editId) ?? [],
    composer: controls?.composer != null && controls.composer.path === path && controls.composer.side === side && controls.composer.to === n ? controls.composer : null,
  });
  const marksOf = (line: DiffLineData) => (line.newLine === null ? [] : looks.filter((item) => item.file === path && item.line === line.newLine));
  const hitsOf = (hunk: number, at: number, scrollTarget: boolean): readonly Highlight[] =>
    (search?.byLine.get(lineKey(path, hunk, at)) ?? []).map((match) => ({ start: match.start, end: match.end, current: scrollTarget && match === search?.current }));
  /** The reviewer's callouts and the comment thread that end at this line. */
  const under = (line: DiffLineData, here: readonly LookItem[]) => {
    const anchor = lineAnchor(line);
    const thread = anchor === null ? null : endsHere(anchor.side, anchor.n);
    return (
      <>
        {here.map((item) => <ReviewerCallout key={item.n} item={item} />)}
        {controls !== null && thread !== null && (thread.drafts.length > 0 || thread.composer !== null) && <LineThread controls={controls} drafts={thread.drafts} composer={thread.composer} />}
      </>
    );
  };
  // stable so the memoized rows skip re-rendering while a comment is typed or the search steps elsewhere
  const comment = useCallback((side: Side, n: number) => onLine?.(path, side, n), [onLine, path]);
  const onComment = controls === null ? undefined : comment;
  const pairs = useMemo(() => (layout === 'split' ? file.hunks.map((hunk) => pairSplitLines(hunk.lines)) : null), [file.hunks, layout]);
  const selectedOf = (line: DiffLineData) => { const anchor = lineAnchor(line); return anchor !== null && marked(anchor.side, anchor.n); };
  const sideOf = (hunk: number, cell: SplitCell | null, onRight: boolean): SplitSideData => {
    if (cell === null) return { line: null, selected: false, marks: [], highlights: [] };
    const shared = cell.line.kind === 'context'; // context shows on both sides; only the right one is selected, highlighted as current and scrolled to
    return { line: cell.line, selected: (onRight || !shared) && selectedOf(cell.line), marks: onRight ? marksOf(cell.line).map((item) => item.n) : [], highlights: hitsOf(hunk, cell.at, onRight || !shared) };
  };
  return (
    <div className="min-w-0">
      {file.hunks.map((hunk, hunkAt) => (
        <div key={hunk.header + hunk.newStart + hunk.oldStart}>
          {compact ? <HunkGap count={omittedBefore(hunk, file.hunks[hunkAt - 1])} /> :
            mode !== 'plain' && <div className="wrap-anywhere bg-secondary px-3 font-mono text-[11px] leading-5 text-muted-foreground">{hunk.header}</div>}
          {pairs !== null ? (pairs[hunkAt] ?? []).map((row, at) => {
            const here = row.right === null ? [] : marksOf(row.right.line);
            return (
              <div key={at} id={here.length > 0 ? lineId(id, row.right?.line.newLine) : undefined}>
                <SplitDiffRow left={sideOf(hunkAt, row.left, false)} right={sideOf(hunkAt, row.right, true)} onComment={onComment} />
                {row.left !== null && row.left.line.kind === 'del' && under(row.left.line, [])}
                {row.right !== null && under(row.right.line, here)}
              </div>
            );
          }) : hunk.lines.map((line, at) => {
            const here = marksOf(line);
            return (
              <div key={at} id={here.length > 0 ? lineId(id, line.newLine) : undefined}>
                <DiffRow mode={mode} tokens={syntax?.get(line)} line={line} selected={selectedOf(line)} marks={here.map((item) => item.n)} highlights={hitsOf(hunkAt, at, true)} onComment={onComment} />
                {under(line, here)}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** A cut file: why it is cut, and a button that reads it alone (once; the larger bounds may still cut it). */
function Truncated({ file, loaded, load }: { readonly file: DiffFileData; readonly loaded: boolean; readonly load: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = () => {
    setBusy(true);
    setError(null);
    load().catch((failure: unknown) => setError(messageOf(failure))).finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-3 py-2 text-xs text-muted-foreground">
      <span className="flex-1">{loaded ? 'Even read alone, this file is too large to show in full.' : REASON[file.truncatedReason ?? 'file_too_large']}</span>
      {error !== null && <span role="alert" className="text-destructive">{error}</span>}
      {!loaded && <Button size="sm" loading={busy} onClick={read}>Load full file</Button>}
    </div>
  );
}

// Search marks take precedence over token spans, and split rows render their own columns.
const shouldHighlight = (collapsed: boolean, layout: DiffFileProps['layout'], search: FileSearch | undefined) =>
  !collapsed && layout !== 'split' && !search?.byLine.size;

/** One changed file: its path, stats and Viewed box, then its unified diff (collapsed once Viewed). */
function DiffFileView({ id, file, loaded, onLoaded, controls, onLine, load, looks = [], focus = null, viewed, onViewed, folded = false, onFold, layout, search }: DiffFileProps) {
  const handled = useRef<Focus | null>(null);
  // a jump into a folded file unfolds it first; the scroll runs on the render that shows the lines
  useEffect(() => {
    if (focus === null || focus.path !== file.path || handled.current === focus) return;
    if (viewed) { onViewed(file.path, false); return; }
    if (folded && onFold !== undefined) { onFold(file.path, false); return; }
    handled.current = focus;
    (document.getElementById(lineId(id, focus.line)) ?? document.getElementById(id))?.scrollIntoView({ block: 'center' });
  }, [focus, viewed, onViewed, folded, onFold, file.path, id]);
  const collapsed = viewed || folded;
  const syntax = useSyntax(file, shouldHighlight(collapsed, layout, search));
  return (
    <section id={id} aria-label={file.path} className="min-w-0 shrink-0 overflow-clip rounded-lg border border-hairline bg-card">
      <header className="sticky top-0 z-10 flex bg-card min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
        {onFold === undefined ? <FileName file={file} /> : (
          // the whole name row toggles, as the mock-up's summary row does; a Viewed file reads as collapsed and opening it unticks Viewed
          <button type="button" aria-expanded={!collapsed} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${file.path}`}
            onClick={() => { if (collapsed && viewed) onViewed(file.path, false); onFold(file.path, !collapsed); }}
            className="-ml-1 flex min-w-0 flex-1 basis-32 cursor-pointer items-center gap-1 rounded-sm text-muted-foreground hover:text-foreground max-md:min-h-11">
            <span className="flex size-7 shrink-0 items-center justify-center"><Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={14} /></span>
            <FileName file={file} />
          </button>
        )}
        <DiffStat additions={file.additions} deletions={file.deletions} />
        <Checkbox checked={viewed} onCheckedChange={(on) => onViewed(file.path, on)}>Viewed</Checkbox>
      </header>
      {!collapsed && (
        <div className="border-t border-hairline">
          {file.binary ? <EmptyState size="inline" description="Binary file, not shown." /> : <Hunks syntax={syntax} id={id} file={file} controls={controls} onLine={onLine} looks={looks} layout={layout} search={search} />}
          {file.truncated && <Truncated file={file} loaded={loaded} load={async () => onLoaded(await load(file.path))} />}
        </div>
      )}
    </section>
  );
}

const hitsIn = (path: string, search: FileSearch | undefined): DiffMatch | null => (search?.current?.path === path ? search.current : null);

/**
 * A file re-renders only for what it shows: its own comments and composer and its own current hit. The handlers
 * are not compared: every one acts through functional state or the store, and the one that reads the composer
 * (submit) is only reachable from the file the composer is in, which does re-render as it is typed.
 */
function sameProps(prev: DiffFileProps, next: DiffFileProps): boolean {
  const { controls: prevControls, search: prevSearch, looks: prevLooks = [], ...prevRest } = prev;
  const { controls: nextControls, search: nextSearch, looks: nextLooks = [], ...nextRest } = next;
  const path = next.file.path;
  const same = (Object.keys(nextRest) as (keyof typeof nextRest)[]).every((key) => typeof nextRest[key] === 'function' || Object.is(prevRest[key], nextRest[key]));
  // callouts are rebuilt by the caller on every render, so they are compared by what they say about this file
  const lookKey = (looks: readonly LookItem[]) => JSON.stringify(looks.filter((item) => item.file === path));
  if (!same || lookKey(prevLooks) !== lookKey(nextLooks) || prevSearch?.byLine !== nextSearch?.byLine || hitsIn(path, prevSearch) !== hitsIn(path, nextSearch)) return false;
  return sameControls(path, prevControls, nextControls);
}

/** Whether this file's own drafts and composer are unchanged. */
function sameControls(path: string, prevControls: ThreadControls | null, nextControls: ThreadControls | null): boolean {
  if (prevControls === nextControls) return true;
  if (prevControls === null || nextControls === null) return false;
  const mine = (controls: ThreadControls) => controls.drafts.filter((draft) => draft.path === path);
  const [before, after] = [mine(prevControls), mine(nextControls)];
  const composer = (controls: ThreadControls) => (controls.composer?.path === path ? controls.composer : null);
  return composer(prevControls) === composer(nextControls) && before.length === after.length && before.every((draft, at) => draft === after[at]);
}

export const DiffFile = memo(DiffFileView, sameProps);
