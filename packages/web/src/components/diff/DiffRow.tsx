import type { ThemedToken } from 'shiki/core';
import { memo } from 'react';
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
}

const TONE = {
  add: 'border-l-add bg-add-wash text-add',
  del: 'border-l-del bg-del-wash text-del',
  context: 'border-l-transparent [&>span]:text-muted-foreground',
} as const;
const SIGN = { add: '+', del: '−', context: ' ' } as const;
const ROW = 'group grid min-w-0 items-start border-l-2';
const NUMBER = 'pr-2 text-right tabular-nums select-none';

function LineCode({ line, marks, tokens }: Pick<DiffRowProps, 'tokens'> & { readonly line: DiffLineData; readonly marks: readonly number[] }) {
  return (
    <code className="relative min-w-0 pr-2 pl-4 whitespace-pre-wrap wrap-anywhere">
      <span className="absolute left-0 w-4 text-center font-bold select-none">{SIGN[line.kind]}</span>
      {tokens ? tokens.map(({ content, color }, i) => <span key={i} style={{ color }}>{content}</span>) : line.text}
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

function DiffRowView({ tokens, mode, line, selected, onComment, marks = [] }: DiffRowProps) {
  const single = singleGutter(mode);
  const anchor = lineAnchor(line);
  return (
    <div className={cn(ROW, 'font-mono', COLUMNS[mode], TONE[line.kind],
      selected && 'bg-primary/15')}>
      {!single && <span className={cn(NUMBER, mode === 'review' && 'max-md:hidden')}>{line.oldLine}</span>}
      <span className={NUMBER}>{single ? line.newLine ?? line.oldLine : line.newLine}</span>
      {mode !== 'review' ? null : anchor !== null && onComment !== undefined ? (
        <button type="button" aria-label={`Comment on ${line.kind === 'del' ? 'removed ' : ''}line ${anchor.n}`} onClick={() => onComment(anchor.side, anchor.n)}
          className="mx-auto flex size-5 cursor-pointer items-center justify-center rounded-sm bg-primary leading-none text-primary-foreground opacity-0 transition-[color,background-color,opacity] group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary max-md:size-7 max-md:border max-md:border-hairline max-md:bg-secondary max-md:text-muted-foreground max-md:opacity-100 max-md:active:border-primary/60 max-md:active:bg-primary max-md:active:text-primary-foreground">+</button>
      ) : <span />}
      <LineCode tokens={tokens} line={line} marks={marks} />
    </div>
  );
}

const sameList = <T,>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean => a.length === b.length && a.every((x, at) => same(x, b[at] as T));
const sameDrawn = (a: { readonly selected: boolean; readonly marks: readonly number[] }, b: { readonly selected: boolean; readonly marks: readonly number[] }): boolean =>
  a.selected === b.selected && sameList(a.marks, b.marks, Object.is);

const drawn = ({ selected, marks = [] }: DiffRowProps) => ({ selected, marks });

export const DiffRow = memo(DiffRowView, (prev, next) => prev.tokens === next.tokens && prev.mode === next.mode && prev.line === next.line && prev.onComment === next.onComment && sameDrawn(drawn(prev), drawn(next)));
