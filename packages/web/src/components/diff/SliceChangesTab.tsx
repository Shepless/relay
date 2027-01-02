import type { RenderedSurface, MilestoneId, SliceAttachment, SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { ChangedFilesList } from './ChangedFilesList';
import { SourceDiffSheet, useLoadFullFile, type DiffRef } from './SourceDiffSheet';
import { extend, formatDrafts, useDrafts, useFullFiles, useViewed, type Composer, type Diff, type DiffFileData, type Drafts, type Side } from './diff-state';
import type { ThreadControls } from './LineThread';
import { enqueueLeadDiffHandoff } from './lead-handoff';
import { LookClosely, NO_LOOKS, type Focus, type LookItem } from './LookClosely';
import { PreviewSliceButton, QaProofStrip } from './QaProofStrip';
import { ReviewFooter, type ReviewMode } from './ReviewFooter';
import { ExitPresence } from '../../ui/presence';

/** The shared diff also supplies the live worktree for Overview. */
export interface SliceDiff {
  readonly diff: Diff | null;
  readonly error: RenderedSurface | null;
  readonly retry: () => void;
}

/** The diffs a Changes tab reviews: a slice's, a release's or a whole milestone's. */
type ChangesRef = Extract<DiffRef, { target: 'slice' | 'release' | 'milestone' }>;

/** Reads `ref`'s diff: a release's at once (it never moves), a slice's once `moved` arrives and again whenever it changes. */
function useTargetDiff(projectId: string, ref: ChangesRef, moved: string | null): SliceDiff {
  const socket = useTransport();
  const [state, setState] = useState<{ diff: Diff | null; error: RenderedSurface | null }>({ diff: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (ref.target === 'slice' && moved === null) return undefined;
    let live = true;
    socket.call('git.diff', ref, projectId)
      .then((diff) => live && setState({ diff, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: describeSurface(error) })));
    return () => void (live = false);
  }, [socket, projectId, ref, moved, attempt]);
  const retry = useCallback(() => { setState((now) => ({ ...now, error: null })); setAttempt((n) => n + 1); }, []);
  return { ...state, retry };
}

const useSliceRef = (sliceId: SliceId): ChangesRef => useMemo(() => ({ target: 'slice', sliceId }), [sliceId]);

/** The slice's diff, read once the slice view arrives (`moved`) and again whenever it moves; a failed re-read keeps the diff already shown. */
export const useSliceDiff = (projectId: string, sliceId: SliceId, moved: string | null): SliceDiff =>
  useTargetDiff(projectId, useSliceRef(sliceId), moved);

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

type ChangesViewProps = Omit<SliceChangesTabProps, 'sliceId'> & { readonly diffRef: ChangesRef };

const NO_REVIEW = async () => false;

/** A release's combined diff, fetched when mounted inside the Changes tab. */
export function ReleaseChangesTab({ projectId, releaseId }: { readonly projectId: string; readonly releaseId: string }) {
  const diffRef = useMemo<ChangesRef>(() => ({ target: 'release', releaseId }), [releaseId]);
  const changes = useTargetDiff(projectId, diffRef, null);
  return <ChangesView projectId={projectId} diffRef={diffRef} changes={changes}
    review="lead" busy={false} looks={NO_LOOKS} attachments={undefined} onReview={NO_REVIEW} />;
}

/** A whole milestone's diff, for one not yet in a release. */
export function MilestoneChangesTab({ projectId, milestoneId }: { readonly projectId: string; readonly milestoneId: MilestoneId }) {
  const diffRef = useMemo<ChangesRef>(() => ({ target: 'milestone', milestoneId }), [milestoneId]);
  const changes = useTargetDiff(projectId, diffRef, null);
  return <ChangesView projectId={projectId} diffRef={diffRef} changes={changes}
    review="lead" busy={false} looks={NO_LOOKS} attachments={undefined} onReview={NO_REVIEW} />;
}

export function SliceChangesTab({ sliceId, ...props }: SliceChangesTabProps) {
  const diffRef = useSliceRef(sliceId);
  return <ChangesView {...props} diffRef={diffRef} />;
}

function ChangesView({ changes, ...rest }: ChangesViewProps) {
  if (changes.diff === null) {
    return changes.error === null ? <Loading /> : (
      <OwnerSurface variant="inline" prefix="Couldn't read the diff" surface={changes.error} onRetry={changes.retry} />
    );
  }
  return (
    <>
      {changes.error !== null && (
        <OwnerSurface variant="inline" prefix="Couldn't refresh the diff" surface={changes.error} onRetry={changes.retry} />
      )}
      {changes.diff.files.length === 0 ? <NoChanges target={rest.diffRef.target} /> : <Changes {...rest} diff={changes.diff} />}
    </>
  );
}

const NoChanges = ({ target }: { readonly target: ChangesRef['target'] }) => target !== 'slice'
  ? <EmptyState size="panel" title="No changes" description={`This ${target} has no file changes to show.`} />
  : <EmptyState size="panel" title="No changes yet" description="The builder hasn't committed on this slice's branch. Changes show here after its first commit." />;

const Loading = () => (
  <div aria-busy="true" className="flex flex-col gap-2">
    <span className="text-xs text-muted-foreground">Reading the diff…</span>
    {['w-2/5', 'w-full', 'w-5/6', 'w-2/3', 'w-11/12'].map((width) => <Skeleton key={width} className={`h-3 ${width}`} />)}
  </div>
);

const pickLine = (now: Composer | null, path: string, side: Side, n: number): Composer =>
  now === null ? { path, side, from: n, to: n, text: '' } : { ...now, ...extend(now, path, side, n) };

function saveComposer(composer: Composer | null, store: Pick<Drafts, 'add' | 'edit'>): boolean {
  const trimmed = composer?.text.trim() ?? '';
  if (composer === null || trimmed === '') return false;
  if (composer.editId === undefined) store.add(composer, trimmed);
  else store.edit(composer.editId, composer, trimmed);
  return true;
}

function Changes({ projectId, diffRef, diff, review, busy, looks, attachments, onReview }: Omit<ChangesViewProps, 'changes'> & { readonly diff: Diff }) {
  const socket = useTransport();
  // slice drafts keep their bare-id key so drafts already saved for a slice still load
  const store = useDrafts(diffRef.target === 'slice' ? diffRef.sliceId : diffRef.target === 'release' ? `release:${diffRef.releaseId}` : `milestone:${diffRef.milestoneId}`);
  const { drafts, clear } = store;
  const [composer, setComposer] = useState<Composer | null>(null);
  const [looking, setLooking] = useState(true);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [selected, select] = useState<string>();
  const loadFullFile = useLoadFullFile(projectId, diffRef);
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
  const { viewed, onViewed } = useViewed(diff);
  const open = useCallback((path: string) => { onViewed(path); select(path); }, [onViewed]);
  const load = useCallback(async (path: string, startLine?: number): Promise<DiffFileData> => {
    const file = (await socket.call('git.diff', { ...diffRef, path, ...(startLine === undefined ? {} : { startLine }) }, projectId)).files[0];
    if (file === undefined) throw new Error('The file is no longer in the diff.');
    return file;
  }, [socket, diffRef, projectId]);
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
    <ReviewFooter review={review} count={drafts.length} composing={composer !== null} busy={busy}
      unviewed={diff.files.filter((file) => !viewed.has(file.path)).length}
      onRequest={() => void send(false, formatDrafts(drafts))} onApprove={() => void send(true, '')}
      onDiscard={clear} onSendToLead={() => { enqueueLeadDiffHandoff(projectId, drafts); clear(); }} />
  );
  return (
    <>
      {diff.worktree !== null && <div className="flex justify-end"><PreviewSliceButton projectId={projectId} worktree={diff.worktree} /></div>}
      <QaProofStrip projectId={projectId} attachments={attachments} />
      <LookClosely items={looks} open={looking} onToggle={() => setLooking((now) => !now)} onJump={(item) => setFocus({ path: item.file, line: item.line })} />
      <ChangedFilesList files={full.files} onOpen={open} onViewed={onViewed} focus={focus}
        review={{ full, load, controls, onLine, looks: looking ? looks : NO_LOOKS }} />
      <ExitPresence value={selected || null}>{(path) => <SourceDiffSheet key={path} path={path} loadFullFile={loadFullFile}
        projectId={null} onClose={() => select(undefined)} />}</ExitPresence>
      {footer}
    </>
  );
}
