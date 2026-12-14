import { useCallback, useEffect, useState } from 'react';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { EmptyState } from '../relay/Panel';
import { DiffFile } from './DiffFile';
import { FullScreenDiffModal } from './FullScreenDiffModal';
import { chipLabel, useDrafts, useFullFiles, type Composer, type Diff, type DiffFileData, type Side } from './diff-state';
import { enqueueLeadDiffHandoff } from './lead-handoff';
import type { ThreadControls } from './LineThread';
import { fileId, JumpList, Loading, pickLine, saveComposer, countByPath } from './SliceChangesTab';
import { NO_LOOKS } from './LookClosely';
import { ReviewFooter } from './ReviewFooter';

interface ReleaseDiff {
  readonly diff: Diff | null;
  readonly error: string | null;
  readonly retry: () => void;
}

function useReleaseDiff(projectId: string, releaseId: string): ReleaseDiff {
  const socket = useTransport();
  const [state, setState] = useState<{ diff: Diff | null; error: string | null }>({ diff: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    socket.call('git.diff', { target: 'release', releaseId }, projectId)
      .then((diff) => live && setState({ diff, error: null }), (error: unknown) => live && setState({ diff: null, error: messageOf(error) }));
    return () => void (live = false);
  }, [socket, projectId, releaseId, attempt]);
  const retry = useCallback(() => { setState({ diff: null, error: null }); setAttempt((n) => n + 1); }, []);
  return { ...state, retry };
}

/** The slices a release's files came from, as tags on each file. */
function SliceTags({ file }: { readonly file: DiffFileData }) {
  if (file.slices.length === 0) return null;
  return (
    <ul aria-label={`Slices that changed ${file.path}`} className="flex flex-wrap gap-1">
      {file.slices.map((slice) => <li key={slice.sliceId}><Badge title={slice.title}>{slice.code}</Badge></li>)}
    </ul>
  );
}

/** What Lead Chat will hold if the comments are sent: one chip per comment, nothing sent yet. */
function LeadPreview({ controls }: { readonly controls: ThreadControls }) {
  if (controls.drafts.length === 0) return null;
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      Lead Chat gets:
      {controls.drafts.map((draft) => <Badge key={draft.id} title={draft.text}>{chipLabel(draft)}</Badge>)}
    </p>
  );
}

/** A release's combined diff, read when opened: every file tagged with its slices, commented on line by line, then handed to Lead Chat. */
export function ReleaseDiffDrawer({ projectId, releaseId }: { readonly projectId: string; readonly releaseId: string }) {
  const changes = useReleaseDiff(projectId, releaseId);
  const body = changes.diff === null
    ? (changes.error === null ? <Loading /> : (
      <div role="alert"><EmptyState size="panel" title="Couldn't read the diff" description={changes.error} action={<Button size="sm" onClick={changes.retry}>Try again</Button>} /></div>
    ))
    : changes.diff.files.length === 0
      ? <EmptyState size="panel" title="No changes" description="This release has no file changes to show." />
      : <Drawer projectId={projectId} releaseId={releaseId} diff={changes.diff} />;
  return <div className="min-w-0 flex-1 w-full">{body}</div>;
}

function Drawer({ projectId, releaseId, diff }: { readonly projectId: string; readonly releaseId: string; readonly diff: Diff }) {
  const socket = useTransport();
  const store = useDrafts(`release:${releaseId}`);
  const { drafts, clear } = store;
  const [composer, setComposer] = useState<Composer | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set());
  const onViewed = useCallback((path: string, on: boolean) => setViewed((now) => {
    const next = new Set(now);
    if (on) next.add(path); else next.delete(path);
    return next;
  }), []);
  const full = useFullFiles(diff);
  const load = useCallback(async (path: string): Promise<DiffFileData> => {
    const file = (await socket.call('git.diff', { target: 'release', releaseId, path }, projectId)).files[0];
    if (file === undefined) throw new Error('The file is no longer in the diff.');
    return file;
  }, [socket, releaseId, projectId]);
  const controls: ThreadControls = {
    drafts, composer, onCancel: () => setComposer(null),
    onChange: (text) => setComposer((now) => (now === null ? null : { ...now, text })),
    onSubmit: () => { if (saveComposer(composer, store)) setComposer(null); },
    onEdit: (draft) => setComposer({ path: draft.path, side: draft.side, from: draft.from, to: draft.to, editId: draft.id, text: draft.text }),
    onDelete: (draft) => store.remove(draft.id),
  };
  const onLine = useCallback((path: string, side: Side, n: number) => setComposer((now) => pickLine(now, path, side, n)), []);
  const footer = (
    <ReviewFooter review="lead" count={drafts.length} composing={composer !== null} busy={false} flush
      onDiscard={clear} onSendToLead={() => { enqueueLeadDiffHandoff(projectId, drafts); clear(); }} />
  );
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {diff.truncatedFiles && <p className="text-xs text-muted-foreground">{`Showing ${diff.files.length} of ${diff.totalFiles} files.`}</p>}
      {diff.slices.length > 0 && (
        <ul aria-label="Slices in this release" className="flex flex-wrap gap-1">
          {diff.slices.map((slice) => <li key={slice.sliceId}><Badge title={slice.title}>{`${slice.code} ${slice.title}`}</Badge></li>)}
        </ul>
      )}
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1"><JumpList diff={diff} comments={countByPath(drafts)} prefix={releaseId} /></div>
        <Button icon="maximize-2" onClick={() => setExpanded(true)}>Expand</Button>
      </div>
      {/* one diff tree at a time: the full-screen modal shows its own */}
      {!expanded && full.files.map((file, at) => (
        <div key={file.path} className="flex min-w-0 flex-col gap-1">
          <SliceTags file={file} />
          <DiffFile id={fileId(at, releaseId)} file={file} loaded={full.loaded.has(file.path)} onLoaded={full.onLoaded} controls={controls} onLine={onLine} load={load} viewed={viewed.has(file.path)} onViewed={onViewed} />
        </div>
      ))}
      <LeadPreview controls={controls} />
      {!expanded && <div className="-mx-4 -mb-3 border-t border-border">{footer}</div>}
      <FullScreenDiffModal open={expanded} onClose={() => setExpanded(false)} diff={diff} full={full} controls={controls} onLine={onLine} load={load} looks={NO_LOOKS} looking={false} onLooking={() => undefined}
        viewed={viewed} onViewed={onViewed} footer={footer} />
    </div>
  );
}
