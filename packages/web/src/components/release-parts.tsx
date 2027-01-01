import { parseSurfaceDetails, renderSurface, type RenderedSurface } from '@relay-v3/contract';
import type { RpcOutput } from '@relay-v3/contract';
import { useState, type ComponentProps } from 'react';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Textarea } from '../ui/textarea';
import { describeSurface } from '../transport/error';
import type { S1StepTrack } from './StepTrack';
import { stepLabel } from './roadmap-card-model';
import { elapsed, useNow } from './SliceStepTrack';
import { StatusIcon, type StatusTone } from './relay/Status';
import { shownMilestoneCode } from './MilestoneParts';

/**
 * Release presentation shared by the Releases screen and Lead Chat's release card: the status words, the step track, the
 * notices, the note form and the action runner, so a release reads the same wherever it shows.
 */

export type Release = RpcOutput<'release.list'>['releases'][number];

/** Once git tagging or the push has started, the cut can no longer be aborted or dismissed. */
export const pastPublishPoint = (release: Release): boolean => release.publishPhase === 'git' || release.publishPhase === 'push';

/** Whether a step is the one that publishes. */
const isPublishStep = (step: Release['steps'][number]): boolean => step.name === 'publish' || step.type === 'publish';

/** Notes stay the owner's to change while the release is safe to refresh (not running, released, or at git/push). */
export const editableBeforePublish = (release: Release): boolean =>
  (release.state === 'pending' || release.state === 'awaiting_gate' || release.state === 'held') && !pastPublishPoint(release);

/** The version may still change: as the notes, and not once the publish step succeeded (a command publish records no phase), when that version is out. */
export const versionEditable = (release: Release): boolean =>
  editableBeforePublish(release) && !release.steps.some((step) => isPublishStep(step) && step.status === 'succeeded');

/** The newest shipped version in the list (newest first), null before any. */
export const latestShipped = (releases: readonly Release[] | undefined): string | null =>
  releases?.find((release) => release.releasedAt !== null)?.version ?? null;

/** What a registry release is doing while it publishes, by its `publishPhase`. */
const PUBLISH_PHASE_LABEL: Readonly<Record<NonNullable<Release['publishPhase']>, string>> = {
  build: 'Building image…', verify: 'Verifying images…', git: 'Tagging & pushing git…', push: 'Pushing image…',
};

/** How long a running release's current step has been at it, ticking; nothing when no step is running. */
export function StepElapsed({ release }: { readonly release: Release }) {
  const startedAt = release.state === 'running' ? release.steps.find((step) => step.status === 'running')?.startedAt : null;
  const now = useNow(startedAt != null);
  return startedAt == null ? null : <span className="tabular-nums">{` · ${elapsed(now - startedAt)}`}</span>;
}

/** The publish phase line while a registry release is actively publishing, or null otherwise. */
export const publishPhaseText = (release: Release): string | null =>
  release.state === 'running' && release.publishPhase != null ? release.publishDetail ?? PUBLISH_PHASE_LABEL[release.publishPhase] : null;

/** A release's one status word and tone: being prepared and publishing both read as releasing, a held one as failed. */
type Status = { readonly word: string; readonly tone: StatusTone };
const RELEASE_STATUS: Readonly<Record<Release['state'], Status>> = {
  awaiting_gate: { word: 'Awaiting you', tone: 'needs_user' },
  pending: { word: 'Releasing', tone: 'building' },
  running: { word: 'Releasing', tone: 'building' },
  held: { word: 'Failed', tone: 'failed' },
  released: { word: 'Released', tone: 'released' },
};

/** A release's one status word and tone as the Releases screen shows it: one the owner held back at the gate reads as held, a failed publish as failed. */
export function releaseStatusOf(release: Release): Status {
  return release.state === 'awaiting_gate' && release.notYet ? { word: 'Held', tone: 'held' } : RELEASE_STATUS[release.state];
}

export function ReleaseStatus({ tone, word }: Status) {
  return <span className="inline-flex items-center gap-1"><StatusIcon tone={tone} size={14} />{word}</span>;
}

export function milestoneName(release: Release): string {
  const code = shownMilestoneCode({ code: release.milestoneCode, title: release.milestoneTitle });
  return code === null ? release.milestoneTitle : `${code} · ${release.milestoneTitle}`;
}

export const STAGES = ['Verify', 'Draft', 'Approval', 'Publish'] as const;
type Stage = typeof STAGES[number];

export function stageOf(step: Release['steps'][number]): Stage {
  if (step.type === 'gate') return 'Approval';
  if (isPublishStep(step)) return 'Publish';
  return step.type === 'agent' ? 'Draft' : 'Verify';
}

export function currentStage(release: Release): Stage {
  if (release.state === 'awaiting_gate') return 'Approval';
  if (release.publishPhase != null) return 'Publish';
  const step = release.steps.find(({ status }) => status === 'running' || status === 'failed')
    ?? (release.state === 'held' ? undefined : release.steps.find(({ status }) => status === 'pending'));
  return step ? stageOf(step) : 'Verify';
}

export function ReleaseFailure({ projectId, release, busy, retry, dismiss }: {
  projectId: string; release: Release; busy: boolean; retry: () => void; dismiss: () => void;
}) {
  const stage = currentStage(release);
  const { sentence, highlights, details } = parseSurfaceDetails(release.lastError ?? '');
  const surface = renderSurface({
    code: stage === 'Publish' ? 'release.publish_failed' : stage === 'Verify' ? 'release.verify_failed' : 'release.prepare_failed',
    highlights, detail: details ?? sentence,
  });
  const locked = pastPublishPoint(release);
  const { nextStep: _nextStep, ...withoutHint } = surface;
  return (
    <OwnerSurface
      variant="inline"
      projectId={projectId}
      surface={locked ? { ...withoutHint, actions: surface.actions.filter(action => action.kind !== 'dismiss') } : surface}
      leadDraft={['Please fix release ' + (release.version ?? milestoneName(release)), surface.title, ...highlights].join('\n')}
      onRetry={busy ? undefined : retry}
      onDismiss={busy || locked ? undefined : dismiss}
    />
  );
}

export function ReleaseNotices({ release }: { readonly release: Release }) {
  const phase = publishPhaseText(release);
  return <>
    {phase !== null && <p className="text-muted-foreground"><span role="status">{phase}</span><StepElapsed release={release} /></p>}
    {release.notYet && <p className="text-muted-foreground">{release.notYetNote === null ? 'Held back for now.' : 'Held back: ' + release.notYetNote}</p>}
  </>;
}

export interface ReleaseActionState {
  readonly busy: boolean;
  readonly error: RenderedSurface | null;
}

export async function runReleaseAction(call: () => Promise<unknown>, update: (state: ReleaseActionState) => void) {
  update({ busy: true, error: null });
  try {
    await call();
    update({ busy: false, error: null });
  } catch (failure) {
    update({ busy: false, error: describeSurface(failure) });
  }
}

/** Runs one release action at a time, so every button waits on it and a refusal shows under them. */
export function useReleaseAction() {
  const [state, setState] = useState<ReleaseActionState>({ busy: false, error: null });
  return { ...state, run: (call: () => Promise<unknown>) => runReleaseAction(call, setState) };
}

type TrackSteps = ComponentProps<typeof S1StepTrack>['steps'];

const TRACK_STATE: Readonly<Record<Release['steps'][number]['status'], TrackSteps[number]['state']>> = {
  pending: 'pending', running: 'active', succeeded: 'done', failed: 'failed', waiting: 'needs_user',
};

/** A release's steps as the `StepTrack`'s: each step's name as a word (`release_gate` reads `Release gate`), in the state its status maps to. */
export const stepTrackOf = (steps: Release['steps']): TrackSteps => steps.map((step) => ({ label: stepLabel(step.name), state: TRACK_STATE[step.status] }));

interface NoteFormProps {
  /** What the button that sends it reads. */
  readonly confirm: string;
  /** What the note is asked for: the note field's name. */
  readonly prompt: string;
  /** The note may be left empty. */
  readonly optional?: boolean;
  readonly draft?: { readonly value: string; readonly onChange: (note: string) => void };
  readonly busy: boolean;
  readonly loading?: boolean;
  readonly onSend: (note: string) => void;
  readonly onCancel: () => void;
}

/** A note field that sends its note trimmed (a required one only once written), or is cancelled. */
export function NoteForm({ confirm, prompt, draft, optional = false, busy, loading = busy, onSend, onCancel }: NoteFormProps) {
  const [local, setLocal] = useState('');
  const note = draft?.value ?? local;
  const setNote = draft?.onChange ?? setLocal;
  const trimmed = note.trim();
  return (
    <div className="flex w-full flex-col gap-1.5">
      <Textarea disabled={busy} aria-label={prompt} placeholder={prompt} rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
      <div className="flex gap-1.5">
        <Button size="sm" variant="primary" loading={loading} disabled={busy || (!optional && trimmed === '')} onClick={() => onSend(trimmed)}>{confirm}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
