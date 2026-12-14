import type { SliceAttachment, SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { DiffFile, DiffStat } from './DiffFile';
import { FullScreenDiffModal } from './FullScreenDiffModal';
import { diffTotals, extend, formatDrafts, useDrafts, useFullFiles, type Composer, type Diff, type DiffFileData, type Draft, type Drafts, type Side } from './diff-state';
import type { ThreadControls } from './LineThread';
import { enqueueLeadDiffHandoff } from './lead-handoff';
import { LookClosely, NO_LOOKS, type Focus, type LookItem } from './LookClosely';
import { PreviewSliceButton, QaProofStrip } from './QaProofStrip';
import { ReviewFooter, type ReviewMode } from './ReviewFooter';

/** A slice's diff as the tab and its tab-row count both read it. */
export interface SliceDiff {
  readonly diff: Diff | null;
  readonly error: string | null;
  readonly retry: () => void;
}

/** The slice's diff, read once the slice view arrives (`moved`) and again whenever it moves; a failed re-read keeps the diff already shown. */
export function useSliceDiff(projectId: string, sliceId: SliceId, moved: string | null): SliceDiff {
  const socket = useTransport();
  const [state, setState] = useState<{ diff: Diff | null; error: string | null }>({ diff: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (moved === null) return undefined;
    let live = true;
    socket.call('git.diff', { target: 'slice', sliceId }, projectId)
      .then((diff) => live && setState({ diff, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: messageOf(error) })));
    return () => void (live = false);
  }, [socket, projectId, sliceId, moved, attempt]);
  const retry = useCallback(() => { setState({ diff: null, error: null }); setAttempt((n) => n + 1); }, []);
  return { ...state, retry };
}

/** The tab row's count: files and lines changed, the file count dropped where the row is short. */
export function DiffCount({ diff, short }: { readonly diff: Diff; readonly short: boolean }) {
  return <>{!short && `${diffTotals(diff)} · `}<DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} /></>;
}

interface SliceChangesTabProps {
  readonly projectId: string;
  readonly sliceId: SliceId;
  readonly changes: SliceDiff;
  /** What the slice is held for when the owner can answer it from here, `lead` once it is finished; null leaves the diff read-only. */
  readonly review: ReviewMode | null;
  readonly busy: boolean;
  /** The reviewer's numbered callouts; none leaves the strip out. */
  readonly looks: readonly LookItem[];
  /** The slice's records, whose screenshots show as Visual QA proof. */
  readonly attachments: readonly SliceAttachment[] | undefined;
  /** Answers the hold: approve it, or send `note` (the drafts) back; resolves true when accepted. */
  readonly onReview: (approve: boolean, note: string) => Promise<boolean>;
}

export function SliceChangesTab({ changes, ...rest }: SliceChangesTabProps) {
  if (changes.diff === null) {
    return changes.error === null ? <Loading /> : (
      <div role="alert"><EmptyState size="panel" title="Couldn't read the diff" description={changes.error} action={<Button size="sm" onClick={changes.retry}>Try again</Button>} /></div>
    );
  }
  if (changes.diff.files.length === 0) return <EmptyState size="panel" title="No changes yet" description="The builder hasn't committed on this slice's branch. Changes show here after its first commit." />;
  return <Changes {...rest} diff={changes.diff} />;
}

export const Loading = () => (
  <div aria-busy="true" className="flex flex-col gap-2">
    <span className="text-xs text-muted-foreground">Reading the diff…</span>
    {['w-2/5', 'w-full', 'w-5/6', 'w-2/3', 'w-11/12'].map((width) => <Skeleton key={width} className={`h-3 ${width}`} />)}
  </div>
);

/** The files jumped to from a compact list that stays closed until wanted. */
export function JumpList({ diff, comments, prefix }: { readonly diff: Diff; readonly comments: ReadonlyMap<string, number>; readonly prefix?: string }) {
  const total = [...comments.values()].reduce((sum, n) => sum + n, 0);
  return (
    <details className="rounded-md border border-border/60 px-3 py-1.5 [&[open]>summary]:mb-1.5">
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-xs select-none max-md:min-h-11">
        <b>{diffTotals(diff)}</b><DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />
        {total > 0 && <span className="text-muted-foreground">{`· ${total} ${total === 1 ? 'comment' : 'comments'}`}</span>}
      </summary>
      <ul className="flex flex-col">
        {diff.files.map((file, at) => (
          <li key={file.path}>
            <button type="button" className="flex w-full cursor-pointer items-center gap-2 py-1 text-left text-xs hover:text-primary max-md:min-h-11" onClick={() => document.getElementById(fileId(at, prefix))?.scrollIntoView({ block: 'start' })}>
              <span className="min-w-0 flex-1 font-mono break-all">{file.path}</span>
              {(comments.get(file.path) ?? 0) > 0 && <span className="text-primary">{`● ${comments.get(file.path)}`}</span>}
              <DiffStat additions={file.additions} deletions={file.deletions} />
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

export const fileId = (at: number, prefix?: string): string => (prefix === undefined ? `changes-file-${at}` : `changes-file-${prefix}-${at}`);

export const countByPath = (drafts: readonly Draft[]): ReadonlyMap<string, number> =>
  drafts.reduce((counts, draft) => counts.set(draft.path, (counts.get(draft.path) ?? 0) + 1), new Map<string, number>());

export const pickLine = (now: Composer | null, path: string, side: Side, n: number): Composer =>
  now === null ? { path, side, from: n, to: n, text: '' } : { ...now, ...extend(now, path, side, n) };

export function saveComposer(composer: Composer | null, store: Pick<Drafts, 'add' | 'edit'>): boolean {
  const trimmed = composer?.text.trim() ?? '';
  if (composer === null || trimmed === '') return false;
  if (composer.editId === undefined) store.add(composer, trimmed);
  else store.edit(composer.editId, composer, trimmed);
  return true;
}

function Changes({ projectId, sliceId, diff, review, busy, looks, attachments, onReview }: Omit<SliceChangesTabProps, 'changes'> & { readonly diff: Diff }) {
  const socket = useTransport();
  const store = useDrafts(sliceId);
  const { drafts, clear } = store;
  const [composer, setComposer] = useState<Composer | null>(null);
  const [looking, setLooking] = useState(true);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [expanded, setExpanded] = useState(false);
  // every file starts folded; the paths opened by the owner (or a jump) are kept here
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const onFold = useCallback((path: string, folded: boolean) => setOpen((now) => {
    const next = new Set(now);
    if (folded) next.delete(path); else next.add(path);
    return next;
  }), []);
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set());
  const onViewed = useCallback((path: string, on: boolean) => setViewed((now) => {
    const next = new Set(now);
    if (on) next.add(path); else next.delete(path);
    return next;
  }), []);
  const onCancel = useCallback(() => setComposer(null), []);
  // once a hold the owner was answering ends (answered, or stopped), what was written for it is stale
  const answering = review !== null && review !== 'lead';
  const held = useRef(answering);
  useEffect(() => {
    if (!answering && held.current) {
      clear();
      setComposer(null);
    }
    held.current = answering;
  }, [answering, clear]);
  const full = useFullFiles(diff);
  const allOpen = full.files.every((file) => open.has(file.path));
  const load = useCallback(async (path: string): Promise<DiffFileData> => {
    const file = (await socket.call('git.diff', { target: 'slice', sliceId, path }, projectId)).files[0];
    if (file === undefined) throw new Error('The file is no longer in the diff.');
    return file;
  }, [socket, sliceId, projectId]);
  const send = async (approve: boolean, note: string) => {
    if (await onReview(approve, note)) clear();
  };
  const controls: ThreadControls | null = review === null ? null : {
    drafts, composer, onCancel,
    onChange: (text) => setComposer((now) => (now === null ? null : { ...now, text })),
    onSubmit: () => { if (saveComposer(composer, store)) setComposer(null); },
    onEdit: (draft) => setComposer({ path: draft.path, side: draft.side, from: draft.from, to: draft.to, editId: draft.id, text: draft.text }),
    onDelete: (draft) => store.remove(draft.id),
  };
  const onLine = useCallback((path: string, side: Side, n: number) => setComposer((now) => pickLine(now, path, side, n)), []);
  const footer = review === null ? null : (
    <ReviewFooter review={review} count={drafts.length} composing={composer !== null} busy={busy} flush={expanded}
      onRequest={() => void send(false, formatDrafts(drafts))} onApprove={() => void send(true, '')}
      onDiscard={clear} onSendToLead={() => { enqueueLeadDiffHandoff(projectId, drafts); clear(); }} />
  );
  return (
    <>
      {diff.truncatedFiles && <p className="text-xs text-muted-foreground">{`Showing ${diff.files.length} of ${diff.totalFiles} files.`}</p>}
      {diff.worktree !== null && <div className="flex justify-end"><PreviewSliceButton projectId={projectId} worktree={diff.worktree} /></div>}
      <QaProofStrip projectId={projectId} attachments={attachments} />
      <LookClosely items={looks} open={looking} onToggle={() => setLooking((now) => !now)} onJump={(item) => setFocus({ path: item.file, line: item.line })} />
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 max-md:basis-full"><JumpList diff={diff} comments={countByPath(drafts)} /></div>
        <Button onClick={() => setOpen(allOpen ? new Set() : new Set(full.files.map((file) => file.path)))}>{allOpen ? 'Collapse all' : 'Expand all'}</Button>
        {/* the inline files unmount and forget which jump they handled, so a kept focus would re-fire on return */}
        <Button icon="maximize-2" onClick={() => { setFocus(null); setExpanded(true); }}>Full screen</Button>
      </div>
      {/* one diff tree at a time: the full-screen modal shows its own, so no second set of rows, comment boxes or key handlers */}
      {!expanded && full.files.map((file, at) => (
        <DiffFile key={file.path} id={fileId(at)} file={file} loaded={full.loaded.has(file.path)} onLoaded={full.onLoaded} controls={controls} onLine={onLine} load={load}
          looks={looking ? looks : NO_LOOKS} focus={focus} viewed={viewed.has(file.path)} onViewed={onViewed} folded={!open.has(file.path)} onFold={onFold} />
      ))}
      {!expanded && footer}
      <FullScreenDiffModal open={expanded} onClose={() => setExpanded(false)} diff={diff} full={full} controls={controls} onLine={onLine} load={load} looks={looks} looking={looking} onLooking={setLooking}
        viewed={viewed} onViewed={onViewed} footer={footer} />
    </>
  );
}
