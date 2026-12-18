import type { RpcOutput } from '@relay-v3/contract';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { messageOf } from '../transport/error';
import type { S1StepTrack } from './StepTrack';
import { STEP_STATUS_TONE, type StatusTone } from './relay/Status';

/**
 * Release presentation shared by the Releases screen and Lead Chat's release card: the status words, the step bar, the
 * notices, the note form and the action runner, so a release reads the same wherever it shows.
 */

export type Release = RpcOutput<'release.list'>['releases'][number];

/** Once git tagging or the push has started, the cut can no longer be aborted or dismissed. */
export const pastPublishPoint = (release: Release): boolean => release.publishPhase === 'git' || release.publishPhase === 'push';

/** What a registry release is doing while it publishes, by its `publishPhase`. */
const PUBLISH_PHASE_LABEL: Readonly<Record<NonNullable<Release['publishPhase']>, string>> = {
  build: 'Building image…', verify: 'Verifying images…', git: 'Tagging & pushing git…', push: 'Pushing image…',
};

/** A release's one status word and tone: being prepared and publishing both read as releasing, a held one as failed. */
export const RELEASE_STATUS: Readonly<Record<Release['state'], { readonly word: string; readonly tone: StatusTone; readonly sub: string }>> = {
  awaiting_gate: { word: 'Awaiting you', tone: 'needs_user', sub: 'ready to ship' },
  pending: { word: 'Releasing', tone: 'building', sub: 'preparing' },
  running: { word: 'Releasing', tone: 'building', sub: 'publishing' },
  held: { word: 'Failed', tone: 'failed', sub: 'publish failed' },
  released: { word: 'Released', tone: 'released', sub: 'shipped' },
};

/** A release's one status word and tone as the Releases screen shows it: one the owner held back at the gate reads as held, a failed publish as failed. */
export function releaseStatusOf(release: Release): (typeof RELEASE_STATUS)[Release['state']] {
  return release.state === 'awaiting_gate' && release.notYet ? { word: 'Held', tone: 'held', sub: 'held back' } : RELEASE_STATUS[release.state];
}

/** A step bar segment's solid fill, in the same signal colour its tone's dot uses (a pending one `bg-border`: `bg-muted` is the card's own colour). */
const SEGMENT: Readonly<Record<StatusTone, string>> = {
  planned: 'bg-border', queued: 'bg-muted-foreground', building: 'bg-info motion-safe:animate-pulse', retrying: 'bg-info',
  review: 'bg-info', needs_user: 'bg-warning', held: 'bg-muted-foreground', completed: 'bg-success',
  released: 'bg-released', failed: 'bg-destructive', archived: 'bg-muted-foreground',
};

export const milestoneName = (release: Release): string => (release.milestoneCode === null ? release.milestoneTitle : `${release.milestoneCode} · ${release.milestoneTitle}`);
/** What the summary must still say: the publish phase while it ships, why it failed, or that it is held back. */
function noticesOf(release: Release): readonly ReactNode[] {
  return [
    release.state === 'running' && release.publishPhase != null && <p key="phase" role="status" className="text-muted-foreground">{PUBLISH_PHASE_LABEL[release.publishPhase]}</p>,
    release.state === 'held' && <p key="failed" className="text-destructive">{`Release failed: ${release.lastError?.trim() || 'no reason was recorded'}`}</p>,
    release.notYet && <p key="held" className="text-muted-foreground">{release.notYetNote === null ? 'Held back for now.' : `Held back: ${release.notYetNote}`}</p>,
  ].filter((notice) => notice !== false);
}

export const hasReleaseNotice = (release: Release): boolean => noticesOf(release).length > 0;

export function ReleaseNotices({ release }: { readonly release: Release }) {
  return <>{noticesOf(release)}</>;
}

/** Runs one release action at a time, so every button waits on it and a refusal shows under them. */
export function useReleaseAction() {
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

/** A run's steps as one segmented bar, each segment in its step's status tone and labelled with its name. */
export function StepBar({ steps }: { readonly steps: Release['steps'] }) {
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

type TrackSteps = ComponentProps<typeof S1StepTrack>['steps'];

const TRACK_STATE: Readonly<Record<Release['steps'][number]['status'], TrackSteps[number]['state']>> = {
  pending: 'pending', running: 'active', succeeded: 'done', failed: 'failed', waiting: 'needs_user',
};

/** A release's steps as the `StepTrack`'s: each step's name in sentence case, in the state its status maps to. */
export const stepTrackOf = (steps: Release['steps']): TrackSteps => steps.map((step) => ({ label: step.name.charAt(0).toUpperCase() + step.name.slice(1), state: TRACK_STATE[step.status] }));

interface NoteFormProps {
  /** What the button that sends it reads. */
  readonly confirm: string;
  /** What the note is asked for: the note field's name. */
  readonly prompt: string;
  /** The note may be left empty. */
  readonly optional?: boolean;
  readonly busy: boolean;
  /** Its buttons are 44px tall: a phone's sticky footer. */
  readonly touch?: boolean;
  readonly onSend: (note: string) => void;
  readonly onCancel: () => void;
}

/** A note field that sends its note trimmed (a required one only once written), or is cancelled. */
export function NoteForm({ confirm, prompt, optional = false, busy, touch = false, onSend, onCancel }: NoteFormProps) {
  const [note, setNote] = useState('');
  const trimmed = note.trim();
  const size = touch ? 'touch' : 'sm';
  return (
    <div className="flex w-full flex-col gap-1.5">
      <Textarea aria-label={prompt} placeholder={prompt} rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
      <div className="flex gap-1.5">
        <Button size={size} variant="primary" className="cursor-pointer" disabled={busy || (!optional && trimmed === '')} onClick={() => onSend(trimmed)}>{confirm}</Button>
        <Button size={size} variant="ghost" className="cursor-pointer" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
