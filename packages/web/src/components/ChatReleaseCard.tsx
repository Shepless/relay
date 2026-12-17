import type { MilestoneId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { RelayLoader } from '../ui/relay-logo';
import { ChatMarkdown } from './ChatMarkdown';
import { CardStatus, CardActions, CardError, cardHead, InlineCard, pastOutcome, useCardAction, type CardTone } from './InlineCard';
import { plainTitle } from './display-subject';
import { Skeleton } from './relay/Extras';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { ReleasePublishPlan } from './ReleasePublishPlan';
import { StatusIcon, WorkTypeLabel, type StatusTone } from './relay/Status';
import { NoteForm, RELEASE_STATUS, ReleaseNotices, StepBar, milestoneName, pastPublishPoint, useReleaseAction, type Release } from './release-parts';

/**
 * A milestone's release in Lead Chat. Given the project's release actions it follows the `releases` view itself, so it
 * reads exactly as the Releases screen does (`Awaiting you → Releasing (build → git → push) → Released / Failed /
 * Dismissed`) and is acted on from either place; without them (a feed with no transport) it is the plain offer.
 */

/** What a live release card does, given by the screen that knows the project and holds the socket. */
export interface ReleaseActions {
  readonly projectId: string;
  readonly decide: (milestoneId: MilestoneId, decision: 'go' | 'notYet' | 'dismiss', note?: string) => Promise<unknown>;
  readonly retry: (milestoneId: MilestoneId) => Promise<unknown>;
  readonly openReleases: () => void;
}

type Stats = readonly { readonly label: string; readonly value: string }[];

interface ChatReleaseCardProps {
  readonly milestoneId: MilestoneId;
  readonly title: string;
  readonly stats?: Stats;
  /** When the card was posted (a tool card's item time): a release shipped before it is not this card's. */
  readonly cardAt?: number;
  /** The outcome the chat recorded on a tool-posted card (`Dismissed`, `Released v3.4.0`, `Milestone removed`). */
  readonly settledAnswer?: string | null;
  /** Live release actions; null or absent where the feed has no transport, when the card is the plain offer below. */
  readonly releases?: ReleaseActions | null;
  /** The plain offer is in Lead's newest answer, so still on offer; an older one is history. */
  readonly live?: boolean;
  /** What the owner just chose on the plain offer, kept by the feed. */
  readonly resolved?: string | undefined;
  readonly onResolved?: (choice: string) => void;
  /** What the plain offer's Release button does. */
  readonly fallbackRelease?: (milestoneId: MilestoneId) => Promise<unknown>;
}

export function ChatReleaseCard({ releases, ...props }: ChatReleaseCardProps) {
  return releases == null ? <OfferedReleaseCard {...props} /> : <LiveReleaseCard {...props} releases={releases} />;
}

/** What the card shows, from the `releases` view: the milestone's open release, its shipped one, or how it ended. */
type Shown =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'open' | 'shipped'; readonly release: Release }
  | { readonly kind: 'dismissed' | 'history' };

interface Match {
  readonly milestoneId: MilestoneId;
  readonly cardAt: number | undefined;
  readonly settledAnswer: string | null | undefined;
}

/** A shipped release is this card's when the card has no time, it shipped after the card, or the chat recorded it shipped. */
const shippedFor = (release: Release, { milestoneId, cardAt, settledAnswer }: Match): boolean =>
  release.state === 'released' && release.milestoneId === milestoneId && (cardAt === undefined || (release.releasedAt ?? 0) >= cardAt || settledAnswer?.startsWith('Released') === true);

function shownOf(releases: readonly Release[] | null, match: Match, sawOpen: boolean): Shown {
  if (releases === null) return { kind: 'loading' };
  const open = releases.find((release) => release.releasedAt === null && release.milestoneId === match.milestoneId);
  if (open !== undefined) return { kind: 'open', release: open };
  const shipped = releases.find((release) => shippedFor(release, match));
  if (shipped !== undefined) return { kind: 'shipped', release: shipped };
  return sawOpen || match.settledAnswer === 'Dismissed' ? { kind: 'dismissed' } : { kind: 'history' };
}

function LiveReleaseCard({ milestoneId, title, stats = [], cardAt, settledAnswer, releases }: Omit<ChatReleaseCardProps, 'releases'> & { readonly releases: ReleaseActions }) {
  const entry = useView({ name: 'releases', projectId: releases.projectId });
  const value = useLastReady(entry);
  // an open release seen and then gone without shipping was dismissed; remembered, as the view keeps no dismissed rows
  const [sawOpen, setSawOpen] = useState(false);
  const shown = value === null && entry.status === 'error' ? { kind: 'error' as const, message: entry.message } : shownOf(value?.releases ?? null, { milestoneId, cardAt, settledAnswer }, sawOpen);
  if (shown.kind === 'open' && !sawOpen) setSawOpen(true);
  switch (shown.kind) {
    case 'open':
      return <OpenRelease release={shown.release} actions={releases} />;
    case 'shipped':
      return <ShippedRelease projectId={releases.projectId} release={shown.release} openReleases={releases.openReleases} />;
    default:
      return <SettledRelease shown={shown} title={title} stats={stats} settledAnswer={settledAnswer ?? null} />;
  }
}

/** The card's head: its status badge, the release workflow's badge and the version, wrapping on a narrow screen. */
function Head({ status, version }: { readonly status: ReactNode; readonly version: string | null }) {
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      {status}
      <WorkTypeLabel type="release" />
      {version !== null && <span className="caption text-muted-foreground">{version}</span>}
    </div>
  );
}

const CARD_TONE_OF: Readonly<Record<Release['state'], CardTone>> = {
  awaiting_gate: 'warning', pending: 'info', running: 'info', held: 'destructive', released: 'success',
};

/** A release not yet out: at the gate, publishing, or held after a failed publish. Keyed on its state, so an action begun at one never carries into the next. */
function OpenRelease({ release, actions }: { readonly release: Release; readonly actions: ReleaseActions }) {
  const status = RELEASE_STATUS[release.state];
  const releasing = release.state === 'pending' || release.state === 'running';
  return (
    <InlineCard
      icon={releasing ? <RelayLoader label="Releasing" /> : <Icon name="RocketLaunch" />}
      tone={CARD_TONE_OF[release.state]}
      badge={<Head status={<CardStatus tone={status.tone}>{status.word}</CardStatus>} version={release.version} />}
    >
      <span className="body min-w-0 font-semibold break-words">{plainTitle(milestoneName(release))}</span>
      {releasing && <Progress release={release} />}
      <div className="small flex min-w-0 flex-col gap-1 break-words">
        <ReleaseNotices release={release} />
      </div>
      <ReleasePublishPlan projectId={actions.projectId} release={release} />
      <Notes notes={release.notes} />
      {!releasing && <GateActions key={release.state} release={release} actions={actions} />}
    </InlineCard>
  );
}

/** A publishing release's steps done, its step bar and, once it publishes, the phase it is in. */
function Progress({ release }: { readonly release: Release }) {
  const done = release.steps.filter((step) => step.status === 'succeeded').length;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {release.steps.length > 0 && (
        <>
          <span className="caption text-muted-foreground">{`${done}/${release.steps.length} steps`}</span>
          <StepBar steps={release.steps} />
        </>
      )}
      {release.state === 'running' && release.publishPhase != null && <PublishPhaseTrack release={release} phase={release.publishPhase} />}
    </div>
  );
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

const phaseTone = (at: number, current: number): StatusTone => (at < current ? 'completed' : at === current ? 'building' : 'planned');

/** Build → (Verify →) Git → Push: phases before the current one done, the current one live, the rest still to come. */
function PublishPhaseTrack({ release, phase }: { readonly release: Release; readonly phase: NonNullable<Release['publishPhase']> }) {
  const phases = phasesOf(release, phase);
  const current = phases.findIndex((each) => each.phase === phase);
  return (
    <ol aria-label="Publish phases" className="caption flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {phases.map((each, at) => (
        <li key={each.phase} data-phase={each.phase} data-tone={phaseTone(at, current)} className="flex items-center gap-1.5">
          {at > 0 && <Icon name="CaretRight" size={12} className="text-muted-foreground" />}
          <StatusIcon tone={phaseTone(at, current)} size={14} />
          <span className={at === current ? 'font-medium' : 'text-muted-foreground'}>{each.label}</span>
        </li>
      ))}
    </ol>
  );
}

/** At the gate: `Release <version>`, `Not yet` with a note (unless already held back) and `Dismiss`; once held: `Retry release` and `Dismiss` (not once git or the registry has been reached). */
function GateActions({ release, actions }: { readonly release: Release; readonly actions: ReleaseActions }) {
  const { busy, error, run } = useReleaseAction();
  const [asking, setAsking] = useState(false);
  const { milestoneId } = release;
  // A train spans milestones: these cards answer one milestone's release only.
  if (milestoneId === null) return null;
  const decide = (decision: 'go' | 'notYet' | 'dismiss', note = '') => void run(() => actions.decide(milestoneId, decision, note === '' ? undefined : note));
  const atGate = release.state === 'awaiting_gate';
  return (
    <>
      <CardActions>
        {atGate ? (
          <Button variant="primary" size="sm" icon="RocketLaunch" loading={busy} onClick={() => decide('go')}>
            {`Release ${release.version ?? 'it'}`}
          </Button>
        ) : (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void run(() => actions.retry(milestoneId))}>Retry release</Button>
        )}
        {atGate && !release.notYet && <Button size="sm" disabled={busy || asking} onClick={() => setAsking(true)}>Not yet</Button>}
        {!pastPublishPoint(release) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => decide('dismiss')}>Dismiss</Button>}
      </CardActions>
      {asking && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={busy} onCancel={() => setAsking(false)} onSend={(note) => {
          setAsking(false);
          decide('notYet', note);
        }} />
      )}
      <CardError error={error} />
    </>
  );
}

/** The release's notes, folded until opened so the chat stays calm. */
function Notes({ notes }: { readonly notes: string }) {
  const text = notes.trim();
  if (text === '') return null;
  return (
    <Collapsible className="flex min-w-0 flex-col gap-2">
      <CollapsibleTrigger className="group caption flex min-h-11 cursor-pointer items-center gap-1 self-start rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary md:min-h-0">
        <Icon name="CaretRight" size={14} className="transition-transform group-data-[state=open]:rotate-90" />
        Release notes
      </CollapsibleTrigger>
      <CollapsibleContent className="min-w-0 rounded-md bg-background px-3 py-2">
        <ChatMarkdown text={text} streaming={false} renderCard={() => null} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ShippedRelease({ projectId, release, openReleases }: { readonly projectId: string; readonly release: Release; readonly openReleases: () => void }) {
  const word = release.version === null ? 'Released' : `Released ${release.version}`;
  return (
    <InlineCard
      icon={<Icon name="RocketLaunch" />}
      tone="success"
      badge={<Head status={<CardStatus tone="released">{word}</CardStatus>} version={null} />}
      settled={
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {release.commitId !== null && (
            <span className="caption text-muted-foreground">
              Commit <code title={release.commitId} className="code text-foreground">{release.commitId.slice(0, 7)}</code>
            </span>
          )}
          <Button size="sm" variant="ghost" iconRight="ArrowRight" className="ml-auto" onClick={openReleases}>Releases</Button>
        </div>
      }
    >
      <span className="body min-w-0 font-semibold break-words">{plainTitle(milestoneName(release))}</span>
      <ReleasePublishPlan projectId={projectId} release={release} />
      <Notes notes={release.notes} />
    </InlineCard>
  );
}

const SETTLED_BADGE: Readonly<Record<Exclude<Shown['kind'], 'open' | 'shipped' | 'loading'>, string>> = {
  error: 'Unavailable', dismissed: 'Dismissed', history: 'Settled',
};

/** No open or shipped release to follow: still loading, unreadable, dismissed, or history told by what the chat recorded. */
function SettledRelease({ shown, title, stats, settledAnswer }: { readonly shown: Exclude<Shown, { readonly release: Release }>; readonly title: string; readonly stats: Stats; readonly settledAnswer: string | null }) {
  const waiting = shown.kind === 'loading' || shown.kind === 'error';
  const status = shown.kind === 'loading'
    ? <div aria-busy="true" aria-label="Loading release"><Skeleton className="shimmer h-4 w-20 motion-safe:animate-none" /></div>
    : <CardStatus tone={waiting ? 'planned' : 'archived'}>{SETTLED_BADGE[shown.kind]}</CardStatus>;
  const outcome = shown.kind === 'dismissed' ? 'Dismissed: these slices were not released.' : (settledAnswer ?? 'Release settled');
  return (
    <InlineCard
      icon={<Icon name="RocketLaunch" />}
      badge={<Head status={status} version={null} />}
      settled={waiting ? undefined : pastOutcome(outcome)}
    >
      <span className="body min-w-0 font-semibold break-words">{plainTitle(title)}</span>
      <ReleaseStats stats={stats} />
      {shown.kind === 'error' && <CardError error={shown.message} />}
    </InlineCard>
  );
}

/** The plain offer, where the feed has no transport to follow the release: Release on Lead's newest answer, history otherwise. */
function OfferedReleaseCard({ milestoneId, title, stats = [], live = false, resolved, onResolved, fallbackRelease }: Omit<ChatReleaseCardProps, 'releases'>) {
  const action = useCardAction();
  const released = resolved === 'released';
  const offered = live && !released && fallbackRelease !== undefined;
  const tone: CardTone = released ? 'success' : action.error !== null ? 'destructive' : offered ? 'highlight' : 'secondary';
  return (
    <InlineCard icon={<Icon name="RocketLaunch" />} {...cardHead(tone, released ? 'Released' : 'Release ready')} settled={offerOutcome(released, offered, title)}>
      <span className="body min-w-0 font-semibold break-words">{plainTitle(title)}</span>
      <ReleaseStats stats={stats} />
      {offered && (
        <CardActions>
          <Button variant="primary" size="sm" icon="RocketLaunch" loading={action.pending} onClick={() => action.run(() => fallbackRelease(milestoneId), () => onResolved?.('released'))}>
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
        <Icon name="RocketLaunch" className="text-success" />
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
        <div key={stat.label} className="flex min-w-0 grow basis-[6.5rem] flex-col gap-0.5 bg-card px-3 py-2">
          <dt className="caption break-words text-muted-foreground">{stat.label}</dt>
          <dd className="font-medium break-words">{stat.value}</dd>
        </div>
      ))}
    </dl>
  );
}
