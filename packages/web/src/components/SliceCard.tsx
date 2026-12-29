import { messageOf } from '../transport/error';
import { HoldHints } from './HoldHints';
import { isDone, isInFlight, readPlan, sliceStatusOf, type SliceId } from '@relay-v3/contract';
import { openSettings } from '../layouts/nav';
import { useTransport, useView } from '../transport/react';
import { plainTitle } from './display-subject';
import { cn } from '../ui/cn';
import { StepRunner } from './relay/StepRunner';
import { Icon } from './relay/Icon';
import { Skeleton } from './relay/Extras';
import { WorkTypeLabel, workTypeFromSlug, SLICE_STATUS_TONE } from './relay/Status';
import { ChecksOffChip, RailSliceTrack, slotWaitLabel, SliceStepTrack, SliceTrack, useNow, useRailSlice } from './SliceStepTrack';
import { isSignoffHold, statusWords, stepLabel, timingLine, type ScopeSlice } from './roadmap-card-model';
import { useEffect, useState } from 'react';
import { Sheet } from './relay/Templates';
import { Button } from './relay/Button';
import type { ChatCard } from './chat-text';
import { CardActions, CardError, CardStatus, chatSurface, InlineCard, useCardAction } from './InlineCard';
import { PlanSections } from './SliceTabs';

type SliceCardData = Extract<ChatCard, { type: 'slice' }>;

interface SliceCardProps {
  readonly projectId?: string | undefined;
  readonly card: SliceCardData;
  /** Reads the slice's plan when the owner opens it, not before; used only without `onOpen`. */
  readonly loadPlan: (sliceId: SliceId) => Promise<string>;
  /** Opens the slice in the screen's live slice slide-over; without it, Open shows the plan alone. */
  readonly onOpen?: ((sliceId: SliceId) => void) | null | undefined;
}

function OpenSlice({ open }: { readonly open: () => void }) {
  return <Button variant="ghost" size="sm" className="self-start rounded-full" iconRight="arrow-right" onClick={open}>Open slice</Button>;
}

export function SliceCard({ projectId, card, loadPlan, onOpen = null }: SliceCardProps) {
  const [planOpen, setPlanOpen] = useState(false);
  const title = plainTitle(card.title);
  const open = () => (onOpen === null ? setPlanOpen(true) : onOpen(card.sliceId));
  const fallback = (
    <InlineCard icon={<Icon name="square-kanban" />} tone="highlight" badge={<span className="font-semibold">Slice</span>}>
      <strong>{title}</strong>
      {card.summary && <p className="text-muted-foreground">{plainTitle(card.summary)}</p>}
      <OpenSlice open={open} />
    </InlineCard>
  );
  return (
    <>
      {projectId === undefined ? fallback : <SubscribedSlice projectId={projectId} card={card} open={open} fallback={fallback} />}
      {onOpen === null && (
        <Sheet open={planOpen} onOpenChange={setPlanOpen} kind="inspector" title={title} breadcrumb={card.sliceId}>
          <div className="px-4 pb-4 md:px-6"><SlicePlan sliceId={card.sliceId} loadPlan={loadPlan} /></div>
        </Sheet>
      )}
    </>
  );
}

function SubscribedSlice({ projectId, card, open, fallback }: Pick<SliceCardProps, 'card'> & { projectId: string; open: () => void; fallback: React.ReactElement }) {
  const view = useView({ name: 'roadmapScope', projectId, sliceIds: [card.sliceId], milestoneIds: [] });
  if (view.status !== 'ready') return fallback;
  const slice = view.value.slices.find((item) => item.sliceId === card.sliceId);
  if (!slice) return fallback;
  const code = view.value.milestones.find((item) => item.milestoneId === slice.milestoneId)?.code;
  return <LiveSliceCard slice={slice} code={code ? `${code} · ${slice.position}` : null} projectId={projectId} open={open} />;
}

/** Completed runs leave the active rail. Share the drawer's ordered steps and dispatch timings. */
function FinishedTrack({ slice, projectId }: { slice: ScopeSlice; projectId: string }) {
  const detail = useView({ name: 'slice', projectId, sliceId: slice.sliceId });
  const status = sliceStatusOf(slice);
  if (detail.status !== 'ready' || detail.value.currentStep !== null || !detail.value.steps.length) {
    return <SliceTrack entries={slice.steps} current={null} status={status} />;
  }
  return <SliceStepTrack detail={detail.value} status={status} now={slice.timing.endedAt ?? Date.now()} durations={false} />;
}

type Status = ReturnType<typeof sliceStatusOf>;

function StatusLabel({ status, label = status.label }: { status: Status; label?: string | undefined }) {
  return <CardStatus tone={SLICE_STATUS_TONE[status.kind]}>{label}</CardStatus>;
}

function RunningBadge({ status, sliceId, projectId }: { status: Status; sliceId: SliceId; projectId: string }) {
  const live = useRailSlice(projectId, sliceId);
  return <StatusLabel status={status} label={slotWaitLabel(live?.waitingFor, status) ?? statusWords(status, live?.mergeActivity)} />;
}

/** The slice's status, which for a running one says when its step is still queued for a slot or what the merge is doing. */
function SliceBadge({ status, slice, projectId }: { status: Status; slice: ScopeSlice; projectId: string | null }) {
  if (status.kind === 'building' && projectId) return <RunningBadge status={status} sliceId={slice.sliceId} projectId={projectId} />;
  return <StatusLabel status={status} label={statusWords(status)} />;
}

/** A finished slice's "Checks off" chip, from the detail its finished track already follows. */
function FinishedChecksOff({ projectId, sliceId }: { projectId: string; sliceId: SliceId }) {
  const detail = useView({ name: 'slice', projectId, sliceId });
  return detail.status === 'ready' && detail.value.checksOff === true ? <ChecksOffChip /> : null;
}

/** A slice in the run's "Checks off" chip, from the live work rail its track already follows. */
function LiveChecksOff({ projectId, sliceId }: { projectId: string; sliceId: SliceId }) {
  return useRailSlice(projectId, sliceId)?.checksOff === true ? <ChecksOffChip /> : null;
}

/** Says a slice merges without checks, read from the view the card's track already follows (none for a planned slice). */
function ChecksOff({ projectId, sliceId, status }: { projectId: string; sliceId: SliceId; status: Status }) {
  if (isDone(status)) return <FinishedChecksOff projectId={projectId} sliceId={sliceId} />;
  return status.kind === 'planned' ? null : <LiveChecksOff projectId={projectId} sliceId={sliceId} />;
}

function ActiveTrack({ slice, projectId }: { slice: ScopeSlice; projectId: string }) {
  const live = useRailSlice(projectId, slice.sliceId);
  const status = sliceStatusOf(slice);
  const now = useNow(Boolean(live && live.stepStartedAt != null && isInFlight(status)));
  if (!live || !live.stepNames || live.currentStep !== slice.currentStep) {
    return <SliceTrack entries={slice.steps} current={slice.currentStep} status={status} />;
  }
  return <RailSliceTrack slice={live} status={status}
    elapsedMs={live.stepStartedAt == null ? undefined : now - live.stepStartedAt} />;
}

function LiveTrack({ slice, projectId, status }: { slice: ScopeSlice; projectId: string | null; status: Status }) {
  if (projectId && isDone(status)) return <FinishedTrack slice={slice} projectId={projectId} />;
  if (projectId && slice.currentStep) return <ActiveTrack slice={slice} projectId={projectId} />;
  return <SliceTrack entries={slice.steps} current={slice.currentStep} status={status} />;
}

function SliceMetadata({ slice, status, children }: {
  slice: ScopeSlice; status: ReturnType<typeof sliceStatusOf>; children?: React.ReactNode;
}) {
  const timing = timingLine(slice, status, Date.now());
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <div className="inline-flex max-w-full flex-wrap items-center gap-2 overflow-hidden">
        <span className="inline-flex text-foreground/80 *:text-inherit">
          <WorkTypeLabel type={workTypeFromSlug(slice.workflowSlug)} label={stepLabel(slice.workflowSlug)} />
        </span>
        {children}
        {timing}
      </div>
      {status.kind === 'building' && (
        <StepRunner className="ml-auto flex min-w-0 items-center gap-1" stepType={slice.steps.find(step => step.name === slice.currentStep)?.type}
          model={slice.activeModel} runner={slice.activeRunner} effort={slice.activeEffort && stepLabel(slice.activeEffort)} />
      )}
    </div>
  );
}

/** What a slice waits on the owner for: a decision on a failure, or the sign-off once the merge's checks passed. */
function ownerAsk(status: Status): 'decision' | 'signoff' | null {
  if (isSignoffHold(status)) return 'signoff';
  return status.kind === 'waiting_owner' && status.code === 'needs_decision' ? 'decision' : null;
}

export function LiveSliceCard({ slice, code, projectId, readOnly, open, children }: {
  slice: ScopeSlice; code: string | null; projectId: string | null; open: () => void; children?: React.ReactNode;
  /** Follows the slice live but offers no decision on it, as in an archived chat. */
  readOnly?: boolean | undefined;
}) {
  const status = sliceStatusOf(slice);
  const ask = ownerAsk(status);
  const decision = ask === 'decision';
  return (
    <div data-slot="card" className="min-w-0 wrap-anywhere">
      <div className={cn(chatSurface, 'shrink-0 overflow-hidden')}>
        <div className="flex min-w-0 flex-col gap-4 p-4 text-[13px]">
          <div data-slot="card-head" data-tone="secondary" className="flex min-w-0 flex-wrap items-center gap-2">
            <Icon name="square-kanban" size={16} className="shrink-0 text-muted-foreground" />
            <strong className="min-w-0 flex-1">{code && `${code} · `}{plainTitle(slice.title)}</strong>
            <SliceBadge status={status} slice={slice} projectId={projectId} />
          </div>
          <SliceMetadata slice={slice} status={status}>{projectId && <ChecksOff projectId={projectId} sliceId={slice.sliceId} status={status} />}{children}</SliceMetadata>
          {'reason' in status && <p className="line-clamp-3 wrap-anywhere tabular-nums">{plainTitle(status.reason)}</p>}
          {!decision && <>
            {slice.outcome && <p className="text-muted-foreground">{plainTitle(slice.outcome)}</p>}
            <LiveTrack slice={slice} projectId={projectId} status={status} />
          </>}
          {projectId && !readOnly && <OwnerAsk ask={ask} projectId={projectId} sliceId={slice.sliceId} status={status} />}
          <OpenSlice open={open} />
        </div>
      </div>
    </div>
  );
}

function OwnerAsk({ ask, projectId, sliceId, status }: { ask: ReturnType<typeof ownerAsk>; projectId: string; sliceId: SliceId; status: Status }) {
  if (ask === 'signoff') return <SignOff projectId={projectId} sliceId={sliceId} />;
  return ask === 'decision' ? <Decision key={'reason' in status ? status.reason : ''} projectId={projectId} sliceId={sliceId} /> : null;
}

/** The merge's checks passed and only the owner's word is left: one tap lands it. */
function SignOff({ projectId, sliceId }: { projectId: string; sliceId: SliceId }) {
  const socket = useTransport();
  const action = useCardAction();
  const [resolved, setResolved] = useState(false);
  return <>
    <CardActions>
      <Button size="sm" variant="primary" disabled={action.pending || resolved} onClick={() => action.run(
        () => socket.call('pipeline.resolve', { sliceId, of: 'failure', settle: 'accept' }, projectId), () => setResolved(true),
      )}>Confirm and merge</Button>
    </CardActions>
    <CardError error={action.error} />
  </>;
}

function Decision({ projectId, sliceId }: { projectId: string; sliceId: SliceId }) {
  const socket = useTransport();
  const action = useCardAction();
  const [resolved, setResolved] = useState(false);
  const disabled = action.pending || resolved;
  const resolve = (settle: 'retry' | 'accept') => action.run(
    () => socket.call('pipeline.resolve', { sliceId, of: 'failure', settle }, projectId), () => setResolved(true),
  );
  return <>
    <HoldHints decision chat />
    <CardActions>
      <Button size="sm" disabled={disabled} title="Change the model in workflow settings" onClick={() => openSettings('workflows')}>Switch model</Button>
      <Button size="sm" disabled={disabled} onClick={() => resolve('retry')}>Retry with updated models</Button>
      <Button size="sm" variant="primary" disabled={disabled} title="Accept as is" onClick={() => resolve('accept')}>Allow</Button>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => action.run(
        () => socket.call('pipeline.putBack', { sliceId, reason: 'Put back by owner from Lead Chat' }, projectId), () => setResolved(true),
      )}>Put back</Button>
    </CardActions>
    <CardError error={action.error} />
  </>;
}

type PlanState = { readonly status: 'loading' } | { readonly status: 'ready'; readonly plan: string } | { readonly status: 'error'; readonly message: string };

function SlicePlan({ sliceId, loadPlan }: { readonly sliceId: SliceId; readonly loadPlan: (sliceId: SliceId) => Promise<string> }) {
  const [state, setState] = useState<PlanState>({ status: 'loading' });
  useEffect(() => {
    let current = true;
    loadPlan(sliceId).then(
      (plan) => current && setState({ status: 'ready', plan }),
      (error: unknown) => current && setState({ status: 'error', message: messageOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [sliceId, loadPlan]);
  if (state.status === 'loading') return <Skeleton className="shimmer h-16 w-full" />;
  if (state.status === 'error') return <p className="text-sm text-destructive">{state.message}</p>;
  const read = readPlan(state.plan);
  // A legacy plan with no readable checks or steps is shown exactly as written.
  if (read.checkItems.length === 0 && read.tasks.length === 0) return <div className="text-sm leading-relaxed break-words whitespace-pre-wrap">{state.plan}</div>;
  return <PlanSections plan={state.plan} read={read} />;
}
