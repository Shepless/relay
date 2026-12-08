import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { ChatMarkdown } from './ChatMarkdown';
import { WorkTypeBadge } from './WorkTypeBadge';

/**
 * The Releases view of Work: each prepared release with its notes, steps and the owner's `Release it` / `Not yet`
 * (`release.decide`) at its gate, or why it failed and `Retry release` once held, `Dismiss` on either, the publish phase
 * while it ships, the open pull requests when the project releases through them, then the shipped ones. It follows the
 * `releases` view, so a decision shows once the engine has taken it.
 */

type Release = RpcOutput<'release.list'>['releases'][number];
type PullRequest = RpcOutput<'release.pullRequests'>['open'][number];

/** What a registry release is doing while it publishes, by its `publishPhase`. */
const PUBLISH_PHASE_LABEL: Readonly<Record<NonNullable<Release['publishPhase']>, string>> = {
  build: 'Building image…', git: 'Tagging & pushing git…', push: 'Pushing image…',
};

const STEP_TONE: Readonly<Record<string, string>> = {
  succeeded: 'bg-success', passed: 'bg-success', completed: 'bg-success', running: 'bg-primary',
  waiting: 'bg-warning', held: 'bg-warning', awaiting_gate: 'bg-warning', failed: 'bg-destructive', error: 'bg-destructive',
};

/** A run's steps as one segmented bar, each segment coloured by how its step stands and labelled with its name. */
function StepBar({ steps }: { readonly steps: readonly { readonly name: string; readonly status: string }[] }) {
  if (steps.length === 0) return null;
  return (
    <ol aria-label="Steps" className="grid gap-1" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((step) => (
        <li key={step.name} data-status={step.status} className="flex min-w-0 flex-col gap-1">
          <span aria-hidden className={cn('h-1.5 rounded-full', STEP_TONE[step.status] ?? 'bg-muted')} />
          <span className="truncate text-[11px] text-muted-foreground" title={`${step.name}: ${step.status}`}>{step.name}</span>
        </li>
      ))}
    </ol>
  );
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const NOTE_BULLETS = 5;

/** The notes' first few bullets (or lines, when they have none), still Markdown. */
function notesPreview(notes: string): string {
  const lines = notes.split('\n').filter((line) => line.trim() !== '');
  const bullets = lines.filter((line) => /^\s*[-*] /.test(line));
  return (bullets.length > 0 ? bullets : lines).slice(0, NOTE_BULLETS).join('\n');
}

/** The open pull requests, read once and only when the project releases through them. */
function useOpenPullRequests(projectId: string): { readonly open: readonly PullRequest[]; readonly error: string | null } {
  const socket = useTransport();
  const [pulls, setPulls] = useState<{ readonly open: readonly PullRequest[]; readonly error: string | null }>({ open: [], error: null });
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

/** Keyed on the project, so nothing read for one project (its releases, its pull requests) shows under another. */
export function WorkReleases({ projectId }: { readonly projectId: string }) {
  return <ProjectReleases key={projectId} projectId={projectId} />;
}

function ProjectReleases({ projectId }: { readonly projectId: string }) {
  const entry = useView({ name: 'releases', projectId });
  const value = useLastReady(entry);
  const pulls = useOpenPullRequests(projectId);
  if (value === null) {
    return entry.status === 'error' ? <p role="alert" className="text-[13px] text-destructive">{entry.message}</p> : <p className="text-[13px] text-muted-foreground">Loading releases…</p>;
  }
  const prepared = value.releases.filter((release) => release.state !== 'released');
  const shipped = value.releases.filter((release) => release.state === 'released');
  if (prepared.length === 0 && shipped.length === 0) return <p className="text-[13px] text-muted-foreground">No release has been prepared yet.</p>;
  return (
    <div className="flex flex-col gap-4 text-[13px]">
      {prepared.map((release, at) => <PreparedRelease key={release.releaseId} projectId={projectId} release={release} pulls={at === 0 ? pulls : NO_PULLS} />)}
      {shipped.length > 0 && (
        <section aria-label="Shipped" className="flex flex-col gap-1.5">
          <h3 className="text-xs tracking-[.02em] text-muted-foreground uppercase">Shipped</h3>
          <ul className="flex flex-col gap-1">
            {shipped.map((release) => (
              <li key={release.releaseId} className="flex items-center gap-2">
                {release.version !== null && <Badge variant="secondary" className="font-mono">{release.version}</Badge>}
                <span className="min-w-0 truncate">{milestoneName(release)}</span>
                {release.releasedAt !== null && <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">{new Date(release.releasedAt).toLocaleDateString()}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

const NO_PULLS = { open: [], error: null } as const;
const milestoneName = (release: Release): string => (release.milestoneCode === null ? release.milestoneTitle : `${release.milestoneCode} · ${release.milestoneTitle}`);

function PreparedRelease({ projectId, release, pulls }: { readonly projectId: string; readonly release: Release; readonly pulls: ReturnType<typeof useOpenPullRequests> }) {
  const preview = notesPreview(release.notes);
  return (
    <Card aria-label={milestoneName(release)} className="flex flex-col gap-3 border-primary/35 p-3">
      <header className="flex flex-wrap items-center gap-2">
        {release.milestoneCode !== null && <span className="font-mono text-xs text-muted-foreground">{release.milestoneCode}</span>}
        <h3 className="min-w-0 flex-1 truncate text-base font-medium">{release.milestoneTitle}</h3>
        <WorkTypeBadge slug="release" />
        {release.version !== null && <Badge variant="secondary" className="font-mono">{release.version}</Badge>}
      </header>
      {preview !== '' && <ChatMarkdown text={preview} streaming={false} renderCard={() => null} />}
      <StepBar steps={release.steps} />
      {release.state === 'running' && release.publishPhase != null && <p role="status" className="text-muted-foreground">{PUBLISH_PHASE_LABEL[release.publishPhase]}</p>}
      {pulls.error !== null && <p className="text-xs text-muted-foreground">{pulls.error}</p>}
      {pulls.open.length > 0 && (
        <ul aria-label="Open pull requests" className="flex flex-col gap-1">
          {pulls.open.map((pull) => (
            <li key={pull.number} className="flex items-center gap-2">
              <a href={pull.url} target="_blank" rel="noreferrer" className="font-mono text-xs text-primary hover:underline">#{pull.number}</a>
              <span className="min-w-0 truncate">{pull.title}</span>
            </li>
          ))}
        </ul>
      )}
      {release.notYet && <p className="text-muted-foreground">{release.notYetNote === null ? 'Held back for now.' : `Held back: ${release.notYetNote}`}</p>}
      {release.state === 'awaiting_gate' && <Decision projectId={projectId} release={release} />}
      {release.state === 'held' && <HeldRelease projectId={projectId} release={release} />}
    </Card>
  );
}

/** A release a failed step held: why it failed, and the owner's retry from that step (`pipeline.retry`). */
function HeldRelease({ projectId, release }: { readonly projectId: string; readonly release: Release }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true);
    setError(null);
    await socket.call('pipeline.retry', { target: 'milestone', milestoneId: release.milestoneId }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  return (
    <>
      <p className="text-destructive">{`Release failed: ${release.lastError?.trim() || 'no reason was recorded'}`}</p>
      <div className="flex flex-wrap items-start gap-1.5">
        <Button size="sm" className="cursor-pointer" disabled={busy} onClick={() => void retry()}>Retry release</Button>
        <Dismiss projectId={projectId} release={release} busy={busy} onError={setError} />
      </div>
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </>
  );
}

/** The owner's go, or a hold with an optional note; once held, only the go is left. */
function Decision({ projectId, release }: { readonly projectId: string; readonly release: Release }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (decision: 'go' | 'notYet', note = '') => {
    setBusy(true);
    setError(null);
    await socket
      .call('release.decide', { milestoneId: release.milestoneId, decision, ...(note === '' ? {} : { note }) }, projectId)
      .catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  return (
    <>
      <div className="flex flex-wrap items-start gap-1.5">
        <Button size="sm" className="cursor-pointer" disabled={busy} onClick={() => void decide('go')}>Release it</Button>
        {!release.notYet && <NoteAction label="Not yet" confirm="Hold it back" prompt="Why not yet (optional)" optional busy={busy} onSend={(note) => void decide('notYet', note)} />}
        <Dismiss projectId={projectId} release={release} busy={busy} onError={setError} />
      </div>
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </>
  );
}

/** Drops an open release the owner no longer wants (`release.decide` with `dismiss`); only offered at the gate or once held. */
function Dismiss({ projectId, release, busy, onError }: { readonly projectId: string; readonly release: Release; readonly busy: boolean; readonly onError: (error: string | null) => void }) {
  const socket = useTransport();
  const [dismissing, setDismissing] = useState(false);
  const dismiss = async () => {
    setDismissing(true);
    onError(null);
    await socket.call('release.decide', { milestoneId: release.milestoneId, decision: 'dismiss' }, projectId).catch((failure: unknown) => onError(messageOf(failure)));
    setDismissing(false);
  };
  return <Button size="sm" variant="ghost" className="cursor-pointer" disabled={busy || dismissing} onClick={() => void dismiss()}>Dismiss</Button>;
}

interface NoteActionProps {
  readonly label: string;
  /** What the button that sends it reads. */
  readonly confirm: string;
  /** What the note is asked for: the note field's name. */
  readonly prompt: string;
  /** The note may be left empty. */
  readonly optional?: boolean;
  readonly busy: boolean;
  readonly onSend: (note: string) => void;
}

/** An outline button that first asks for a note, then sends it trimmed (a required one only once written). */
export function NoteAction({ label, confirm, prompt, optional = false, busy, onSend }: NoteActionProps) {
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  if (!asking) return <Button size="sm" variant="outline" className="cursor-pointer" disabled={busy} onClick={() => setAsking(true)}>{label}</Button>;
  const trimmed = note.trim();
  return (
    <div className="flex w-full flex-col gap-1.5">
      <Textarea aria-label={prompt} placeholder={prompt} rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
      <div className="flex gap-1.5">
        <Button size="sm" className="cursor-pointer" disabled={busy || (!optional && trimmed === '')} onClick={() => onSend(trimmed)}>{confirm}</Button>
        <Button size="sm" variant="ghost" className="cursor-pointer" onClick={() => setAsking(false)}>Cancel</Button>
      </div>
    </div>
  );
}
