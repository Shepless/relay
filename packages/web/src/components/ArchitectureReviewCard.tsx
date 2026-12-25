import { ARCHITECTURE_SEVERITY_LABELS } from '@relay-v3/contract';
import type { ArchitectureReview } from './chat-exchanges';
import { CardActions, CardError, CardStatus, InlineCard, useCardAction } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Progress } from './relay/Form';
import type { StatusTone } from './relay/Status';
import { ModelBadge } from './relay/StepRunner';
import { useNow } from './SliceStepTrack';
import { formatElapsed } from './update-splash-state';

/** What an Architecture review card does, given by the screen that knows the project; without them it only shows the review. */
export interface ArchitectureReviewActions {
  readonly cancel: () => Promise<unknown>;
  readonly open: () => void;
}

export const reviewTitle = (depth: ArchitectureReview['depth']): string => (depth === 'deep' ? 'Deep architecture audit' : 'Fast architecture review');

const STATE: Readonly<Record<ArchitectureReview['state'], { readonly tone: StatusTone; readonly word: string }>> = {
  running: { tone: 'building', word: 'Running' },
  completed: { tone: 'completed', word: 'Completed' },
  failed: { tone: 'failed', word: 'Failed' },
  cancelled: { tone: 'archived', word: 'Cancelled' },
};

function statsLine({ findings, trouble, watch, patterns, filesRead, healthPct }: NonNullable<ArchitectureReview['stats']>): string {
  return `${findings} open findings (${ARCHITECTURE_SEVERITY_LABELS.trouble}: ${trouble}, ${ARCHITECTURE_SEVERITY_LABELS.watch}: ${watch}) · ${patterns} approaches · ${healthPct}% healthy${filesRead === null ? '' : ` · ${filesRead} files read`}`;
}

function OpenArchitecture({ onOpen }: { readonly onOpen: () => void }) {
  return <Button size="sm" variant="ghost" icon="network" onClick={onOpen}>Open Architecture</Button>;
}

function Model({ review: { model, runner, effort } }: { readonly review: ArchitectureReview }) {
  if (model === undefined) return null;
  return <ModelBadge model={model} runner={runner} effort={effort} size={14} className="inline-flex min-w-0 items-center gap-1" />;
}

function RunningReview({ review, actions }: { readonly review: ArchitectureReview; readonly actions: ArchitectureReviewActions | null }) {
  const now = useNow(true);
  const action = useCardAction();
  return (
    <InlineCard icon={<Icon name="network" />} badge={<>
      <strong className="min-w-0 flex-1 truncate font-semibold">{reviewTitle(review.depth)}</strong>
      <CardStatus tone={STATE.running.tone}>{STATE.running.word}</CardStatus>
    </>}>
      <div className="caption flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground">
        <Model review={review} />
        <span className="ml-auto tabular-nums">{formatElapsed(now - review.startedAt)}</span>
      </div>
      <div className="small flex items-baseline gap-2 text-muted-foreground">
        <p className="min-w-0 flex-1 break-words">{review.label}</p>
        {/* A single-pass Fast review's length is unknown, so only an audit's passes make a truthful figure. */}
        {review.depth === 'deep' && <span className="shrink-0 tabular-nums">{review.progressPct}%</span>}
      </div>
      <Progress value={review.progressPct} aria-label="Review progress" />
      {actions !== null && (
        <CardActions>
          <OpenArchitecture onOpen={actions.open} />
          <Button size="sm" icon="square" disabled={action.pending} onClick={() => action.run(actions.cancel)}>
            {action.pending ? 'Cancelling…' : 'Cancel'}
          </Button>
        </CardActions>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}

/** The live card of a background Architecture review in the chat that asked for it. */
export function ArchitectureReviewCard({ review, actions }: { readonly review: ArchitectureReview; readonly actions: ArchitectureReviewActions | null }) {
  const { state } = review;
  if (state === 'running') return <RunningReview review={review} actions={actions} />;
  const elapsed = review.endedAt === null ? '' : ` · ${formatElapsed(review.endedAt - review.startedAt)}`;
  return (
    <InlineCard label={STATE[state].word} success={state === 'completed'} summary={reviewTitle(review.depth) + elapsed}>
      <div className="flex min-w-0 flex-col gap-2">
        <Model review={review} />
        {review.stats && <p className="small break-words tabular-nums">{statsLine(review.stats)}</p>}
        {review.error !== undefined && <p className={state === 'failed' ? 'small break-words text-destructive' : 'small break-words'}>{review.error}</p>}
        {actions !== null && <CardActions><OpenArchitecture onOpen={actions.open} /></CardActions>}
      </div>
    </InlineCard>
  );
}
