import type { RenderedSurface } from '@relay-v3/contract';
import { AuditRecovery, recoveryMessage } from './architecture/AuditSummary';
import { auditActions } from './architecture/use-audit';
import type { ComponentProps } from 'react';
import { OwnerSurface } from './relay/OwnerSurface';
import type { ArchitectureReview } from './chat-exchanges';
import { CardActions, CardStatus, InlineCard } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import type { StatusTone } from './relay/Status';
import { ModelBadge } from './relay/StepRunner';
import { useNow } from './SliceStepTrack';
import { formatElapsed } from './update-splash-state';

/** What an Architecture review card does, given by the screen that knows the project; without them it only shows the review. */
export interface ArchitectureReviewActions {
  readonly open: () => void;
  readonly recovery?: ComponentProps<typeof AuditRecovery>;
  readonly projectId?: string;
  readonly failure?: RenderedSurface | null;
  readonly refresh?: () => void;
}

export const reviewTitle = (): string => 'System Architecture review';

const STATE: Readonly<Record<Exclude<ArchitectureReview['state'], 'paused' | 'failed'>, { readonly tone: StatusTone; readonly word: string }>> = {
  running: { tone: 'building', word: 'Running' },
  completed: { tone: 'completed', word: 'Completed' },
  cancelled: { tone: 'archived', word: 'Stopped' },
};

function statsLine({ issues, boundaryBreaks, uncoveredFolders }: NonNullable<ArchitectureReview['stats']>): string {
  const parts = [
    issues === null || issues === undefined ? null : `${issues} open ${issues === 1 ? 'issue' : 'issues'}`,
    boundaryBreaks === null || boundaryBreaks === undefined ? null : `${boundaryBreaks} boundary ${boundaryBreaks === 1 ? 'break' : 'breaks'}`,
    uncoveredFolders === null || uncoveredFolders === undefined ? null : `${uncoveredFolders} uncovered ${uncoveredFolders === 1 ? 'folder' : 'folders'}`,
  ].filter((part): part is string => part !== null);
  return parts.join(' · ');
}

function OpenArchitecture({ onOpen }: { readonly onOpen: () => void }) {
  return <Button size="sm" variant="ghost" icon="network" onClick={onOpen}>Open Architecture</Button>;
}

function Model({ review: { model, runner } }: { readonly review: ArchitectureReview }) {
  if (!model) return null;
  return <ModelBadge model={model} runner={runner ?? undefined} size={14} className="inline-flex min-w-0 items-center gap-1" />;
}

function RunningReview({ review, actions }: { readonly review: ArchitectureReview; readonly actions: ArchitectureReviewActions | null }) {
  const now = useNow(true);
  return (
    <InlineCard icon={<Icon name="network" />} badge={<>
      <strong className="min-w-0 flex-1 truncate font-semibold">{reviewTitle()}</strong>
      <CardStatus tone={STATE.running.tone}>{STATE.running.word}</CardStatus>
    </>}>
      <div className="caption flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground">
        <Model review={review} />
        <span className="ml-auto tabular-nums">{formatElapsed(now - review.startedAt)}</span>
      </div>
      <p className="small min-w-0 break-words text-muted-foreground">{review.label}</p>
      {actions !== null && (
        <CardActions>
          <OpenArchitecture onOpen={actions.open} />
        </CardActions>
      )}
    </InlineCard>
  );
}

function liveRecovery(review: ArchitectureReview, recovery: ArchitectureReviewActions['recovery']) {
  const current = recovery?.head.progress;
  return current?.runId === review.runId && current.state === review.state ? recovery : undefined;
}

function StoppedReview({ review, actions }: { review: ArchitectureReview; actions: ArchitectureReviewActions | null }) {
  const recovery = liveRecovery(review, actions?.recovery);
  return <div className="flex min-w-0 flex-col gap-2">
    {actions?.failure && <OwnerSurface variant="inline" surface={actions.failure} onRetry={actions.refresh}
      {...(actions.projectId && { projectId: actions.projectId })}
      {...(recovery && auditActions(recovery.head, recovery.pending, recovery.onWrite))} />}
    {recovery ? <AuditRecovery {...recovery} /> : <ReviewHistory review={review} projectId={actions?.projectId} />}
    {actions && <CardActions><OpenArchitecture onOpen={actions.open} /></CardActions>}
  </div>;
}

function ReviewHistory({ review, projectId }: { review: ArchitectureReview; projectId: string | undefined }) {
  // Revision-bound actions are available only for the matching live review.
  const { surface } = recoveryMessage({ ...review, ...(review.error && { message: review.error }) });
  const actions = surface.actions.filter(({ kind }) => kind !== 'resume' && kind !== 'retry' && kind !== 'run_again');
  return <>
    <Model review={review} />
    <OwnerSurface surface={{ ...surface, actions }} {...(projectId && { projectId })} />
  </>;
}

/** The live card of a background System Architecture review in the chat that asked for it. */
export function ArchitectureReviewCard({ review, actions }: { readonly review: ArchitectureReview; readonly actions: ArchitectureReviewActions | null }) {
  const { state } = review;
  if (state === 'running') return <RunningReview review={review} actions={actions} />;
  if (state === 'paused' || state === 'failed') return <StoppedReview review={review} actions={actions} />;
  const elapsed = review.endedAt === null ? '' : ` · ${formatElapsed(review.endedAt - review.startedAt)}`;
  const stats = review.stats ? statsLine(review.stats) : '';
  return (
    <InlineCard label={STATE[state].word} success={state === 'completed'} summary={reviewTitle() + elapsed}>
      <div className="flex min-w-0 flex-col gap-2">
        <Model review={review} />
        {stats !== '' && <p className="small break-words tabular-nums">{stats}</p>}
        {actions !== null && <CardActions><OpenArchitecture onOpen={actions.open} /></CardActions>}
      </div>
    </InlineCard>
  );
}
