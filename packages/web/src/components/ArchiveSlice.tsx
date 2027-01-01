import { OwnerSurface } from './relay/OwnerSurface';
import type { SliceId, SliceStatus, RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { ConfirmModal } from '../ui/modal';
import { plainTitle } from './display-subject';
import { Button } from './relay/Button';
import { FlatGroup, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { ago, type Plan } from './work-index';

/**
 * Archiving a slice or quick task from the Work screen, and the archived ones with Restore. A slice that never ran
 * archives at once; a stopped or held one has an unfinished workspace, so it asks first and sends `stopIfActive`.
 */

export const ARCHIVE_WARNING = 'This stops the build and discards its unfinished workspace. You can restore the slice from Archived, but not its unfinished changes.';

/** How `status` archives: null when it cannot from here (running, queued or finished), else whether the workspace is discarded. */
export function archiveOf(status: SliceStatus): { readonly discards: boolean } | null {
  if (status.kind === 'planned') return { discards: false };
  return status.kind === 'stopped' || status.kind === 'held' ? { discards: true } : null;
}

/** Calls `roadmap.archiveSlice`; `onError` hears the reason it was refused. */
function useArchiveCall(projectId: string) {
  const socket = useTransport();
  return (sliceId: SliceId, archived: boolean, discards = false) =>
    socket.call('roadmap.archiveSlice', { sliceId, archived, ...(archived && discards ? { stopIfActive: true } : {}) }, projectId);
}

interface ButtonProps {
  readonly projectId: string;
  readonly sliceId: SliceId;
  readonly title: string;
  readonly status: SliceStatus;
  readonly onError: (error: RenderedSurface | null) => void;
}

/** `Archive` for a row, confirmed first while it would discard a workspace; nothing for a slice that cannot archive. */
export function ArchiveSliceButton({ projectId, sliceId, title, status, onError }: ButtonProps) {
  const archive = useArchiveCall(projectId);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const how = archiveOf(status);
  if (how === null) return null;
  const run = async () => {
    setConfirming(false);
    setBusy(true);
    onError(null);
    await archive(sliceId, true, how.discards).catch((failure: unknown) => onError(describeSurface(failure)));
    setBusy(false);
  };
  return (
    // a click here, or in its dialog, must not also open the row around it
    <span className="contents" onClick={(event) => event.stopPropagation()}>
      <Button variant="ghost" size="sm" icon="archive" disabled={busy} onClick={() => (how.discards ? setConfirming(true) : void run())}>Archive</Button>
      <ConfirmModal open={confirming} title={`Archive ${plainTitle(title)}?`} message={ARCHIVE_WARNING} action="Stop and archive" onCancel={() => setConfirming(false)} onConfirm={() => void run()} />
    </span>
  );
}

type ArchivedSlice = NonNullable<Plan['archivedQuickTasks']>[number];

function ArchivedRows({ label, rows, busy, onRestore }: { readonly label: string; readonly rows: readonly ArchivedSlice[]; readonly busy: boolean; readonly onRestore: (sliceId: SliceId) => void }) {
  if (rows.length === 0) return null;
  return (
    <FlatGroup label={label} count={rows.length}>
      <FlatList aria-label={label}>
        {rows.map((row) => (
          <FlatListRow key={row.sliceId} data-slice={row.sliceId}>
            <StatusRow
              tone="archived"
              title={plainTitle(row.title)}
              cue={row.archivedAt === undefined ? null : `Archived ${ago(row.archivedAt)}`}
              actions={<Button size="sm" disabled={busy} onClick={() => onRestore(row.sliceId)}>Restore</Button>}
            />
          </FlatListRow>
        ))}
      </FlatList>
    </FlatGroup>
  );
}

/** The archived slices of live milestones and the archived quick tasks, each with Restore; `onChanged` reads the archive again. */
export function ArchivedSlices({ projectId, plan, onChanged }: { readonly projectId: string; readonly plan: Plan | null; readonly onChanged: () => void }) {
  const archive = useArchiveCall(projectId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const slices = plan?.archivedSlices ?? [];
  const quick = plan?.archivedQuickTasks ?? [];
  if (slices.length + quick.length === 0) return null;
  const restore = async (sliceId: SliceId) => {
    setBusy(true);
    setError(null);
    await archive(sliceId, false).then(onChanged, (failure: unknown) => setError(describeSurface(failure)));
    setBusy(false);
  };
  return (
    <>
      {error !== null && <OwnerSurface variant="inline" className="mb-2" surface={error} />}
      <ArchivedRows label="Archived slices" rows={slices} busy={busy} onRestore={(id) => void restore(id)} />
      <ArchivedRows label="Archived quick tasks" rows={quick} busy={busy} onRestore={(id) => void restore(id)} />
    </>
  );
}
