import { useEffect, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { PrBadge } from './PrBadge';
import { Button } from './relay/Button';
import { Row } from './relay/Layout';
import type { Milestone } from './work-index';

interface Landing { readonly target: string; readonly mode: 'direct' | 'pull_request' }

type LandingRead = { readonly landing: Landing | null; readonly failure: string | null };

/** Where a milestone branch lands and how, read once from the release settings, and only for a milestone with a branch. */
function useLanding(projectId: string, enabled: boolean): LandingRead {
  const socket = useTransport();
  const [read, setRead] = useState<LandingRead>({ landing: null, failure: null });
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    socket.call('release.settings', { op: 'get' }, projectId).then(
      ({ settings }) => live && setRead({ landing: { target: settings.targetBranch ?? 'main', mode: settings.milestoneMergeMode ?? 'direct' }, failure: null }),
      (failure: unknown) => live && setRead({ landing: null, failure: messageOf(failure) }),
    );
    return () => void (live = false);
  }, [socket, projectId, enabled]);
  return read;
}

/** An unshipped branch can be landed unless its combined request is open; a closed one leaves the branch unlanded. */
function landable(milestone: Milestone): boolean {
  return milestone.status !== 'shipped' && !(milestone.prUrl && milestone.prState === 'open');
}

/**
 * A milestone-branch delivery's own branch: its name, a link to the Preview, and either the combined pull request once
 * one exists and the action that lands the branch (merging it, or opening that request) unless that request is open.
 * Nothing for a milestone with no branch. A refused landing or an unreadable setting shows its reason inline; a landing
 * that could not be pushed is a toast, as landing clears the branch and takes this row away.
 */
export function MilestoneBranch({ projectId, milestone, touch = false }: { readonly projectId: string; readonly milestone: Milestone; readonly touch?: boolean }) {
  const socket = useTransport();
  const hasBranch = milestone.branchName !== null && milestone.branchName !== undefined;
  const { landing, failure } = useLanding(projectId, hasBranch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!hasBranch) return null;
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
  const prUrl = milestone.prUrl ?? null;
  const shown = error ?? failure;
  return (
    <Row gap={2} wrap>
      <code className="truncate rounded-sm bg-secondary px-1.5 py-0.5 text-xs">{milestone.branchName}</code>
      <a href={projectHref(projectId, 'preview')} className="touch-target inline-flex items-center small text-primary hover:underline">Preview</a>
      {prUrl !== null && <PrBadge url={prUrl} number={milestone.prNumber} state={milestone.prState} />}
      {landing !== null && landable(milestone) && (
        <Button size={touch ? 'md' : 'sm'} variant="outline" disabled={busy} onClick={() => void land()}>
          {landing.mode === 'direct' ? `Merge to ${landing.target}` : 'Open combined PR'}
        </Button>
      )}
      {shown !== null && <p role="alert" className="small text-destructive">{shown}</p>}
    </Row>
  );
}
