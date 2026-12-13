import { cn } from '../../ui/cn';
import type { DiffLineData, Side } from './diff-state';
import { lineAnchor } from './diff-state';

interface DiffRowProps {
  readonly line: DiffLineData;
  /** Part of an open composer or a draft's lines. */
  readonly selected: boolean;
  /** Starts (or widens) a comment on this line; absent where nothing can be commented on. */
  readonly onComment?: ((side: Side, n: number) => void) | undefined;
  /** The reviewer's numbered callouts on this line. */
  readonly marks?: readonly number[] | undefined;
}

const TONE = { add: 'bg-success/10', del: 'bg-destructive/10', context: '' } as const;
const SIGN = { add: '+', del: '−', context: ' ' } as const;

/** One unified-diff line: both line numbers, the `+` that comments on it, the sign and the code. */
export function DiffRow({ line, selected, onComment, marks = [] }: DiffRowProps) {
  const anchor = lineAnchor(line);
  return (
    <div className={cn('group grid min-w-max grid-cols-[3rem_3rem_2rem_1fr] items-center font-mono text-[11px] leading-5 max-md:grid-cols-[2.25rem_2rem_1fr]', TONE[line.kind], selected && 'bg-primary/15')}>
      <span className="pr-2 text-right text-muted-foreground tabular-nums select-none max-md:hidden">{line.oldLine}</span>
      <span className="pr-2 text-right text-muted-foreground tabular-nums select-none">{line.newLine}</span>
      {anchor !== null && onComment !== undefined ? (
        <button type="button" aria-label={`Comment on ${line.kind === 'del' ? 'removed ' : ''}line ${anchor.n}`} onClick={() => onComment(anchor.side, anchor.n)}
          className="mx-auto flex size-5 cursor-pointer items-center justify-center rounded-sm bg-primary text-primary-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:size-7 max-md:opacity-100">+</button>
      ) : <span />}
      <code className="pr-4 whitespace-pre"><span className="text-muted-foreground select-none">{SIGN[line.kind]}</span>{line.text}{marks.map((n) => <span key={n} aria-label={`Look closely ${n}`} className="ml-2 inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground select-none">{n}</span>)}</code>
    </div>
  );
}
