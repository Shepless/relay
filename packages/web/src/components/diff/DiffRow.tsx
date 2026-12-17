import type { ThemedToken } from 'shiki/core';
import { memo, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import type { DiffLineData, Side } from './diff-state';
import { lineAnchor } from './diff-state';

interface DiffRowProps {
  readonly tokens?: ThemedToken[] | undefined;
  readonly mode: 'plain' | 'compact' | 'sheet' | 'review';
  readonly line: DiffLineData;
  /** Part of an open composer or a draft's lines. */
  readonly selected: boolean;
  /** Starts (or widens) a comment on this line; absent where nothing can be commented on. */
  readonly onComment?: ((side: Side, n: number) => void) | undefined;
  /** The reviewer's numbered callouts on this line. */
  readonly marks?: readonly number[] | undefined;
  /** Search hits in this line's text. */
  readonly highlights?: readonly Highlight[] | undefined;
}

/** A search hit inside one line's text; `current` is the one the search bar is stopped on. */
export interface Highlight {
  readonly start: number;
  readonly end: number;
  readonly current: boolean;
}

/** The text with each hit wrapped in a `<mark>`; the current one is flagged for scrolling to. */
function withHighlights(text: string, highlights: readonly Highlight[]): ReactNode {
  if (highlights.length === 0) return text;
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { start, end, current } of highlights) {
    parts.push(text.slice(from, start), <mark key={start} data-current-match={current || undefined} className={cn('rounded-sm text-foreground', current ? 'bg-primary/60' : 'bg-warning/40')}>{text.slice(start, end)}</mark>);
    from = end;
  }
  parts.push(text.slice(from));
  return parts;
}

const TONE = {
  add: 'border-l-add bg-add-wash text-add',
  del: 'border-l-del bg-del-wash text-del',
  context: 'border-l-transparent [&>span]:text-muted-foreground',
} as const;
const SIGN = { add: '+', del: '−', context: ' ' } as const;
const ROW = 'group grid min-w-0 items-start border-l-2';
const NUMBER = 'pr-2 text-right tabular-nums select-none';

function LineCode({ line, highlights, marks, tokens }: Pick<DiffRowProps, 'tokens'> & Pick<SplitSideData, 'marks' | 'highlights'> & { line: DiffLineData }) {
  return (
    <code className="relative min-w-0 pr-2 pl-4 whitespace-pre-wrap wrap-anywhere">
      <span className="absolute left-0 w-4 text-center font-bold select-none">{SIGN[line.kind]}</span>
      {tokens ? tokens.map(({ content, color }, i) => <span key={i} style={{ color }}>{content}</span>) : withHighlights(line.text, highlights)}
      {marks.map((n) => <span key={n} aria-label={`Look closely ${n}`} className="ml-2 inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground select-none">{n}</span>)}
    </code>
  );
}

const COLUMNS = {
  compact: 'grid-cols-[7ch_minmax(0,1fr)] text-[11px] leading-[18px]',
  plain: 'grid-cols-[3rem_minmax(0,1fr)] text-xs leading-5',
  sheet: 'grid-cols-[3rem_3rem_minmax(0,1fr)] text-xs leading-5',
  review: 'grid-cols-[3rem_3rem_2rem_minmax(0,1fr)] text-xs leading-5 max-md:grid-cols-[2.25rem_2rem_1fr]',
} as const;

const singleGutter = (mode: DiffRowProps['mode']) => mode === 'plain' || mode === 'compact';

function DiffRowView({ tokens, mode, line, selected, onComment, marks = [], highlights = [] }: DiffRowProps) {
  const single = singleGutter(mode);
  const anchor = lineAnchor(line);
  return (
    <div className={cn(ROW, 'font-mono', COLUMNS[mode], TONE[line.kind],
      selected && 'bg-primary/15')}>
      {!single && <span className={cn(NUMBER, mode === 'review' && 'max-md:hidden')}>{line.oldLine}</span>}
      <span className={NUMBER}>{single ? line.newLine ?? line.oldLine : line.newLine}</span>
      {mode !== 'review' ? null : anchor !== null && onComment !== undefined ? (
        <button type="button" aria-label={`Comment on ${line.kind === 'del' ? 'removed ' : ''}line ${anchor.n}`} onClick={() => onComment(anchor.side, anchor.n)}
          className="mx-auto flex size-5 cursor-pointer items-center justify-center rounded-sm bg-primary text-primary-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:size-7 max-md:opacity-100">+</button>
      ) : <span />}
      <LineCode tokens={tokens} line={line} highlights={highlights} marks={marks} />
    </div>
  );
}

/** What one half of a split row draws; a null `line` is a hatched gap where the other side has no counterpart. */
export interface SplitSideData {
  readonly line: DiffLineData | null;
  readonly selected: boolean;
  readonly marks: readonly number[];
  readonly highlights: readonly Highlight[];
}

const HATCH = 'bg-[repeating-linear-gradient(135deg,var(--border)_0_1px,transparent_1px_6px)]';

function SplitHalf({ side, old = false, comment, onComment }: { readonly side: SplitSideData; readonly old?: boolean; readonly comment: boolean; readonly onComment?: DiffRowProps['onComment'] }) {
  const { line } = side;
  if (line === null) return <div aria-hidden="true" data-gap="" className={cn('min-h-5 border-r border-border last:border-r-0', HATCH)} />;
  const anchor = comment ? lineAnchor(line) : null;
  return (
    <div className={cn(ROW, 'grid-cols-[3rem_2rem_minmax(0,1fr)] border-r border-r-border last:border-r-0', TONE[line.kind], side.selected && 'bg-primary/15')}>
      <span className={NUMBER}>{old ? line.oldLine : line.newLine}</span>
      {anchor !== null && onComment !== undefined ? (
        <button type="button" aria-label={`Comment on ${line.kind === 'del' ? 'removed ' : ''}line ${anchor.n}`} onClick={() => onComment(anchor.side, anchor.n)}
          className="mx-auto flex size-5 cursor-pointer items-center justify-center rounded-sm bg-primary text-primary-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100">+</button>
      ) : <span />}
      <LineCode line={line} highlights={side.highlights} marks={side.marks} />
    </div>
  );
}

interface SplitDiffRowProps {
  readonly left: SplitSideData;
  readonly right: SplitSideData;
  readonly onComment?: DiffRowProps['onComment'];
}

/** One side-by-side line pair: removals on the left, additions on the right, context on both. */
function SplitDiffRowView({ left, right, onComment }: SplitDiffRowProps) {
  return (
    <div className="grid grid-cols-2 font-mono text-xs leading-5">
      <SplitHalf side={left} old comment={left.line?.kind === 'del'} onComment={onComment} />
      <SplitHalf side={right} comment onComment={onComment} />
    </div>
  );
}

/*
 * The caller rebuilds marks, highlights and split sides on every render, so rows are compared by what they draw: a
 * keystroke in a comment box or a step of the search re-renders only the rows whose selection or hits changed.
 */
const sameList = <T,>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean => a.length === b.length && a.every((x, at) => same(x, b[at] as T));
const sameHighlight = (a: Highlight, b: Highlight): boolean => a.start === b.start && a.end === b.end && a.current === b.current;
const sameDrawn = (a: Pick<SplitSideData, 'selected' | 'marks' | 'highlights'>, b: Pick<SplitSideData, 'selected' | 'marks' | 'highlights'>): boolean =>
  a.selected === b.selected && sameList(a.marks, b.marks, Object.is) && sameList(a.highlights, b.highlights, sameHighlight);
const sameSide = (a: SplitSideData, b: SplitSideData): boolean => a.line === b.line && sameDrawn(a, b);

const drawn = ({ selected, marks = [], highlights = [] }: DiffRowProps) => ({ selected, marks, highlights });

export const DiffRow = memo(DiffRowView, (prev, next) => prev.tokens === next.tokens && prev.mode === next.mode && prev.line === next.line && prev.onComment === next.onComment && sameDrawn(drawn(prev), drawn(next)));

export const SplitDiffRow = memo(SplitDiffRowView, (prev, next) => prev.onComment === next.onComment && sameSide(prev.left, next.left) && sameSide(prev.right, next.right));
