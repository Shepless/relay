import type { SliceAttachment, SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { ChangedFilesList } from './ChangedFilesList';
import { SourceDiffSheet, useLoadFullFile } from './SourceDiffSheet';
import { extend, formatDrafts, useDrafts, useFullFiles, type Composer, type Diff, type DiffFileData, type Drafts, type Side } from './diff-state';
import type { ThreadControls } from './LineThread';
import { enqueueLeadDiffHandoff } from './lead-handoff';
import { LookClosely, NO_LOOKS, type Focus, type LookItem } from './LookClosely';
import { PreviewSliceButton, QaProofStrip } from './QaProofStrip';
import { ReviewFooter, type ReviewMode } from './ReviewFooter';

/** The shared diff also supplies the live worktree for Overview. */
export interface SliceDiff {
  readonly diff: Diff | null;
  readonly error: string | null;
  readonly retry: () => void;
}

function useTargetDiff(projectId: string, sliceId: SliceId | null, releaseId: string | undefined, moved: string | null): SliceDiff {
  const socket = useTransport();
  const [state, setState] = useState<{ diff: Diff | null; error: string | null }>({ diff: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (releaseId === undefined && moved === null) return undefined;
    let live = true;
    const req = releaseId !== undefined ? { target: 'release' as const, releaseId } : { target: 'slice' as const, sliceId: sliceId! };
    socket.call('git.diff', req, projectId)
      .then((diff) => live && setState({ diff, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: messageOf(error) })));
    return () => void (live = false);
  }, [socket, projectId, sliceId, releaseId, moved, attempt]);
  const retry = useCallback(() => { setState({ diff: null, error: null }); setAttempt((n) => n + 1); }, []);
  return { ...state, retry };
}

/** The slice's diff, read once the slice view arrives (`moved`) and again whenever it moves; a failed re-read keeps the diff already shown. */
export const useSliceDiff = (projectId: string, sliceId: SliceId, moved: string | null): SliceDiff =>
  useTargetDiff(projectId, sliceId, undefined, moved);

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

type ChangesViewProps = Omit<SliceChangesTabProps, 'sliceId'> & {
  readonly sliceId: SliceId | null;
  readonly releaseId?: string;
};

const NO_REVIEW = async () => false;

/** A release's combined diff, fetched lazily when mounted inside the Changes tab. */
export function ReleaseChangesTab({ projectId, releaseId }: { readonly projectId: string; readonly releaseId: string }) {
  const changes = useTargetDiff(projectId, null, releaseId, null);
  return <ChangesView projectId={projectId} sliceId={null} releaseId={releaseId} changes={changes}
    review="lead" busy={false} looks={NO_LOOKS} attachments={undefined} onReview={NO_REVIEW} />;
}

export function SliceChangesTab(props: SliceChangesTabProps) {
  return <ChangesView {...props} />;
}

function ChangesView({ changes, ...rest }: ChangesViewProps) {
  if (changes.diff === null) {
    return changes.error === null ? <Loading /> : (
      <div role="alert"><EmptyState size="panel" title="Couldn't read the diff" description={changes.error} action={<Button size="sm" onClick={changes.retry}>Try again</Button>} /></div>
    );
  }
  if (changes.diff.files.length === 0) {
    return rest.releaseId !== undefined
      ? <EmptyState size="panel" title="No changes" description="This release has no file changes to show." />
      : <EmptyState size="panel" title="No changes yet" description="The builder hasn't committed on this slice's branch. Changes show here after its first commit." />;
  }
  return <Changes {...rest} diff={changes.diff} />;
}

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

function Changes({ projectId, sliceId, releaseId, diff, review, busy, looks, attachments, onReview }: Omit<ChangesViewProps, 'changes'> & { readonly diff: Diff }) {
  const socket = useTransport();
  const store = useDrafts(releaseId !== undefined ? `release:${releaseId}` : (sliceId ?? ''));
  const { drafts, clear } = store;
  const [composer, setComposer] = useState<Composer | null>(null);
  const [looking, setLooking] = useState(true);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [selected, select] = useState<string>();
  const loadFullFile = useLoadFullFile(projectId, sliceId, releaseId);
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
  const load = useCallback(async (path: string): Promise<DiffFileData> => {
    const ref = releaseId !== undefined ? { target: 'release' as const, releaseId } : { target: 'slice' as const, sliceId: sliceId! };
    const file = (await socket.call('git.diff', { ...ref, path }, projectId)).files[0];
    if (file === undefined) throw new Error('The file is no longer in the diff.');
    return file;
  }, [socket, sliceId, releaseId, projectId]);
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
      onRequest={() => void send(false, formatDrafts(drafts))} onApprove={() => void send(true, '')}
      onDiscard={clear} onSendToLead={() => { enqueueLeadDiffHandoff(projectId, drafts); clear(); }} />
  );
  return (
    <>
      {diff.truncatedFiles && <p className="text-xs text-muted-foreground">{`Showing ${diff.files.length} of ${diff.totalFiles} files.`}</p>}
      {diff.worktree !== null && <div className="flex justify-end"><PreviewSliceButton projectId={projectId} worktree={diff.worktree} /></div>}
      <QaProofStrip projectId={projectId} attachments={attachments} />
      <LookClosely items={looks} open={looking} onToggle={() => setLooking((now) => !now)} onJump={(item) => setFocus({ path: item.file, line: item.line })} />
      <ChangedFilesList files={full.files} onOpen={select} focus={focus}
        review={{ full, load, controls, onLine, looks: looking ? looks : NO_LOOKS }} />
      {selected && <SourceDiffSheet key={selected} path={selected} loadFullFile={loadFullFile}
        projectId={null} onClose={() => select(undefined)} />}
      {footer}
    </>
  );
}
