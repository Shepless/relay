import type { MilestoneId, ReleaseOutcome } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type ComponentProps } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { S1StepTrack } from './StepTrack';
import { Badge } from './relay/Badge';
import { CardDraftStore } from './card-draft-store';
import { ChatMarkdown } from './ChatMarkdown';
import { CardActions, CardError, cardHead, InlineCard, pastOutcome, useCardAction, type CardTone } from './InlineCard';
import { plainTitle } from './display-subject';
import { Skeleton } from './relay/Extras';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { ReleasePublishPlan } from './ReleasePublishPlan';
import { ReleaseVersionPicker } from './ReleaseVersionPicker';
import { WorkTypeLabel } from './relay/Status';
import { NoteForm, ReleaseFailure, ReleaseStatus, releaseStatusOf, ReleaseNotices, StepElapsed, isPublishStep, latestShipped, milestoneName, pastPublishPoint, stepTrackOf, useReleaseAction, versionEditable, type Release } from './release-parts';

/**
 * A release in Lead Chat: a milestone's or a train's. Given the project's release actions it follows the `releases` view itself, so it
 * reads exactly as the Releases screen does (`Awaiting you → Releasing (build → git → push) → Released / Failed /
 * Dismissed`) and is acted on from either place; without them (a feed with no transport) it is the plain offer.
 */

/** What a live release card does, given by the screen that knows the project and holds the socket. */
export interface ReleaseActions {
  readonly projectId: string;
  readonly decide: (releaseId: string, decision: 'go' | 'notYet' | 'dismiss' | 'retry', note?: string) => Promise<unknown>;
  readonly setVersion: (releaseId: string, version: string) => Promise<unknown>;
  readonly openReleases: () => void;
}

type Stats = readonly { readonly label: string; readonly value: string }[];

interface ChatReleaseCardProps {
  /** The release's id, or its milestone's (a reply's own card, or a card posted earlier). */
  readonly releaseRef: string;
  readonly title: string;
  readonly stats?: Stats;
  /** When the card was posted (a tool card's item time): a release shipped before it is not this card's. */
  readonly cardAt?: number;
  /** The outcome the chat recorded on a tool-posted card (`Dismissed`, `Released v3.4.0`, `Milestone removed`). */
  readonly settledAnswer?: string | null;
  /** The code recorded with that outcome; absent on cards saved before it was. */
  readonly releaseOutcome?: ReleaseOutcome | undefined;
  /** Live release actions; null or absent where the feed has no transport, when the card is the plain offer below. */
  readonly releases?: ReleaseActions | null;
  /** The plain offer is in Lead's newest answer, so still on offer; an older one is history. */
  readonly live?: boolean;
  /** What the owner just chose on the plain offer, kept by the feed. */
  readonly resolved?: string | undefined;
  readonly onResolved?: (choice: string) => void;
  /** What the plain offer's Release button does. */
  readonly fallbackRelease?: () => Promise<unknown>;
  /** Settles the open question behind the card; given only while there is one, so it is never left without an action. */
  readonly onDismiss?: (() => Promise<unknown>) | undefined;
  /** Persists the "Not yet" form state and note across chat switches, navigation, and virtualized unmounts. */
  readonly draftStore?: CardDraftStore;
}

export function ChatReleaseCard({ releases, ...props }: ChatReleaseCardProps) {
  return releases == null ? <OfferedReleaseCard {...props} /> : <LiveReleaseCard {...props} releases={releases} />;
}

/** A reply's own card for a milestone, dropped once one of the turn's tool-posted cards (`named`) is that milestone's release. */
export function UnlessNamed({ releases, milestoneId, named, children }: {
  readonly releases: ReleaseActions; readonly milestoneId: MilestoneId; readonly named: ReadonlySet<string>; readonly children: ReactNode;
}) {
  const listed = useLastReady(useView({ name: 'releases', projectId: releases.projectId }))?.releases;
  return listed?.some((release) => release.milestoneId === milestoneId && named.has(release.releaseId)) === true ? null : children;
}

/** What the card shows, from the `releases` view: the milestone's open release, its shipped one, or how it ended. */
type Shown =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'open' | 'shipped'; readonly release: Release }
  | { readonly kind: 'dismissed' | 'history' };
type Unfollowed = Exclude<Shown, { readonly release: Release }>;

interface Match {
  readonly releaseRef: string;
  readonly cardAt: number | undefined;
  readonly outcome: ReleaseOutcome | null;
}

/** The recorded code; cards saved before outcomes were coded say what happened only in their English answer. */
function outcomeOf(code: ReleaseOutcome | undefined, answer: string | null | undefined): ReleaseOutcome | null {
  if (code !== undefined) return code;
  if (answer === 'Dismissed') return 'dismissed';
  return answer === 'Released' || answer?.startsWith('Released ') === true ? 'released' : null;
}

/** The first release `ref` names that passes `test`: by the release's own id, else by its milestone's. */
const named = (releases: readonly Release[], ref: string, test: (release: Release) => boolean): Release | undefined =>
  releases.find((release) => release.releaseId === ref && test(release)) ?? releases.find((release) => release.milestoneId === ref && test(release));

/** A shipped release is this card's when the card has no time, it shipped after the card, or the chat recorded it shipped. */
const shippedFor = (release: Release, { cardAt, outcome }: Match): boolean =>
  release.state === 'released' && (cardAt === undefined || (release.releasedAt ?? 0) >= cardAt || outcome === 'released');

function shownOf(releases: readonly Release[] | null, match: Match, sawOpen: boolean): Shown {
  if (releases === null) return { kind: 'loading' };
  const open = named(releases, match.releaseRef, (release) => release.releasedAt === null);
  if (open !== undefined) return { kind: 'open', release: open };
  const shipped = named(releases, match.releaseRef, (release) => shippedFor(release, match));
  if (shipped !== undefined) return { kind: 'shipped', release: shipped };
  if (match.outcome === 'released') return { kind: 'history' };
  return sawOpen || match.outcome === 'dismissed' ? { kind: 'dismissed' } : { kind: 'history' };
}

/** What the card shows now, followed live; a release seen open that goes takes its saved draft with it. */
function useShownRelease(projectId: string, { releaseRef, cardAt, outcome }: Match, draftStore: CardDraftStore | undefined) {
  const entry = useView({ name: 'releases', projectId });
  const listed = useLastReady(entry)?.releases;
  // an open release seen and then gone without shipping was dismissed; remembered, as the view keeps no dismissed rows
  const [sawOpen, setSawOpen] = useState(false);
  const lastReleaseId = useRef<string | null>(null);
  const shown = listed === undefined && entry.status === 'error' ? { kind: 'error' as const, message: entry.message } : shownOf(listed ?? null, { releaseRef, cardAt, outcome }, sawOpen);
  if (shown.kind === 'open' && !sawOpen) setSawOpen(true);
  if (shown.kind === 'open') lastReleaseId.current = shown.release.releaseId;
  useEffect(() => {
    if (draftStore === undefined || shown.kind === 'open' || shown.kind === 'loading' || lastReleaseId.current === null) return;
    draftStore.clearReleaseDraft(`release:${projectId}:${lastReleaseId.current}`);
    lastReleaseId.current = null;
  }, [shown.kind, draftStore, projectId]);
  return { shown, listed };
}

function LiveReleaseCard({ releaseRef, title, stats = [], cardAt, settledAnswer, releaseOutcome, releases, draftStore, onDismiss }: Omit<ChatReleaseCardProps, 'releases'> & { readonly releases: ReleaseActions }) {
  const outcome = outcomeOf(releaseOutcome, settledAnswer);
  const { shown, listed } = useShownRelease(releases.projectId, { releaseRef, cardAt, outcome }, draftStore);
  // a question still open must keep an action: with its release gone, the one left is to dismiss it
  if (onDismiss !== undefined && listed !== undefined && shown.kind !== 'open') return <MissingRelease title={title} stats={stats} onDismiss={onDismiss} />;
  switch (shown.kind) {
    case 'open':
      return <OpenRelease release={shown.release} latest={latestShipped(listed)} actions={releases} draftStore={draftStore} />;
    case 'shipped':
      return <ShippedRelease projectId={releases.projectId} release={shown.release} openReleases={releases.openReleases} />;
    default:
      return <SettledRelease shown={shown} title={title} stats={stats} settledAnswer={settledAnswer ?? null} released={outcome === 'released'} />;
  }
}

const STAGES = ['Verify', 'Draft', 'Approval', 'Publish'] as const;
type Stage = typeof STAGES[number];

function stageOf(step: Release['steps'][number]): Stage {
  if (step.type === 'gate') return 'Approval';
  if (isPublishStep(step)) return 'Publish';
  return step.type === 'agent' ? 'Draft' : 'Verify';
}

function currentStage(release: Release): Stage {
  if (release.state === 'awaiting_gate') return 'Approval';
  if (release.publishPhase != null) return 'Publish';
  const step = release.steps.find(({ status }) => status === 'running' || status === 'failed')
    ?? release.steps.find(({ status }) => status === 'pending');
  return step ? stageOf(step) : 'Verify';
}

const LIVE_WORD = { Verify: 'Verifying', Draft: 'Drafting', Approval: 'Preparing approval', Publish: 'Publishing' };

function OpenRelease({ release, latest, actions, draftStore }: { readonly release: Release; readonly latest: string | null; readonly actions: ReleaseActions; readonly draftStore?: CardDraftStore | undefined }) {
  const status = releaseStatusOf(release);
  const stage = currentStage(release);
  const releasing = release.state === 'pending' || release.state === 'running';
  const failed = release.state === 'held';
  const word = releasing ? LIVE_WORD[stage] : status.tone === 'needs_user' ? 'Needs approval' : status.word;
  return (
    <InlineCard
      icon={<Icon name="rocket" />}
      tone={failed ? 'destructive' : releasing ? 'info' : 'warning'}
      badge={
        <>
          <strong className="font-semibold">Release</strong>
          {release.version !== null && <Badge className="max-w-full truncate">{release.version}</Badge>}
          <span className="ml-auto"><ReleaseStatus tone={status.tone} word={word} /></span>
        </>
      }
    >
      <Progress release={release} stage={stage} />
      <span className="caption truncate text-muted-foreground">{plainTitle(milestoneName(release))}</span>
      {failed
        ? <HeldRelease release={release} actions={actions} />
        : <ReleaseCaption release={release} stage={stage} />}
      <Notes key={`notes-${release.state}`} notes={release.notes} preview={release.state === 'awaiting_gate' && !release.notYet} />
      <ReleasePublishPlan projectId={actions.projectId} release={release} />
      {versionEditable(release) && <VersionEditor release={release} latest={latest} actions={actions} />}
      {release.state === 'awaiting_gate' && <GateActions key={release.state} release={release} actions={actions} draftStore={draftStore} />}
    </InlineCard>
  );
}

type ProgressProps = { readonly release: Release; readonly stage: Stage };

function HeldRelease({ release, actions }: { release: Release; actions: ReleaseActions }) {
  const { busy, error, run } = useReleaseAction();
  const decide = (decision: 'retry' | 'dismiss') => run(() => actions.decide(release.releaseId, decision, undefined));
  return <>
    <ReleaseFailure projectId={actions.projectId} release={release} busy={busy} retry={() => decide('retry')} dismiss={() => decide('dismiss')} />
    <CardError error={error} />
  </>;
}

function ReleaseCaption({ release, stage }: ProgressProps) {
  if (release.notYet) {
    return (
      <div role="status" className="flex gap-2 rounded-md bg-warning/10 p-2 text-warning">
        <Icon name="clock" />
        <ReleaseNotices release={release} />
      </div>
    );
  }
  if (release.publishPhase != null) return <ReleaseNotices release={release} />;
  if (release.state === 'awaiting_gate') return null;
  const caption = { Verify: 'Checking the release branch.', Draft: 'Writing release notes.', Approval: 'Preparing the draft for review.', Publish: 'Publishing the release.' };
  return <p className="caption text-muted-foreground"><span role="status">{caption[stage]}</span><StepElapsed release={release} /></p>;
}

const PHASES = [
  { phase: 'build', label: 'Build' },
  { phase: 'verify', label: 'Verify' },
  { phase: 'git', label: 'Git' },
  { phase: 'push', label: 'Push' },
] as const satisfies readonly { readonly phase: NonNullable<Release['publishPhase']>; readonly label: string }[];

/** Verify is a phase only for a release whose images have a verify command (or that is verifying now); a single-image release keeps Build → Git → Push. */
const phasesOf = (release: Release, phase: NonNullable<Release['publishPhase']>) =>
  PHASES.filter((each) => each.phase !== 'verify' || phase === 'verify' || release.publishPlan?.items.some((item) => item.included && item.hasVerify) === true);

function Progress({ release, stage }: ProgressProps) {
  const phase = release.publishPhase;
  const failed = release.state === 'held';
  if (phase != null && stage === 'Publish') {
    const phases = phasesOf(release, phase);
    const current = phases.findIndex((each) => each.phase === phase);
    return (
      <>
        <S1StepTrack steps={phases.map(({ label }, index) => ({
          label, state: index < current ? 'done' : index > current ? 'pending' : failed ? 'failed' : 'active',
        }))} />
        {release.steps.length > 0 && (
          <details className="caption text-muted-foreground">
            <summary className="touch-target cursor-pointer">Workflow steps</summary>
            <S1StepTrack steps={stepTrackOf(release.steps)} />
          </details>
        )}
      </>
    );
  }
  return <S1StepTrack steps={stageSteps(release, stage)} />;
}

function stageSteps(release: Release, current: Stage): ComponentProps<typeof S1StepTrack>['steps'] {
  // The notes agent can run before the check. Preserve real outcomes even when the visual order differs.
  return STAGES.flatMap<ComponentProps<typeof S1StepTrack>['steps'][number]>((label) => {
    if (label === current) return [{ label, state: release.state === 'held' ? 'failed' : 'active' }];
    const steps = release.steps.filter((step) => stageOf(step) === label);
    if (steps.length === 0) return [];
    return [{ label, state: steps.every(({ status }) => status === 'succeeded') ? 'done' : 'pending' }];
  });
}

function VersionEditor({ release, latest, actions }: { readonly release: Release; readonly latest: string | null; readonly actions: ReleaseActions }) {
  const { busy, error, run } = useReleaseAction();
  return <ReleaseVersionPicker key={release.version} release={release} latest={latest} busy={busy} saving={busy} error={error} onSet={(version) => void run(() => actions.setVersion(release.releaseId, version))} />;
}

function GateActions({ release, actions, draftStore }: { readonly release: Release; readonly actions: ReleaseActions; readonly draftStore?: CardDraftStore | undefined }) {
  const { busy, error, run } = useReleaseAction();
  const localStore = useRef<CardDraftStore | null>(null);
  if (draftStore === undefined && localStore.current === null) localStore.current = new CardDraftStore();
  const store = draftStore ?? (localStore.current as CardDraftStore);
  const releaseKey = `release:${actions.projectId}:${release.releaseId}`;
  const getDraft = useCallback(() => store.getReleaseDraft(releaseKey), [store, releaseKey]);
  const draft = useSyncExternalStore(store.subscribe, getDraft);
  useEffect(() => {
    if (release.notYet) store.clearReleaseDraft(releaseKey);
  }, [release.notYet, store, releaseKey]);
  const clearDraft = () => store.clearReleaseDraft(releaseKey);
  const decide = (decision: 'go' | 'notYet' | 'dismiss', note = '') => void run(() => actions.decide(release.releaseId, decision, note === '' ? undefined : note));
  return (
    <>
      <CardActions>
        <Button variant="primary" size="sm" icon="rocket" loading={busy} onClick={() => { clearDraft(); decide('go'); }}>
          Publish
        </Button>
        {!release.notYet && <Button size="sm" disabled={busy || draft.asking} onClick={() => store.setReleaseDraft(releaseKey, { asking: true, note: draft.note })}>Not yet</Button>}
        {!pastPublishPoint(release) && <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => { clearDraft(); decide('dismiss'); }}>Abort</Button>}
      </CardActions>
      {draft.asking && (
        <NoteForm
          confirm="Hold it back"
          prompt="Why not yet (optional)"
          optional
          busy={busy}
          draft={{ value: draft.note, onChange: (note) => store.setReleaseDraft(releaseKey, { asking: true, note }) }}
          onCancel={clearDraft}
          onSend={(note) => {
            clearDraft();
            decide('notYet', note);
          }}
        />
      )}
      <CardError error={error} />
    </>
  );
}

/** The release's notes, previewed at the approval gate. */
function Notes({ notes, preview = false }: { readonly notes: string; readonly preview?: boolean }) {
  const text = notes.trim();
  if (text === '') return null;
  return (
    <Collapsible defaultOpen={preview} className="flex min-w-0 flex-col gap-2">
      <CollapsibleTrigger className="group caption flex touch-target cursor-pointer items-center gap-1 self-start rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
        <Icon name="file-text" size={16} />
        Release notes
        <Icon name="chevron-right" size={14} className="transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="min-w-0 max-h-60 overflow-y-auto pl-5">
        <ChatMarkdown text={text} streaming={false} renderCard={() => null} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ShippedRelease({ projectId, release, openReleases }: { readonly projectId: string; readonly release: Release; readonly openReleases: () => void }) {
  const word = release.version === null ? 'Released' : `Released ${release.version}`;
  return (
    <InlineCard label={word} summary={plainTitle(milestoneName(release))} success>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {release.commitId !== null && <code title={release.commitId} className="code text-foreground">{release.commitId.slice(0, 7)}</code>}
        <Button size="sm" variant="ghost" iconRight="arrow-right" className="ml-auto rounded-full" onClick={openReleases}>Releases</Button>
      </div>
      <ReleasePublishPlan projectId={projectId} release={release} />
      <Notes notes={release.notes} />
    </InlineCard>
  );
}

const SETTLED_BADGE: Readonly<Record<Exclude<Shown['kind'], 'open' | 'shipped' | 'loading'>, string>> = {
  error: 'Unavailable', dismissed: 'Dismissed', history: 'Settled',
};

/** No open or shipped release to follow: still loading, unreadable, dismissed, or history told by what the chat recorded. */
function SettledRelease({ shown, title, stats, settledAnswer, released }: { readonly shown: Unfollowed; readonly title: string; readonly stats: Stats; readonly settledAnswer: string | null; readonly released: boolean }) {
  if (shown.kind === 'history' && released) {
    return (
      <InlineCard label={settledAnswer ?? 'Released'} summary={plainTitle(title)} success>
        <ReleaseStats stats={stats} />
      </InlineCard>
    );
  }
  const waiting = shown.kind === 'loading' || shown.kind === 'error';
  const status = shown.kind === 'loading'
    ? <div aria-busy="true" aria-label="Loading release"><Skeleton className="shimmer h-4 w-20 motion-safe:animate-none" /></div>
    : <ReleaseStatus tone={waiting ? 'planned' : 'archived'} word={SETTLED_BADGE[shown.kind]} />;
  const outcome = shown.kind === 'dismissed' ? 'Dismissed: these slices were not released.' : (settledAnswer ?? 'Release settled');
  return (
    <InlineCard
      icon={<Icon name="rocket" />}
      badge={<div className="flex min-w-0 flex-wrap items-center gap-2">{status}<WorkTypeLabel type="release" /></div>}
      settled={waiting ? undefined : pastOutcome(outcome)}
    >
      <span className="label min-w-0 break-words">{plainTitle(title)}</span>
      <ReleaseStats stats={stats} />
      {shown.kind === 'error' && <CardError error={shown.message} />}
    </InlineCard>
  );
}

/** An approval still open with no open release behind it. */
function MissingRelease({ title, stats, onDismiss }: { readonly title: string; readonly stats: Stats; readonly onDismiss: () => Promise<unknown> }) {
  const action = useCardAction();
  return (
    <InlineCard icon={<Icon name="rocket" />} {...cardHead(action.error === null ? 'secondary' : 'destructive', 'No open release')}>
      <span className="label min-w-0 break-words">{plainTitle(title)}</span>
      <ReleaseStats stats={stats} />
      <p className="caption text-muted-foreground">There is no open release to approve.</p>
      <CardActions>
        <Button size="sm" loading={action.pending} onClick={() => action.run(onDismiss, () => undefined)}>Dismiss</Button>
      </CardActions>
      <CardError error={action.error} />
    </InlineCard>
  );
}

/** The plain offer, where the feed has no transport to follow the release: Release on Lead's newest answer, history otherwise. */
function OfferedReleaseCard({ title, stats = [], live = false, resolved, onResolved, fallbackRelease }: Omit<ChatReleaseCardProps, 'releases'>) {
  const action = useCardAction();
  const released = resolved === 'released';
  const offered = live && !released && fallbackRelease !== undefined;
  const tone: CardTone = released ? 'success' : action.error !== null ? 'destructive' : offered ? 'highlight' : 'secondary';
  return (
    <InlineCard icon={<Icon name="rocket" />} {...cardHead(tone, released ? 'Released' : 'Release ready')} settled={offerOutcome(released, offered, title)}>
      <span className="label min-w-0 break-words">{plainTitle(title)}</span>
      <ReleaseStats stats={stats} />
      {offered && (
        <CardActions>
          <Button variant="primary" size="sm" icon="rocket" loading={action.pending} onClick={() => action.run(fallbackRelease, () => onResolved?.('released'))}>
            {action.pending ? 'Releasing…' : 'Release'}
          </Button>
        </CardActions>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}

/** How the plain offer ended: its release started from here, or offered earlier; none while still on offer. */
function offerOutcome(released: boolean, offered: boolean, title: string): ReactNode {
  if (released) {
    return (
      <>
        <Icon name="rocket" className="text-success" />
        <span>Release started for {plainTitle(title)}</span>
      </>
    );
  }
  return offered ? undefined : pastOutcome('Offered earlier in this chat.');
}

function ReleaseStats({ stats }: { readonly stats: Stats }) {
  if (stats.length === 0) return null;
  return (
    <dl className="small flex flex-wrap gap-px overflow-hidden rounded-md bg-hairline">
      {stats.map((stat) => (
        <div key={stat.label} className="flex min-w-0 grow basis-[6.5rem] flex-col gap-0.5 bg-card px-2 py-1">
          <dt className="caption break-words text-muted-foreground">{stat.label}</dt>
          <dd className="font-medium break-words">{stat.value}</dd>
        </div>
      ))}
    </dl>
  );
}
