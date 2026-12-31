import { useContext, useEffect, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { PrBadge } from './PrBadge';
import { Button } from './relay/Button';
import { Row } from './relay/Layout';
import { PullContext, type Milestone } from './work-index';

interface Landing { readonly target: string; readonly mode: 'direct' | 'pull_request' }

type LandingRead = { readonly landing: Landing | null; readonly failure: string | null };

/** Where a milestone branch lands and how, read once from the release settings, and only for a milestone with a branch. */
function useLanding(projectId: string): LandingRead {
  const socket = useTransport();
  const [read, setRead] = useState<LandingRead>({ landing: null, failure: null });
  useEffect(() => {
    let live = true;
    socket.call('release.settings', { op: 'get' }, projectId).then(
      ({ settings }) => live && setRead({ landing: { target: settings.targetBranch ?? 'main', mode: settings.milestoneMergeMode ?? 'direct' }, failure: null }),
      (failure: unknown) => live && setRead({ landing: null, failure: messageOf(failure) }),
    );
    return () => void (live = false);
  }, [socket, projectId]);
  return read;
}

/** An unshipped branch can be landed unless its combined request is open; a closed one leaves the branch unlanded. */
function landable(milestone: Milestone): boolean {
  return milestone.status !== 'shipped' && !(milestone.prUrl && milestone.prState === 'open');
}

interface BranchProps {
  readonly projectId: string;
  readonly milestone: Milestone;
  readonly touch?: boolean;
}

/** A successful landing can remove the branch before its result arrives. */
export function MilestoneBranch(props: BranchProps) {
  const { branchName, landingResult } = props.milestone;
  return (
    <>
      {branchName && <BranchActions {...props} />}
      {landingResult && (
        <p className="small max-h-[22dvh] min-w-0 basis-full overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
          <span className="tabular-nums text-muted-foreground">{new Date(landingResult.finishedAt).toLocaleString()} · </span>
          {landingResult.message}
        </p>
      )}
    </>
  );
}

function BranchActions({ projectId, milestone, touch = false }: BranchProps) {
  const socket = useTransport();
  const { landing, failure } = useLanding(projectId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const land = async () => {
    setBusy(true);
    setError(null);
    try {
      const { warning } = await socket.call('release.landMilestone', { milestoneId: milestone.milestoneId }, projectId);
      // The action also keeps the toast visible on phones, which hide a plain one.
      if (warning) socket.pushToast({
        tone: 'warning', title: 'Milestone merged, but not pushed', body: warning,
        action: { label: 'Push settings', run: () => navigate(projectHref(projectId, 'settings', { tab: 'pipeline' })) },
      });
    } catch (refusal) {
      setError(messageOf(refusal));
    }
    setBusy(false);
  };
  const lookup = useContext(PullContext);
  const prUrl = milestone.prUrl ?? null;
  const shown = error ?? failure;
  return (
    <Row gap={2} wrap>
      <code className="truncate rounded-sm bg-secondary px-1.5 py-0.5 text-xs">{milestone.branchName}</code>
      <a href={projectHref(projectId, 'preview')} className="touch-target inline-flex items-center small text-primary hover:underline">Preview</a>
      {prUrl !== null && <PrBadge url={prUrl} number={milestone.prNumber} state={lookup(milestone).state} />}
      {landing !== null && landable(milestone) && (
        <Button size={touch ? 'md' : 'sm'} variant="outline" disabled={busy} onClick={() => void land()}>
          {landing.mode === 'direct' ? `Merge to ${landing.target}` : 'Open combined PR'}
        </Button>
      )}
      {shown !== null && <p role="alert" className="small text-destructive">{shown}</p>}
    </Row>
  );
}
