import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Checkbox } from '../../ui/checkbox';
import { FullScreenStage } from '../relay/FullScreenStage';
import { IconButton } from '../relay/Button';
import { Input, Switch } from '../relay/Form';
import { SegmentedControl } from '../relay/SegmentedControl';
import { DiffFile, DiffStat, type FileSearch } from './DiffFile';
import { findDiffMatches, MATCH_CAP, matchesByLine, type DiffMatch } from './diff-search';
import { diffTotals, type Diff, type DiffFileData, type FullFiles, type Side } from './diff-state';
import type { ThreadControls } from './LineThread';
import { NO_LOOKS, type LookItem } from './LookClosely';

const fileId = (at: number): string => `full-file-${at}`;
const jump = (at: number) => document.getElementById(fileId(at))?.scrollIntoView?.({ block: 'start' });
const LAYOUTS = [{ value: 'unified', label: 'Unified' }, { value: 'split', label: 'Split' }] as const;

interface FullScreenDiffModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly diff: Diff;
  /** The files read whole, shared with the tab behind: searched here and kept across opening and closing. */
  readonly full: FullFiles;
  readonly controls: ThreadControls | null;
  readonly onLine: (path: string, side: Side, n: number) => void;
  readonly load: (path: string) => Promise<DiffFileData>;
  readonly looks: readonly LookItem[];
  readonly looking: boolean;
  readonly onLooking: (looking: boolean) => void;
  /** The files marked Viewed, shared with the tab behind so both fold the same files. */
  readonly viewed: ReadonlySet<string>;
  readonly onViewed: (path: string, viewed: boolean) => void;
  /** The review bar, the same one the tab shows; null when nothing is held for the owner. */
  readonly footer: ReactNode;
}

interface TreeEntry {
  readonly file: DiffFileData;
  readonly at: number;
}

/** The files by directory, in the order each directory first appears. */
function byDirectory(files: readonly DiffFileData[]): readonly (readonly [string, readonly TreeEntry[]])[] {
  const groups = new Map<string, TreeEntry[]>();
  for (const [at, file] of files.entries()) {
    const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/') + 1) : './';
    groups.set(dir, [...(groups.get(dir) ?? []), { file, at }]);
  }
  return [...groups];
}

const countByPath = (controls: ThreadControls | null): ReadonlyMap<string, number> =>
  (controls?.drafts ?? []).reduce((counts, draft) => counts.set(draft.path, (counts.get(draft.path) ?? 0) + 1), new Map<string, number>());

function ChangedFiles({ diff, comments, viewed, onViewed }: Pick<FullScreenDiffModalProps, 'diff' | 'viewed' | 'onViewed'> & { readonly comments: ReadonlyMap<string, number> }) {
  const done = diff.files.filter((file) => viewed.has(file.path)).length;
  return (
    <aside aria-label="Changed files" className="flex w-64 shrink-0 flex-col gap-2 overflow-y-auto border-r border-border p-3">
      <div className="flex items-center text-xs"><b className="flex-1">Changed files</b><span className="text-muted-foreground">{`${done} of ${diff.files.length} viewed`}</span></div>
      <div role="progressbar" aria-label="Files viewed" aria-valuemin={0} aria-valuemax={diff.files.length} aria-valuenow={done} className="h-1 overflow-hidden rounded-full bg-secondary">
        <div className="h-full rounded-full bg-primary" style={{ width: `${diff.files.length === 0 ? 0 : (done / diff.files.length) * 100}%` }} />
      </div>
      {byDirectory(diff.files).map(([dir, entries]) => (
        <div key={dir} className="flex flex-col gap-0.5">
          <span className="truncate pt-1 font-mono text-[11px] text-muted-foreground" title={dir}>{dir}</span>
          {entries.map(({ file, at }) => (
            <div key={file.path} className="flex items-center gap-2 text-xs">
              {/* Coarse pointers get a real 44px box so neighbouring rows' tap targets never overlap. */}
              <span className="grid shrink-0 place-items-center pointer-coarse:size-11"><Checkbox aria-label={`Viewed ${file.path}`} checked={viewed.has(file.path)} onCheckedChange={(next) => onViewed(file.path, next)} /></span>
              <button type="button" className="min-w-0 flex-1 cursor-pointer truncate text-left font-mono hover:text-primary" title={file.path} onClick={() => jump(at)}>{file.path.slice(dir === './' ? 0 : dir.length)}</button>
              {(comments.get(file.path) ?? 0) > 0 && <span className="text-primary">{`● ${comments.get(file.path)}`}</span>}
              <DiffStat additions={file.additions} deletions={file.deletions} />
            </div>
          ))}
        </div>
      ))}
    </aside>
  );
}

/** Below `md` the sidebar has no room: the same files as a closed list that jumps to each. */
function FilePicker({ diff, comments, viewed }: Pick<FullScreenDiffModalProps, 'diff' | 'viewed'> & { readonly comments: ReadonlyMap<string, number> }) {
  return (
    <details className="shrink-0 rounded-md border border-border/60 px-3 py-1.5 [&[open]>summary]:mb-1.5">
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-xs select-none"><b>{diffTotals(diff)}</b><span className="text-muted-foreground">{`· ${diff.files.filter((file) => viewed.has(file.path)).length} viewed`}</span></summary>
      <ul>
        {diff.files.map((file, at) => (
          <li key={file.path}>
            <button type="button" className="flex min-h-11 w-full cursor-pointer items-center gap-2 text-left text-xs hover:text-primary" onClick={() => jump(at)}>
              <span className="min-w-0 flex-1 font-mono break-all">{file.path}</span>
              {(comments.get(file.path) ?? 0) > 0 && <span className="text-primary">{`● ${comments.get(file.path)}`}</span>}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

const countLabel = (query: string, matches: readonly DiffMatch[], index: number): string => {
  if (query === '') return '';
  return matches.length === 0 ? 'No matches' : `${index + 1} of ${matches.length}${matches.length >= MATCH_CAP ? '+' : ''}`;
};

type DiffFind = ReturnType<typeof useDiffFind>;

/** The find state: Cmd/Ctrl+F focuses the box, and stepping to a hit in a file marked Viewed unfolds that file. */
function useDiffFind({ open, full, viewed, onViewed }: Pick<FullScreenDiffModalProps, 'open' | 'full' | 'viewed' | 'onViewed'>) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const finder = useRef<HTMLInputElement>(null);
  // set only by Find, Next and Previous: the scroll to a hit is owed once, never again because a file was ticked Viewed
  const pendingScroll = useRef(false);
  const [asked, setAsked] = useState(0); // each such action re-runs the scroll effect even when it lands on the same hit
  const askScroll = () => { pendingScroll.current = true; setAsked((n) => n + 1); };
  const matches = useMemo(() => findDiffMatches(full.files, query), [full.files, query]);
  // a refreshed diff can hold fewer hits than the index points past
  const activeIndex = matches.length === 0 ? 0 : Math.min(index, matches.length - 1);
  const current = matches[activeIndex] ?? null;
  const byLine = useMemo(() => matchesByLine(matches), [matches]);
  const search = useMemo<FileSearch>(() => ({ byLine, current }), [byLine, current]);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        finder.current?.focus();
        finder.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  // stepping to a hit in a file marked Viewed unfolds it first; the scroll runs on the render that shows the hit
  useEffect(() => {
    if (!open || current === null) { pendingScroll.current = false; return; }
    if (!pendingScroll.current) return;
    if (viewed.has(current.path)) { onViewed(current.path, false); return; }
    pendingScroll.current = false;
    document.querySelector('[data-current-match]')?.scrollIntoView?.({ block: 'center' });
  }, [open, current, viewed, onViewed, asked]);
  const step = (by: 1 | -1) => {
    if (matches.length === 0) return;
    askScroll();
    setIndex((activeIndex + by + matches.length) % matches.length);
  };
  const find = (next: string) => { if (next !== '') askScroll(); setQuery(next); setIndex(0); };
  return { query, find, matches, activeIndex, search, step, finder };
}

function FindBar({ query, find, matches, activeIndex, step, finder }: Omit<DiffFind, 'search'>) {
  return (
    <>
      <Input ref={finder} icon="search" size="sm" aria-label="Find in diff" placeholder="Find in diff" value={query} className="w-36 md:w-56"
        onChange={(event) => find(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); } }} />
      {query !== '' && <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums" aria-live="polite">{countLabel(query, matches, activeIndex)}</span>}
      <IconButton icon="chevron-up" label="Previous match" size="sm" disabled={matches.length === 0} onClick={() => step(-1)} />
      <IconButton icon="chevron-down" label="Next match" size="sm" disabled={matches.length === 0} onClick={() => step(1)} />
    </>
  );
}

/**
 * The whole diff on its own screen above the slice sheet: changed files on the left, Unified or Split lines, a find bar
 * (Cmd/Ctrl+F) and the review bar. A phone keeps Unified and picks files from a list.
 */
export function FullScreenDiffModal({ open, onClose, diff, full, controls, onLine, load, looks, looking, onLooking, viewed, onViewed, footer }: FullScreenDiffModalProps) {
  const narrow = useMediaQuery(BELOW_MD);
  const [layout, setLayout] = useState<'unified' | 'split'>('unified');
  const { search, ...finding } = useDiffFind({ open, full, viewed, onViewed });
  const comments = useMemo(() => countByPath(controls), [controls]);
  const split = layout === 'split' && !narrow;
  const bar = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
        <b className="truncate">Review changes</b>
        <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground max-md:hidden">{diffTotals(diff)}<DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} /></span>
      </div>
      {!narrow && <SegmentedControl size="sm" aria-label="Diff layout" items={LAYOUTS} value={layout} onValueChange={(next) => setLayout(next === 'split' ? 'split' : 'unified')} />}
      <FindBar {...finding} />
      {looks.length > 0 && !narrow && <label className="flex items-center gap-2 text-xs"><Switch aria-label="Look closely" checked={looking} onCheckedChange={onLooking} />Look closely</label>}
      <IconButton icon="x" label="Close full screen" size="sm" onClick={onClose} />
    </>
  );
  return (
    <FullScreenStage portal open={open} label="Review changes" bar={bar} footer={footer} onClose={onClose}>
      <div className="flex min-h-0 flex-1">
        {!narrow && <ChangedFiles diff={diff} comments={comments} viewed={viewed} onViewed={onViewed} />}
        <div data-layout={split ? 'split' : 'unified'} className="flex min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto p-3">
          {narrow && <FilePicker diff={diff} comments={comments} viewed={viewed} />}
          {narrow && layout === 'split' && <p className="text-xs text-muted-foreground">Split needs a wider screen — showing Unified.</p>}
          {full.files.map((file, at) => (
            <DiffFile key={file.path} id={fileId(at)} file={file} loaded={full.loaded.has(file.path)} onLoaded={full.onLoaded} controls={controls} onLine={onLine} load={load}
              looks={looking ? looks : NO_LOOKS} viewed={viewed.has(file.path)} onViewed={onViewed} layout={split ? 'split' : 'unified'} search={search} />
          ))}
        </div>
      </div>
    </FullScreenStage>
  );
}
