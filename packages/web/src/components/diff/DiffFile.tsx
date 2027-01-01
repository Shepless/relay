import type { RenderedSurface } from '@relay-v3/contract';
import { OwnerSurface } from '../relay/OwnerSurface';
import type { Syntax } from './highlight';
import { useCallback, useEffect, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { Button } from '../relay/Button';
import { DiffRow } from './DiffRow';
import { covers, lineAnchor, type DiffFileData, type DiffLineData, type Side } from './diff-state';
import { LineThread, ReviewerCallout, type ThreadControls } from './LineThread';
import type { LookItem } from './LookClosely';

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

/** The file's change as one letter, in its signal colour. */
const KIND = {
  added: ['A', 'text-add'], modified: ['M', 'text-warning'], deleted: ['D', 'text-del'], renamed: ['R', 'text-info'],
} as const;

export function ChangeBadge({ status }: { readonly status: DiffFileData['status'] }) {
  const [letter, tone] = KIND[status];
  return <span title={status} className={`inline-flex size-5 shrink-0 items-center justify-center rounded-sm bg-secondary font-mono text-[11px] font-bold ${tone}`}>{letter}</span>;
}

/** The element id of a line a reviewer callout points at. */
export const lineId = (fileId: string, line: number | null | undefined): string => `${fileId}-L${line}`;

const REASON = { file_too_large: 'This file is too large to show in the overview.', diff_budget_exceeded: 'The overview ran out of room before this file.' } as const;

interface HunksProps {
  /** The element id the file's reviewer callout anchors hang from. */
  readonly id: string;
  readonly file: DiffFileData;
  /** Comments and the composer; null where nothing can be commented on. */
  readonly controls: ThreadControls | null;
  readonly syntax?: Syntax | undefined;
  readonly compact?: boolean;
  readonly onLine?: ((path: string, side: Side, n: number) => void) | undefined;
  /** The reviewer's callouts shown on this file's lines. */
  readonly looks?: readonly LookItem[];
  /** A line of the current file to highlight, as a deep link to it does. */
  readonly target?: number | undefined;
}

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

export function Hunks({ syntax, id, file, controls, compact = false, onLine, looks = [], target }: HunksProps) {
  const { path } = file;
  const mode = compact ? 'compact' : onLine ? 'review' : hasChanges(file) ? 'sheet' : 'plain';
  const marked = (side: Side, n: number) => controls !== null && (controls.composer !== null && covers(controls.composer, path, side, n) || controls.drafts.some((draft) => covers(draft, path, side, n)));
  const endsHere = (side: Side, n: number) => ({
    drafts: controls?.drafts.filter((draft) => draft.path === path && draft.side === side && draft.to === n && draft.id !== controls.composer?.editId) ?? [],
    composer: controls?.composer != null && controls.composer.path === path && controls.composer.side === side && controls.composer.to === n ? controls.composer : null,
  });
  const marksOf = (line: DiffLineData) => (line.newLine === null ? [] : looks.filter((item) => item.file === path && item.line === line.newLine));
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
  // stable so the memoized rows skip re-rendering while a comment is typed
  const comment = useCallback((side: Side, n: number) => onLine?.(path, side, n), [onLine, path]);
  const onComment = controls === null ? undefined : comment;
  const isTarget = (line: DiffLineData) => target !== undefined && line.newLine === target;
  const selectedOf = (line: DiffLineData) => { if (isTarget(line)) return true; const anchor = lineAnchor(line); return anchor !== null && marked(anchor.side, anchor.n); };
  return (
    <div className="min-w-0">
      {file.hunks.map((hunk, hunkAt) => (
        <div key={hunk.header + hunk.newStart + hunk.oldStart}>
          {compact ? <HunkGap count={omittedBefore(hunk, file.hunks[hunkAt - 1])} /> :
            mode !== 'plain' && <div className="wrap-anywhere bg-secondary px-3 font-mono text-[11px] leading-5 text-muted-foreground">{hunk.header}</div>}
          {hunk.lines.map((line, at) => {
            const here = marksOf(line);
            return (
              <div key={at} id={here.length > 0 || isTarget(line) ? lineId(id, line.newLine) : undefined}>
                <DiffRow mode={mode} tokens={syntax?.get(line)} line={line} selected={selectedOf(line)} marks={here.map((item) => item.n)} onComment={onComment} />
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
export function Truncated({ file, loaded, load }: { readonly file: DiffFileData; readonly loaded: boolean; readonly load: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const read = () => {
    setBusy(true);
    setError(null);
    load().catch((failure: unknown) => setError(describeSurface(failure))).finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-3 py-2 text-xs text-muted-foreground">
      <span className="flex-1">{loaded ? 'Even read alone, this file is too large to show in full.' : REASON[file.truncatedReason ?? 'file_too_large']}</span>
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
      {!loaded && <Button size="sm" loading={busy} onClick={read}>Load full file</Button>}
    </div>
  );
}

/** Whether this file's own drafts and composer are unchanged. */
export function sameControls(path: string, prevControls: ThreadControls | null, nextControls: ThreadControls | null): boolean {
  if (prevControls === nextControls) return true;
  if (prevControls === null || nextControls === null) return false;
  const mine = (controls: ThreadControls) => controls.drafts.filter((draft) => draft.path === path);
  const [before, after] = [mine(prevControls), mine(nextControls)];
  const composer = (controls: ThreadControls) => (controls.composer?.path === path ? controls.composer : null);
  return composer(prevControls) === composer(nextControls) && before.length === after.length && before.every((draft, at) => draft === after[at]);
}
