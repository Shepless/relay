import type { RpcOutput } from '@relay-v3/contract';
import { useState } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { STEP_STATUS_TONE, type StatusTone } from '../ui/status-dot';
import { Textarea } from '../ui/textarea';
import { messageOf } from '../transport/error';

/**
 * Release presentation shared by the Releases screen and Lead Chat's release card: the status words, the step bar, the
 * notices, the note form and the action runner, so a release reads the same wherever it shows.
 */

export type Release = RpcOutput<'release.list'>['releases'][number];

/** What a registry release is doing while it publishes, by its `publishPhase`. */
const PUBLISH_PHASE_LABEL: Readonly<Record<NonNullable<Release['publishPhase']>, string>> = {
  build: 'Building image…', git: 'Tagging & pushing git…', push: 'Pushing image…',
};

/** A release's one status word and tone: being prepared and publishing both read as releasing, a held one as failed. */
export const RELEASE_STATUS: Readonly<Record<Release['state'], { readonly word: string; readonly tone: StatusTone; readonly sub: string }>> = {
  awaiting_gate: { word: 'Awaiting you', tone: 'needs_user', sub: 'ready to ship' },
  pending: { word: 'Releasing', tone: 'building', sub: 'preparing' },
  running: { word: 'Releasing', tone: 'building', sub: 'publishing' },
  held: { word: 'Failed', tone: 'failed', sub: 'publish failed' },
  released: { word: 'Released', tone: 'released', sub: 'shipped' },
};

/** A step bar segment's solid fill, in the same signal colour its tone's dot uses (a pending one `bg-border`: `bg-muted` is the card's own colour). */
const SEGMENT: Readonly<Record<StatusTone, string>> = {
  planned: 'bg-border', queued: 'bg-muted-foreground', building: 'bg-info motion-safe:animate-pulse', retrying: 'bg-info',
  review: 'bg-info', needs_user: 'bg-warning', held: 'bg-muted-foreground', completed: 'bg-success',
  released: 'bg-released', failed: 'bg-destructive', archived: 'bg-muted-foreground',
};

export const milestoneName = (release: Release): string => (release.milestoneCode === null ? release.milestoneTitle : `${release.milestoneCode} · ${release.milestoneTitle}`);
/** What the summary must still say: the publish phase while it ships, why it failed, or that it is held back. */
export function ReleaseNotices({ release }: { readonly release: Release }) {
  return (
    <>
      {release.state === 'running' && release.publishPhase != null && <p role="status" className="text-muted-foreground">{PUBLISH_PHASE_LABEL[release.publishPhase]}</p>}
      {release.state === 'held' && <p className="text-destructive">{`Release failed: ${release.lastError?.trim() || 'no reason was recorded'}`}</p>}
      {release.notYet && <p className="text-muted-foreground">{release.notYetNote === null ? 'Held back for now.' : `Held back: ${release.notYetNote}`}</p>}
    </>
  );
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
        <Button size={size} className="cursor-pointer" disabled={busy || (!optional && trimmed === '')} onClick={() => onSend(trimmed)}>{confirm}</Button>
        <Button size={size} variant="ghost" className="cursor-pointer" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
