import type { RpcOutput } from '@relay-v3/contract';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';

type Evidence = RpcOutput<'pipeline.slice'>['evidence'][number];

/** One numbered hunk the reviewer asked the owner to read. */
export interface LookItem {
  readonly n: number;
  readonly file: string;
  readonly line?: number | undefined;
  readonly note: string;
  readonly by?: string | undefined;
}

/** A line to scroll to; a fresh object per click so the same line can be jumped to again. */
export interface Focus {
  readonly path: string;
  readonly line: number | undefined;
}

/** The callouts of a view that shows none; one array so a file's props do not change with every render. */
export const NO_LOOKS: readonly LookItem[] = [];

const MAX_ITEMS = 5;

/**
 * The latest current review's callouts, numbered in order (at most 5). Evidence arrives newest first, and an earlier
 * review of the same run (a dual review's secondary lane, or the review before a repair) is superseded by it.
 */
export function lookItemsOf(evidence: readonly Pick<Evidence, 'kind' | 'current' | 'lookClosely'>[]): readonly LookItem[] {
  return (evidence.find((each) => each.kind === 'review' && each.current)?.lookClosely ?? [])
    .slice(0, MAX_ITEMS)
    .map((item, at) => ({ n: at + 1, ...item }));
}

/** The numbered strip: each callout jumps to its hunk; the whole strip hides to leave the diff plain. */
export function LookClosely({ items, open, onToggle, onJump }: { readonly items: readonly LookItem[]; readonly open: boolean; readonly onToggle: () => void; readonly onJump: (item: LookItem) => void }) {
  if (items.length === 0) return null;
  return (
    <section aria-label="Look closely" className="flex flex-col gap-1.5 rounded-md border border-primary/40 px-3 py-2">
      <div className="flex items-center gap-2 text-xs"><b className="flex-1">Look closely</b><Button size="sm" variant="ghost" onClick={onToggle}>{open ? 'Hide' : 'Show'}</Button></div>
      {open && (
        <ol className="flex flex-col gap-1">
          {items.map((item) => (
            <li key={item.n}>
              <button type="button" aria-label={`Look closely ${item.n}: ${item.file}`} onClick={() => onJump(item)}
                className="flex w-full cursor-pointer items-start gap-2 text-left text-xs hover:text-primary max-md:min-h-11">
                <Badge className="bg-primary text-primary-foreground">{item.n}</Badge>
                <span className="min-w-0 flex-1"><span className="font-mono break-all">{item.line === undefined ? item.file : `${item.file}:${item.line}`}</span> <span className="text-muted-foreground">{item.note}</span></span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
