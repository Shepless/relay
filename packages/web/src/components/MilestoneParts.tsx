import { OwnerSurface } from './relay/OwnerSurface';
import type { SliceStatus, RenderedSurface } from '@relay-v3/contract';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { Toast } from '../ui/toast';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Progress } from './relay/Form';
import { ActionMenu } from './relay/Menu';
import { EmptyState, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { ArchivedSlices } from './ArchiveSlice';
import { AttachmentLine } from './RecordAttachments';
import { ago, milestoneProgress, PullContext, statusOf, type Milestone, type Plan } from './work-index';
import { describeSurface } from '../transport/error';

/**
 * What the Roadmap's desktop and phone layouts share about a milestone: its progress, its `⋯` menu that archives it
 * (refused while work of it is in flight, confirmed while planned work remains), the Undo that follows, and the
 * archived milestones with Unarchive.
 */

/** How a linked slice row or milestone stands out: calm, from the highlight tokens, over its usual border and fill. */
export const HIGHLIGHT = 'border-primary/50 bg-primary/8 ring-1 ring-inset ring-primary/30';

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A milestone's code when it adds something beyond the title; skips slug codes that repeat it (e.g. `side-requests` / `Side Requests`). */
export function shownMilestoneCode({ code, title }: Pick<Milestone, 'code' | 'title'>): string | null {
  if (code === null) return null;
  return normalize(code) === normalize(title) ? null : code;
}

const name = (milestone: Milestone) => {
  const code = shownMilestoneCode(milestone);
  return code === null ? milestone.title : `${code} · ${milestone.title}`;
};

/** The records attached to a milestone as calm header chips (each reaches all its slices), with the reason a failed detach or open gives. */
export function MilestoneAttachments({ projectId, milestone, readOnly = false }: { readonly projectId: string; readonly milestone: Milestone; readonly readOnly?: boolean }) {
  const [error, setError] = useState<RenderedSurface | null>(null);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <AttachmentLine
        variant="milestone" projectId={projectId} target={{ target: 'milestone', milestoneId: milestone.milestoneId }} attachments={milestone.attachments ?? []}
        targetLabel={name(milestone)} readOnly={readOnly} onError={setError}
      />
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
    </div>
  );
}

/** Local completion, as a bar and words; `thin` is the phone row's 3px bar that fills the line. */
export function MilestoneProgress({ milestone, thin = false }: { readonly milestone: Milestone; readonly thin?: boolean }) {
  const lookup = useContext(PullContext);
  const { complete, total, label } = milestoneProgress(milestone);
  const linked = milestone.prNumber != null || !!milestone.prUrl;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1 text-xs tabular-nums text-muted-foreground">
      {total === 0 ? <span>No slices planned</span> : (
        <span className="flex min-w-0 items-center gap-2">
          <Progress value={(complete / total) * 100} className={thin ? 'h-[3px] min-w-0 flex-1' : 'w-24 shrink-0'} />
          <span className="whitespace-nowrap">{label}</span>
        </span>
      )}
      {linked && <span className="whitespace-normal wrap-anywhere">
        {milestone.prNumber == null ? 'PR' : `#${milestone.prNumber}`} · {lookup(milestone).words}
      </span>}
    </span>
  );
}

/**
 * Kinds that never stop an archive: nothing of them is queued or running. This only mirrors the server's refusal to
 * explain it early; the server stays the authority (it also refuses a milestone with open releases), and its reason
 * shows in the toast.
 */
const SETTLED = new Set<SliceStatus['kind']>(['planned', 'merged', 'released']);

/**
 * The milestone's `⋯`: Archive, disabled with its count while slices are in flight, confirmed while planned slices remain.
 * `touch` is the phone header's quiet ghost icon, the small size that is drawn 32px with a 44x44 tap area.
 */
export function MilestoneMenu({ milestone, onArchive, touch = false }: { readonly milestone: Milestone; readonly onArchive: (milestone: Milestone) => void; readonly touch?: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const kinds = milestone.slices.map((slice) => statusOf(slice).kind);
  const inFlight = kinds.filter((kind) => !SETTLED.has(kind)).length;
  const planned = kinds.filter((kind) => kind === 'planned').length;
  return (
    <>
      <ActionMenu
        label={`${name(milestone)} actions`}
        variant={touch ? 'ghost' : 'outline'}
        size={touch ? 'sm' : 'md'}
        items={[{
          id: 'archive',
          label: 'Archive milestone',
          icon: 'archive',
          disabled: inFlight > 0,
          trailing: inFlight > 0 ? <span className="text-xs text-muted-foreground">{inFlight} in flight</span> : null,
          onSelect: () => (planned > 0 ? setConfirming(true) : onArchive(milestone)),
        }]}
      />
      <Modal size="dialog" open={confirming} onOpenChange={setConfirming} title={`Archive ${name(milestone)}?`} description="Confirm archiving a milestone with planned slices.">
        <div className="flex flex-col gap-4 p-4 text-sm">
          <p>{planned} planned {planned === 1 ? 'slice has' : 'slices have'} not been built. Archiving takes the milestone off the Roadmap and Board until you unarchive it.</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => (setConfirming(false), onArchive(milestone))}>Archive</Button>
          </div>
        </div>
      </Modal>
    </>
  );
}

/** The archived milestones as `roadmap.get({ archived: 'only' })` answers, read only while shown and again on `reload`. */
export interface ArchivedPlan {
  readonly plan: Plan | null;
  readonly error: RenderedSurface | null;
  readonly reload: () => void;
}

const UNREAD = { plan: null, error: null } as const;

export function useArchivedPlan(projectId: string, shown: boolean): ArchivedPlan {
  const socket = useTransport();
  const [read, setRead] = useState<{ readonly plan: Plan | null; readonly error: RenderedSurface | null }>(UNREAD);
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
      (failure: unknown) => current && setRead((was) => ({ plan: was.plan, error: describeSurface(failure) })),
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
  const [error, setError] = useState<RenderedSurface | null>(null);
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
      setError(describeSurface(failure));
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
  if (error !== null) {
    return (
      <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[60] w-[min(28rem,calc(100vw-1.5rem))] -translate-x-1/2">
        <OwnerSurface variant="toast" surface={error} onDismiss={dismiss} />
      </div>
    );
  }
  if (archived === null) return null;
  return (
    <Toast onDismiss={dismiss} action={<Button size="sm" disabled={busy} onClick={() => unarchive(archived)}>Undo</Button>}>
      {`Archived ${name(archived)}`}
    </Toast>
  );
}

export function PlanError({ surface, retry }: { readonly surface: RenderedSurface; readonly retry: () => void }) {
  return (
    <div className="min-w-0 px-4 py-2">
      <OwnerSurface variant="inline" surface={surface} onRetry={retry} />
    </div>
  );
}

/** The archived milestones, newest archived first, each with its progress, when it was archived and Unarchive. */
export function ArchivedMilestones({ projectId, archived, busy, onUnarchive }: { readonly projectId: string; readonly archived: ArchivedPlan; readonly busy: boolean; readonly onUnarchive: (milestone: Milestone) => void }) {
  const { plan, error } = archived;
  return (
    <>
      {/* A failed re-read keeps the last list, so the error shows above it too. */}
      {error !== null && <PlanError surface={error} retry={archived.reload} />}
      {plan === null ? (error === null && <Skeleton className="h-14 w-full" />)
        : plan.milestones.length === 0 && !plan.archivedSlices?.length && !plan.archivedQuickTasks?.length ? <EmptyState size="page" icon="archive" title="No archived milestones" description="A milestone you archive from the Roadmap waits here until you unarchive it." />
        : (
          <>
          {plan.milestones.length > 0 && <FlatList aria-label="Archived milestones" className="max-md:-mx-4">
            {plan.milestones.map((milestone) => (
              <FlatListRow key={milestone.milestoneId}>
                <StatusRow
                  tone="archived"
                  code={shownMilestoneCode(milestone)}
                  title={milestone.title}
                  meta={<MilestoneProgress milestone={milestone} />}
                  cue={milestone.archivedAt === undefined ? null : `Archived ${ago(milestone.archivedAt)}`}
                  actions={<Button size="sm" disabled={busy} onClick={() => onUnarchive(milestone)}>Unarchive</Button>}
                />
              </FlatListRow>
            ))}
          </FlatList>}
          <ArchivedSlices projectId={projectId} plan={plan} onChanged={archived.reload} />
          </>
        )}
    </>
  );
}
