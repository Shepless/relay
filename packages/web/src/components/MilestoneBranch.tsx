import { useEffect, useState } from 'react';
import { projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { PrBadge } from './PrBadge';
import { Button } from './relay/Button';
import { Row } from './relay/Layout';
import type { Milestone } from './WorkBoard';

interface Landing { readonly target: string; readonly mode: 'direct' | 'pull_request' }

/** Where a milestone branch lands and how, read once from the release settings. */
function useLanding(projectId: string): Landing | null {
  const socket = useTransport();
  const [landing, setLanding] = useState<Landing | null>(null);
  useEffect(() => {
    let live = true;
    socket.call('release.settings', { op: 'get' }, projectId).then(
      ({ settings }) => live && setLanding({ target: settings.targetBranch ?? 'main', mode: settings.milestoneMergeMode ?? 'direct' }),
      () => undefined,
    );
    return () => void (live = false);
  }, [socket, projectId]);
  return landing;
}

/**
 * A milestone-branch delivery's own branch: its name, a link to the Preview, and either the combined pull request once
 * one is open or the action that lands the branch (merging it, or opening that request). Nothing for a milestone with
 * no branch. A refused landing shows its reason beside the action.
 */
export function MilestoneBranch({ projectId, milestone, touch = false }: { readonly projectId: string; readonly milestone: Milestone; readonly touch?: boolean }) {
  const socket = useTransport();
  const landing = useLanding(projectId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (milestone.branchName === null || milestone.branchName === undefined) return null;
  const land = async () => {
    setBusy(true);
    setError(null);
    await socket.call('release.landMilestone', { milestoneId: milestone.milestoneId }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  const prUrl = milestone.prUrl ?? null;
  return (
    <Row gap={2} wrap>
      <code className="truncate rounded-sm bg-secondary px-1.5 py-0.5 text-xs">{milestone.branchName}</code>
      <a href={projectHref(projectId, 'preview')} className="small text-primary hover:underline">Preview</a>
      {prUrl !== null ? <PrBadge url={prUrl} number={milestone.prNumber} state={milestone.prState} />
        : landing !== null && milestone.status !== 'shipped' && (
          <Button size={touch ? 'touch' : 'sm'} variant="outline" disabled={busy} onClick={() => void land()}>
            {landing.mode === 'direct' ? `Merge to ${landing.target}` : 'Open combined PR'}
          </Button>
        )}
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
    </Row>
  );
}
