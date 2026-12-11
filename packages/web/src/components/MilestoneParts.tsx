import { isDone, type SliceStatus } from '@relay-v3/contract';
import { ArchiveIcon, MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Modal } from '../ui/modal';
import { Progress } from '../ui/progress';
import { SliceStatusDot } from '../ui/status-dot';
import { Toast } from '../ui/toast';
import { AttachmentChips } from './RecordAttachments';
import { ago, statusOf, type Milestone, type Plan } from './WorkBoard';
import { messageOf } from '../transport/error';

/**
 * What the Roadmap's desktop and phone layouts share about a milestone: its progress, its `⋯` menu that archives it
 * (refused while work of it is in flight, confirmed while planned work remains), the Undo that follows, and the
 * archived milestones with Unarchive.
 */

/** How a linked slice row or milestone stands out: calm, from the highlight tokens, over its usual border and fill. */
export const HIGHLIGHT = 'border-primary/50 bg-primary/8 ring-1 ring-primary/30';

const name = (milestone: Milestone) => (milestone.code === null ? milestone.title : `${milestone.code} · ${milestone.title}`);

/** The records attached to a milestone as calm header chips (each reaches all its slices), with the reason a failed detach or open gives. */
export function MilestoneAttachments({ projectId, milestone }: { readonly projectId: string; readonly milestone: Milestone }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <AttachmentChips
        variant="header" projectId={projectId} target={{ target: 'milestone', milestoneId: milestone.milestoneId }} attachments={milestone.attachments ?? []}
        targetLabel={name(milestone)} onError={setError}
      />
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** Merged of all, as a bar and words; with `dots`, a dot per slice in roadmap order. */
export function MilestoneProgress({ milestone, dots = false }: { readonly milestone: Milestone; readonly dots?: boolean }) {
  const statuses = milestone.slices.map((slice) => statusOf(slice));
  const merged = statuses.filter(isDone).length;
  const total = statuses.length;
  return (
    <span className="flex min-w-0 flex-col gap-1.5">
      <span className="flex items-center gap-2">
        <Progress value={total === 0 ? 0 : (merged / total) * 100} aria-label={`${merged} of ${total} merged`} className="h-1 w-24" />
        <span className="font-mono text-[11px] text-muted-foreground">{merged}/{total} merged</span>
      </span>
      {dots && total > 0 && (
        <span aria-hidden className="flex flex-wrap gap-1">
          {statuses.map((status, at) => <SliceStatusDot key={at} kind={status.kind} size="xs" />)}
        </span>
      )}
    </span>
  );
}

/**
 * Kinds that never stop an archive: nothing of them is queued or running. This only mirrors the server's refusal to
 * explain it early; the server stays the authority (it also refuses a milestone with open releases), and its reason
 * shows in the toast.
 */
const SETTLED = new Set<SliceStatus['kind']>(['planned', 'merged', 'released']);

/** The milestone's `⋯`: Archive, disabled with its reason while slices are in flight, confirmed while planned slices remain. */
export function MilestoneMenu({ milestone, onArchive }: { readonly milestone: Milestone; readonly onArchive: (milestone: Milestone) => void }) {
  const [confirming, setConfirming] = useState(false);
  const kinds = milestone.slices.map((slice) => statusOf(slice).kind);
  const inFlight = kinds.filter((kind) => !SETTLED.has(kind)).length;
  const planned = kinds.filter((kind) => kind === 'planned').length;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant="ghost" aria-label={`${name(milestone)} actions`} className="size-8 shrink-0 cursor-pointer"><MoreHorizontal /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-64">
          <DropdownMenuItem disabled={inFlight > 0} onSelect={() => (planned > 0 ? setConfirming(true) : onArchive(milestone))} className="flex-col items-start gap-0.5">
            <span className="flex items-center gap-2"><ArchiveIcon /> Archive milestone</span>
            {inFlight > 0 && <span className="text-xs text-muted-foreground">{inFlight} {inFlight === 1 ? 'slice is' : 'slices are'} in flight; finish or stop {inFlight === 1 ? 'it' : 'them'} first</span>}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Modal size="dialog" open={confirming} onOpenChange={setConfirming} title={`Archive ${name(milestone)}?`} description="Confirm archiving a milestone with planned slices.">
        <div className="flex flex-col gap-4 p-4 text-sm">
          <p>{planned} planned {planned === 1 ? 'slice has' : 'slices have'} not been built. Archiving takes the milestone off the Roadmap and Board until you unarchive it.</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" className="cursor-pointer" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button className="cursor-pointer" onClick={() => (setConfirming(false), onArchive(milestone))}>Archive</Button>
          </div>
        </div>
      </Modal>
    </>
  );
}

/** The archived milestones as `roadmap.get({ archived: 'only' })` answers, read only while shown and again on `reload`. */
export interface ArchivedPlan {
  readonly plan: Plan | null;
  readonly error: string | null;
  readonly reload: () => void;
}

const UNREAD = { plan: null, error: null } as const;

export function useArchivedPlan(projectId: string, shown: boolean): ArchivedPlan {
  const socket = useTransport();
  const [read, setRead] = useState<{ readonly plan: Plan | null; readonly error: string | null }>(UNREAD);
  const [version, setVersion] = useState(0);
  const [wasShown, setWasShown] = useState(shown);
  // Hidden, the last list is dropped: it is stale by the time the scope is shown again, so it reads as loading until the new read lands.
  if (wasShown !== shown) {
    setWasShown(shown);
    if (!shown) setRead(UNREAD);
  }
  useEffect(() => {
    if (!shown) return undefined;
    let current = true;
    socket.call('roadmap.get', { archived: 'only' }, projectId).then(
      (plan) => current && setRead({ plan, error: null }),
      (failure: unknown) => current && setRead((was) => ({ plan: was.plan, error: messageOf(failure) })),
    );
    return () => void (current = false);
  }, [socket, projectId, shown, version]);
  const reload = useCallback(() => setVersion((was) => was + 1), []);
  return { ...read, reload };
}

/**
 * Archiving and unarchiving with its outcome: the milestone just archived (for Undo) or why the change was refused.
 * `onChanged` follows every change, so a list of archived milestones reads again.
 */
export function useMilestoneArchive(projectId: string, onChanged: () => void) {
  const socket = useTransport();
  const [archived, setArchived] = useState<Milestone | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const set = async (milestone: Milestone, archive: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    if (archive) setArchived(null);
    try {
      await socket.call('roadmap.archiveMilestone', { milestoneId: milestone.milestoneId, archived: archive }, projectId);
      setArchived(archive ? milestone : null);
      onChanged();
    } catch (failure) {
      setArchived(null);
      setError(messageOf(failure));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return {
    archived,
    error,
    busy,
    archive: (milestone: Milestone) => void set(milestone, true),
    unarchive: (milestone: Milestone) => void set(milestone, false),
    dismiss: () => (setArchived(null), setError(null)),
  };
}

export type MilestoneArchive = ReturnType<typeof useMilestoneArchive>;

/** After an archive, `Archived M6 · Work screen` with Undo; after a refusal, why. Stays until acted on or dismissed. */
export function ArchiveToast({ changes }: { readonly changes: MilestoneArchive }) {
  const { archived, error, busy, unarchive, dismiss } = changes;
  if (archived === null && error === null) return null;
  return (
    <Toast
      tone={archived === null ? 'error' : 'neutral'}
      onDismiss={dismiss}
      action={archived !== null && <Button size="sm" variant="outline" disabled={busy} className="cursor-pointer" onClick={() => unarchive(archived)}>Undo</Button>}
    >
      {archived === null ? error : `Archived ${name(archived)}`}
    </Toast>
  );
}

/** The archived milestones, newest archived first, each with its progress, when it was archived and Unarchive. */
export function ArchivedMilestones({ archived, busy, onUnarchive }: { readonly archived: ArchivedPlan; readonly busy: boolean; readonly onUnarchive: (milestone: Milestone) => void }) {
  const { plan, error } = archived;
  return (
    <div className="flex flex-col gap-2">
      {/* A failed re-read keeps the last list, so the error shows above it too. */}
      {error !== null && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
      {plan === null ? (error === null && <p className="text-[13px] text-muted-foreground">Loading archived milestones…</p>)
        : plan.milestones.length === 0 ? <p className="text-[13px] text-muted-foreground">No archived milestones.</p>
        : (
          <ul aria-label="Archived milestones" className="flex flex-col gap-2">
            {plan.milestones.map((milestone) => (
              <li key={milestone.milestoneId} className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-3">
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="flex min-w-0 items-center gap-2">
                    {milestone.code !== null && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{milestone.code}</span>}
                    <span className="min-w-0 truncate text-[13.5px] font-semibold">{milestone.title}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <MilestoneProgress milestone={milestone} />
                    {milestone.archivedAt !== undefined && <span className="text-xs text-muted-foreground">Archived {ago(milestone.archivedAt)}</span>}
                  </span>
                </span>
                <Button size="sm" variant="outline" disabled={busy} className="cursor-pointer" onClick={() => onUnarchive(milestone)}>Unarchive</Button>
              </li>
            ))}
          </ul>
        )}
    </div>
  );
}
