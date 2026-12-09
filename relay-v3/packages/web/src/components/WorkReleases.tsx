import type { RpcOutput } from '@relay-v3/contract';
import { ChevronRight, MoreHorizontal } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { StatusBadge } from '../ui/status-badge';
import { STEP_STATUS_TONE, type StatusTone } from '../ui/status-dot';
import { Textarea } from '../ui/textarea';
import { WorkTypeBadge, WorkTypeIcon } from '../ui/work-type-badge';
import { ChatMarkdown } from './ChatMarkdown';
import { CopyButton } from './CodeBlock';
import { ago } from './WorkBoard';

/**
 * The Releases view of Work, calm by default: each release still in flight is one restrained card (version, status,
 * milestone, slice count, its one primary action and a `⋯` menu), each shipped release one line. Everything else (the
 * step bar, the included slices, the full notes, open pull requests) opens inline under `View details`, one release at
 * a time. It follows the `releases` view, so a decision shows once the engine has taken it, and reads the included
 * slices from the `plan` view the Work screen already follows.
 */

type Release = RpcOutput<'release.list'>['releases'][number];
type PullRequest = RpcOutput<'release.pullRequests'>['open'][number];
type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
type Pulls = { readonly open: readonly PullRequest[]; readonly error: string | null };

/** What a registry release is doing while it publishes, by its `publishPhase`. */
const PUBLISH_PHASE_LABEL: Readonly<Record<NonNullable<Release['publishPhase']>, string>> = {
  build: 'Building image…', git: 'Tagging & pushing git…', push: 'Pushing image…',
};

/** A release's one status word and tone: being prepared and publishing both read as releasing, a held one as failed. */
const RELEASE_STATUS: Readonly<Record<Release['state'], { readonly word: string; readonly tone: StatusTone; readonly sub: string }>> = {
  awaiting_gate: { word: 'Awaiting you', tone: 'needs_user', sub: 'ready to ship' },
  pending: { word: 'Releasing', tone: 'building', sub: 'preparing' },
  running: { word: 'Releasing', tone: 'building', sub: 'publishing' },
  held: { word: 'Failed', tone: 'failed', sub: 'publish failed' },
  released: { word: 'Released', tone: 'released', sub: 'shipped' },
};

/** A step bar segment's solid fill, in the same `--status-*` colour its tone's dot uses (a pending one `bg-border`: `bg-muted` is the card's own colour). */
const SEGMENT: Readonly<Record<StatusTone, string>> = {
  planned: 'bg-border', queued: 'bg-status-queued', building: 'bg-status-building motion-safe:animate-pulse', retrying: 'bg-status-retrying',
  review: 'bg-status-review', needs_user: 'bg-status-needs-user', held: 'bg-status-held', completed: 'bg-status-completed',
  released: 'bg-status-released', failed: 'bg-status-failed', archived: 'bg-status-archived',
};

/** How many included slices the details list before folding the rest into `+ N more`. */
const INCLUDED_SHOWN = 8;
const NO_PULLS: Pulls = { open: [], error: null };

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const milestoneName = (release: Release): string => (release.milestoneCode === null ? release.milestoneTitle : `${release.milestoneCode} · ${release.milestoneTitle}`);
const slicesWord = (count: number): string => `${count} ${count === 1 ? 'slice' : 'slices'}`;

/** The open pull requests, read once and only when the project releases through them. */
function useOpenPullRequests(projectId: string): Pulls {
  const socket = useTransport();
  const [pulls, setPulls] = useState<Pulls>(NO_PULLS);
  useEffect(() => {
    let live = true;
    socket
      .call('release.settings', { op: 'get' }, projectId)
      .then(({ settings }) => (settings.pullRequests === true ? socket.call('release.pullRequests', {}, projectId) : null))
      .then((read) => live && setPulls({ open: read?.open ?? [], error: null }), (error: unknown) => live && setPulls({ open: [], error: `Open pull requests could not be read: ${messageOf(error)}` }));
    return () => void (live = false);
  }, [socket, projectId]);
  return pulls;
}

/** Each milestone's slices from the plan, or null until the plan has been read. */
function useSlicesByMilestone(projectId: string): ReadonlyMap<string, readonly PlanSlice[]> | null {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  return useMemo(() => (plan === null ? null : new Map(plan.milestones.map((milestone) => [milestone.milestoneId, milestone.slices]))), [plan]);
}

/** Keyed on the project, so nothing read for one project (its releases, its pull requests) shows under another. */
export function WorkReleases({ projectId }: { readonly projectId: string }) {
  return <ProjectReleases key={projectId} projectId={projectId} />;
}

function ProjectReleases({ projectId }: { readonly projectId: string }) {
  const entry = useView({ name: 'releases', projectId });
  const value = useLastReady(entry);
  const pulls = useOpenPullRequests(projectId);
  const slicesOf = useSlicesByMilestone(projectId);
  const [openId, setOpenId] = useState<string | null>(null);
  if (value === null) {
    return entry.status === 'error' ? <p role="alert" className="text-[13px] text-destructive">{entry.message}</p> : <p className="text-[13px] text-muted-foreground">Loading releases…</p>;
  }
  const prepared = value.releases.filter((release) => release.state !== 'released');
  const shipped = value.releases.filter((release) => release.state === 'released');
  if (prepared.length === 0 && shipped.length === 0) {
    return (
      <div className="flex flex-col gap-1 py-6 text-center text-[13px]">
        <p className="font-medium">No releases yet</p>
        <p className="text-muted-foreground">When every slice in a milestone has merged, its release waits here for your go-ahead.</p>
      </div>
    );
  }
  const disclosure = (release: Release, at: number) => ({
    projectId, release,
    slices: slicesOf?.get(release.milestoneId) ?? null,
    // the open pull requests belong to the newest release still in flight
    pulls: release.state !== 'released' && at === 0 ? pulls : NO_PULLS,
    open: openId === release.releaseId,
    onToggle: () => setOpenId((current) => (current === release.releaseId ? null : release.releaseId)),
  });
  return (
    <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 text-[13px]">
      {prepared.map((release, at) => <ReleaseCard key={release.releaseId} {...disclosure(release, at)} />)}
      {shipped.length > 0 && (
        <section aria-label="Shipped" className="flex min-w-0 flex-col gap-2">
          <h3 className="ml-0.5 text-xs font-semibold text-muted-foreground">Shipped</h3>
          <ul className="flex flex-col divide-y overflow-hidden rounded-xl border bg-card">
            {shipped.map((release, at) => <ShippedRow key={release.releaseId} {...disclosure(release, at)} />)}
          </ul>
        </section>
      )}
    </div>
  );
}

interface DisclosureProps {
  readonly projectId: string;
  readonly release: Release;
  /** The milestone's slices from the plan, or null until it is read or when the plan no longer holds the milestone. */
  readonly slices: readonly PlanSlice[] | null;
  readonly pulls: Pulls;
  readonly open: boolean;
  readonly onToggle: () => void;
}

const detailsId = (release: Release): string => `release-details-${release.releaseId}`;

/** A release still in flight: only what the owner needs to act, with everything else one `View details` away. */
function ReleaseCard({ projectId, release, slices, pulls, open, onToggle }: DisclosureProps) {
  const status = RELEASE_STATUS[release.state];
  return (
    <Card
      aria-label={milestoneName(release)}
      className={cn('flex min-w-0 flex-col gap-3.5 rounded-xl p-4 sm:px-5', release.state === 'awaiting_gate' && 'border-status-needs-user/35', release.state === 'held' && 'border-status-failed/35')}
    >
      <div className="flex min-w-0 items-center gap-2">
        {release.version !== null && <Badge variant="secondary" className="font-mono">{release.version}</Badge>}
        <StatusBadge tone={status.tone} dot={release.state !== 'awaiting_gate' && release.state !== 'held'}>{status.word}</StatusBadge>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{ago(release.updatedAt)}</span>
      </div>
      <div className="min-w-0">
        <h3 className="truncate text-base font-semibold">{milestoneName(release)}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{slices === null ? status.sub : `${slicesWord(slices.length)} · ${status.sub}`}</p>
      </div>
      <ReleaseNotices release={release} />
      {/* keyed on the state, so an action begun at one state (and its note or refusal) never carries into the next */}
      <ReleaseActions key={release.state} projectId={projectId} release={release} open={open} onToggle={onToggle} />
      {open && <ReleaseDetails release={release} slices={slices} pulls={pulls} className="border-t pt-4" />}
    </Card>
  );
}

/** What the summary must still say: the publish phase while it ships, why it failed, or that it is held back. */
function ReleaseNotices({ release }: { readonly release: Release }) {
  return (
    <>
      {release.state === 'running' && release.publishPhase != null && <p role="status" className="text-muted-foreground">{PUBLISH_PHASE_LABEL[release.publishPhase]}</p>}
      {release.state === 'held' && <p className="text-destructive">{`Release failed: ${release.lastError?.trim() || 'no reason was recorded'}`}</p>}
      {release.notYet && <p className="text-muted-foreground">{release.notYetNote === null ? 'Held back for now.' : `Held back: ${release.notYetNote}`}</p>}
    </>
  );
}

/** A shipped release on one line; at 390px it drops the slice count so the title keeps its room. */
function ShippedRow({ release, slices, pulls, open, onToggle }: DisclosureProps) {
  return (
    <li className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId(release)}
        onClick={onToggle}
        className="flex min-h-13 w-full min-w-0 cursor-pointer items-center gap-2.5 px-3.5 text-left outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset sm:gap-3 sm:px-4"
      >
        <span className="w-14 shrink-0 truncate font-mono text-xs font-medium">{release.version ?? '—'}</span>
        <StatusBadge tone="released" dot className="max-sm:hidden">Released</StatusBadge>
        <span className="min-w-0 flex-1 truncate">{milestoneName(release)}</span>
        {slices !== null && <span className="shrink-0 text-xs text-muted-foreground max-sm:hidden">{slicesWord(slices.length)}</span>}
        {release.releasedAt !== null && <span className="shrink-0 text-xs text-muted-foreground">{ago(release.releasedAt)}</span>}
        <ChevronRight aria-hidden className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
      </button>
      {open && <ReleaseDetails release={release} slices={slices} pulls={pulls} className="px-4 pt-1 pb-5" />}
    </li>
  );
}

/** Runs one release action at a time, so every button waits on it and a refusal shows under them. */
function useReleaseAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (call: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    await call().catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  return { busy, error, run };
}

/**
 * The card's one primary action (`Release <version>` at the gate, `Retry release` once held) and its `⋯` menu (`Not yet`
 * with a note while it is not already held back, `Dismiss`); a release being prepared or publishing has neither.
 */
function ReleaseActions({ projectId, release, open, onToggle }: { readonly projectId: string; readonly release: Release; readonly open: boolean; readonly onToggle: () => void }) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const [asking, setAsking] = useState(false);
  const decide = (decision: 'go' | 'notYet' | 'dismiss', note = '') =>
    void run(() => socket.call('release.decide', { milestoneId: release.milestoneId, decision, ...(note === '' ? {} : { note }) }, projectId));
  const atGate = release.state === 'awaiting_gate';
  const actionable = atGate || release.state === 'held';
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {atGate && <Button size="sm" className="cursor-pointer max-sm:flex-1" disabled={busy} onClick={() => decide('go')}>{`Release ${release.version ?? 'it'}`}</Button>}
        {release.state === 'held' && (
          <Button size="sm" className="cursor-pointer max-sm:flex-1" disabled={busy} onClick={() => void run(() => socket.call('pipeline.retry', { target: 'milestone', milestoneId: release.milestoneId }, projectId))}>
            Retry release
          </Button>
        )}
        {actionable && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="outline" className="size-8 cursor-pointer" disabled={busy} aria-label="More release actions"><MoreHorizontal aria-hidden /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              {atGate && !release.notYet && (
                <DropdownMenuItem className="flex-col items-start gap-0.5" onSelect={() => setAsking(true)}>
                  Not yet<span className="text-xs text-muted-foreground">Keep it, move it out of the way</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="flex-col items-start gap-0.5" onSelect={() => decide('dismiss')}>
                Dismiss<span className="text-xs text-muted-foreground">{`Don't release these slices${release.version === null ? '' : ` as ${release.version}`}`}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={open}
          aria-controls={detailsId(release)}
          className="cursor-pointer text-muted-foreground max-sm:w-full sm:ml-auto"
          onClick={onToggle}
        >
          View details<ChevronRight aria-hidden className={cn('transition-transform', open && 'rotate-90')} />
        </Button>
      </div>
      {asking && (
        <NoteForm confirm="Hold it back" prompt="Why not yet (optional)" optional busy={busy} onCancel={() => setAsking(false)} onSend={(note) => {
          setAsking(false);
          decide('notYet', note);
        }} />
      )}
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </>
  );
}

/** Everything the summary leaves out: the step bar, the included slices, the full notes and any open pull requests. */
function ReleaseDetails({ release, slices, pulls, className }: { readonly release: Release; readonly slices: readonly PlanSlice[] | null; readonly pulls: Pulls; readonly className: string }) {
  const notes = release.notes.trim();
  const included = slices !== null && slices.length > 0;
  const empty = [release.commitId, release.steps[0], slices?.[0], notes || undefined, pulls.error, pulls.open[0]].every((part) => part == null);
  return (
    <div id={detailsId(release)} role="region" aria-label={`${milestoneName(release)} details`} className={cn('flex min-w-0 flex-col gap-5 animate-in fade-in-0', className)}>
      {empty && <p className="text-muted-foreground">No details recorded.</p>}
      {release.commitId !== null && <CommitLine commitId={release.commitId} />}
      {release.steps.length > 0 && <DetailSection title="Progress"><StepBar steps={release.steps} /></DetailSection>}
      {included && <DetailSection title={`Included slices · ${slices.length}`}><IncludedSlices slices={slices} /></DetailSection>}
      {notes !== '' && <DetailSection title="Release notes"><ChatMarkdown text={notes} streaming={false} renderCard={() => null} /></DetailSection>}
      {pulls.error !== null && <p className="text-xs text-muted-foreground">{pulls.error}</p>}
      {pulls.open.length > 0 && (
        <DetailSection title="Open pull requests">
          <ul aria-label="Open pull requests" className="flex flex-col gap-1">
            {pulls.open.map((pull) => (
              <li key={pull.number} className="flex min-w-0 items-center gap-2">
                <a href={pull.url} target="_blank" rel="noreferrer" className="font-mono text-xs text-primary hover:underline">#{pull.number}</a>
                <span className="min-w-0 truncate">{pull.title}</span>
              </li>
            ))}
          </ul>
        </DetailSection>
      )}
    </div>
  );
}

/** The commit the release was cut from, shortened, with a copy of the whole SHA. */
function CommitLine({ commitId }: { readonly commitId: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      Commit<code title={commitId} className="font-mono text-foreground">{commitId.slice(0, 7)}</code>
      <CopyButton text={commitId} label="Copy commit SHA" />
    </div>
  );
}

function DetailSection({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <h4 className="mb-2 text-xs font-semibold text-muted-foreground">{title}</h4>
      {children}
    </div>
  );
}

/** A run's steps as one segmented bar, each segment in its step's status tone and labelled with its name. */
function StepBar({ steps }: { readonly steps: Release['steps'] }) {
  return (
    <ol aria-label="Steps" className="grid gap-1" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((step) => (
        <li key={step.name} data-status={step.status} className="flex min-w-0 flex-col gap-1">
          <span aria-hidden className={cn('h-1.5 rounded-full', SEGMENT[STEP_STATUS_TONE[step.status]])} />
          <span className="truncate text-[11px] text-muted-foreground" title={`${step.name}: ${step.status}`}>{step.name}</span>
        </li>
      ))}
    </ol>
  );
}

/** The milestone's slices by work type; at 390px the badge drops and the icon alone carries the type. */
function IncludedSlices({ slices }: { readonly slices: readonly PlanSlice[] }) {
  const more = slices.length - INCLUDED_SHOWN;
  return (
    <ul aria-label="Included slices" className="flex flex-col gap-1.5">
      {slices.slice(0, INCLUDED_SHOWN).map((slice) => (
        <li key={slice.sliceId} className="flex min-w-0 items-center gap-2">
          <WorkTypeIcon slug={slice.workflowSlug} size="xs" />
          <span className="min-w-0 flex-1 truncate">{slice.title}</span>
          <WorkTypeBadge slug={slice.workflowSlug} size="xs" className="max-sm:hidden" />
        </li>
      ))}
      {more > 0 && <li className="text-xs text-muted-foreground">{`+ ${more} more`}</li>}
    </ul>
  );
}

interface NoteFormProps {
  /** What the button that sends it reads. */
  readonly confirm: string;
  /** What the note is asked for: the note field's name. */
  readonly prompt: string;
  /** The note may be left empty. */
  readonly optional?: boolean;
  readonly busy: boolean;
  readonly onSend: (note: string) => void;
  readonly onCancel: () => void;
}

/** A note field that sends its note trimmed (a required one only once written), or is cancelled. */
function NoteForm({ confirm, prompt, optional = false, busy, onSend, onCancel }: NoteFormProps) {
  const [note, setNote] = useState('');
  const trimmed = note.trim();
  return (
    <div className="flex w-full flex-col gap-1.5">
      <Textarea aria-label={prompt} placeholder={prompt} rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
      <div className="flex gap-1.5">
        <Button size="sm" className="cursor-pointer" disabled={busy || (!optional && trimmed === '')} onClick={() => onSend(trimmed)}>{confirm}</Button>
        <Button size="sm" variant="ghost" className="cursor-pointer" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

/** An outline button that first asks for a note, then sends it trimmed (a required one only once written). */
export function NoteAction({ label, ...form }: Omit<NoteFormProps, 'onCancel'> & { readonly label: string }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button size="sm" variant="outline" className="cursor-pointer" disabled={form.busy} onClick={() => setAsking(true)}>{label}</Button>;
  return <NoteForm {...form} onCancel={() => setAsking(false)} />;
}
