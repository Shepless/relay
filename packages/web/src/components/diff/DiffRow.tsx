import { memo, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import type { DiffLineData, Side } from './diff-state';
import { lineAnchor } from './diff-state';

interface DiffRowProps {
  readonly compact?: boolean;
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

/** Added and removed lines: a ~20% wash, a 2px gutter stripe, and a sign and line numbers in the same signal colour. */
const TONE = { add: 'border-l-2 border-success bg-success/20', del: 'border-l-2 border-destructive bg-destructive/20', context: 'border-l-2 border-transparent' } as const;
const COMPACT = { add: 'bg-success/10', del: 'bg-destructive/10', context: '' } as const;
const SIGN = { add: '+', del: '−', context: ' ' } as const;
const INK = { add: 'text-success', del: 'text-destructive', context: 'text-muted-foreground' } as const;

/** One unified-diff line: both line numbers, the `+` that comments on it, the sign and the code. */
function DiffRowView({ compact, line, selected, onComment, marks = [], highlights = [] }: DiffRowProps) {
  const anchor = lineAnchor(line);
  return (
    <div className={cn('group grid items-center font-mono text-[11px] leading-5', TONE[line.kind],
      compact ? 'grid-cols-[3rem_3rem_minmax(0,1fr)] [&_code]:whitespace-pre-wrap [&_code]:wrap-anywhere' : 'min-w-max grid-cols-[3rem_3rem_2rem_1fr] max-md:grid-cols-[2.25rem_2rem_1fr]',
      compact && COMPACT[line.kind], selected && 'bg-primary/15')}>
      <span className={cn('pr-2 text-right tabular-nums select-none', !compact && 'max-md:hidden', INK[line.kind])}>{line.oldLine}</span>
      <span className={cn('pr-2 text-right tabular-nums select-none', INK[line.kind])}>{line.newLine}</span>
      {compact ? null : anchor !== null && onComment !== undefined ? (
        <button type="button" aria-label={`Comment on ${line.kind === 'del' ? 'removed ' : ''}line ${anchor.n}`} onClick={() => onComment(anchor.side, anchor.n)}
          className="mx-auto flex size-5 cursor-pointer items-center justify-center rounded-sm bg-primary text-primary-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:size-7 max-md:opacity-100">+</button>
      ) : <span />}
      <code className="pr-4 whitespace-pre"><span className={cn('font-bold select-none', INK[line.kind])}>{SIGN[line.kind]}</span>{withHighlights(line.text, highlights)}{marks.map((n) => <span key={n} aria-label={`Look closely ${n}`} className="ml-2 inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground select-none">{n}</span>)}</code>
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
    <div className={cn('group grid min-w-0 grid-cols-[3rem_2rem_1fr] items-start border-r border-border last:border-r-0', TONE[line.kind], side.selected && 'bg-primary/15')}>
      <span className={cn('pr-2 text-right tabular-nums select-none', INK[line.kind])}>{old ? line.oldLine : line.newLine}</span>
      {anchor !== null && onComment !== undefined ? (
        <button type="button" aria-label={`Comment on ${line.kind === 'del' ? 'removed ' : ''}line ${anchor.n}`} onClick={() => onComment(anchor.side, anchor.n)}
          className="mx-auto flex size-5 cursor-pointer items-center justify-center rounded-sm bg-primary text-primary-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100">+</button>
      ) : <span />}
      <code className="pr-2 break-all whitespace-pre-wrap"><span className={cn('font-bold select-none', INK[line.kind])}>{SIGN[line.kind]}</span>{withHighlights(line.text, side.highlights)}{side.marks.map((n) => <span key={n} aria-label={`Look closely ${n}`} className="ml-2 inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground select-none">{n}</span>)}</code>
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
    <div className="grid grid-cols-2 font-mono text-[11px] leading-5">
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

export const DiffRow = memo(DiffRowView, (prev, next) => prev.line === next.line && prev.onComment === next.onComment && sameDrawn(drawn(prev), drawn(next)));

export const SplitDiffRow = memo(SplitDiffRowView, (prev, next) => prev.onComment === next.onComment && sameSide(prev.left, next.left) && sameSide(prev.right, next.right));
