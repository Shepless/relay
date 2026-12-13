import { useEffect, useRef, useState } from 'react';
import { messageOf } from '../../transport/error';
import { Button } from '../relay/Button';
import { Checkbox } from '../relay/Form';
import { EmptyState } from '../relay/Panel';
import { DiffRow } from './DiffRow';
import { covers, lineAnchor, type DiffFileData, type Side } from './diff-state';
import { LineThread, ReviewerCallout, type ThreadControls } from './LineThread';
import type { Focus, LookItem } from './LookClosely';

/** `+58 −21`, in the diff's own colours. */
export const DiffStat = ({ additions, deletions }: { readonly additions: number; readonly deletions: number }) => (
  <span className="inline-flex gap-1.5 font-mono text-xs tabular-nums">
    <span className="text-success">{`+${additions}`}</span><span className="text-destructive">{`−${deletions}`}</span>
  </span>
);

interface DiffFileProps {
  /** The element id the file jump list scrolls to. */
  readonly id: string;
  readonly file: DiffFileData;
  /** Comments and the composer; null where nothing can be commented on. */
  readonly controls: ThreadControls | null;
  readonly onLine: (path: string, side: Side, n: number) => void;
  /** Reads this one file alone, within the larger single-file bounds. */
  readonly load: (path: string) => Promise<DiffFileData>;
  /** The reviewer's callouts shown on this file's lines. */
  readonly looks?: readonly LookItem[];
  /** The jump asked for: unfolds this file if it is the target and scrolls to its line. */
  readonly focus?: Focus | null;
}

/** The element id of a line a reviewer callout points at. */
export const lineId = (fileId: string, line: number | null | undefined): string => `${fileId}-L${line}`;

const REASON = { file_too_large: 'This file is too large to show in the overview.', diff_budget_exceeded: 'The overview ran out of room before this file.' } as const;

function Hunks({ id, file, controls, onLine, looks = [] }: Pick<DiffFileProps, 'id' | 'file' | 'controls' | 'onLine' | 'looks'>) {
  const { path } = file;
  const marked = (side: Side, n: number) => controls !== null && (controls.composer !== null && covers(controls.composer, path, side, n) || controls.drafts.some((draft) => covers(draft, path, side, n)));
  const endsHere = (side: Side, n: number) => ({
    drafts: controls?.drafts.filter((draft) => draft.path === path && draft.side === side && draft.to === n && draft.id !== controls.composer?.editId) ?? [],
    composer: controls?.composer != null && controls.composer.path === path && controls.composer.side === side && controls.composer.to === n ? controls.composer : null,
  });
  return (
    <div className="overflow-x-auto">
      {file.hunks.map((hunk) => (
        <div key={hunk.header + hunk.newStart + hunk.oldStart}>
          <div className="min-w-max bg-secondary px-3 font-mono text-[11px] leading-5 text-muted-foreground">{hunk.header}</div>
          {hunk.lines.map((line, at) => {
            const anchor = lineAnchor(line);
            const thread = anchor === null ? null : endsHere(anchor.side, anchor.n);
            const here = line.newLine === null ? [] : looks.filter((item) => item.file === path && item.line === line.newLine);
            return (
              <div key={at} id={here.length > 0 ? lineId(id, line.newLine) : undefined}>
                <DiffRow line={line} selected={anchor !== null && marked(anchor.side, anchor.n)} marks={here.map((item) => item.n)}
                  onComment={controls === null ? undefined : (side, n) => onLine(path, side, n)} />
                {here.map((item) => <ReviewerCallout key={item.n} item={item} />)}
                {controls !== null && thread !== null && (thread.drafts.length > 0 || thread.composer !== null) && <LineThread controls={controls} drafts={thread.drafts} composer={thread.composer} />}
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
    <div className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
      <span className="flex-1">{loaded ? 'Even read alone, this file is too large to show in full.' : REASON[file.truncatedReason ?? 'file_too_large']}</span>
      {error !== null && <span role="alert" className="text-destructive">{error}</span>}
      {!loaded && <Button size="sm" loading={busy} onClick={read}>Load full file</Button>}
    </div>
  );
}

/** One changed file: its path, stats and Viewed box, then its unified diff (collapsed once Viewed). */
export function DiffFile({ id, file: listed, controls, onLine, load, looks = [], focus = null }: DiffFileProps) {
  const [full, setFull] = useState<{ readonly basis: DiffFileData; readonly data: DiffFileData } | null>(null);
  const [viewed, setViewed] = useState(false);
  const expanded = full?.basis === listed ? full.data : null;
  const file = expanded ?? listed;
  const handled = useRef<Focus | null>(null);
  // a jump into a folded file unfolds it first; the scroll runs on the render that shows the lines
  useEffect(() => {
    if (focus === null || focus.path !== listed.path || handled.current === focus) return;
    if (viewed) { setViewed(false); return; }
    handled.current = focus;
    (document.getElementById(lineId(id, focus.line)) ?? document.getElementById(id))?.scrollIntoView({ block: 'center' });
  }, [focus, viewed, listed.path, id]);
  return (
    <section id={id} aria-label={file.path} className="shrink-0 overflow-hidden rounded-lg border border-border bg-card">
      <header className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
        <span className="min-w-0 flex-1 font-mono text-xs break-all">{file.oldPath === null ? file.path : `${file.oldPath} → ${file.path}`}</span>
        <DiffStat additions={file.additions} deletions={file.deletions} />
        <Checkbox checked={viewed} onCheckedChange={setViewed}>Viewed</Checkbox>
      </header>
      {!viewed && (
        <div className="border-t border-border">
          {file.binary ? <EmptyState size="inline" description="Binary file, not shown." /> : <Hunks id={id} file={file} controls={controls} onLine={onLine} looks={looks} />}
          {file.truncated && <Truncated file={file} loaded={expanded !== null} load={async () => setFull({ basis: listed, data: await load(file.path) })} />}
        </div>
      )}
    </section>
  );
}
