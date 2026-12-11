import { useState } from 'react';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Modal } from '../ui/modal';
import { messageOf } from '../transport/error';

/** The project a removal is asked about. */
export interface RemoveTarget {
  readonly projectId: string;
  readonly path: string | null;
}

/**
 * Asks before removing a project from Relay: its records go and its folder stays unless the owner ticks otherwise. A
 * failure is said inside the dialog, which stays open; `null` shows nothing, and each target starts unticked.
 */
export function RemoveProjectDialog({ target, onClose }: { readonly target: RemoveTarget | null; readonly onClose: () => void }) {
  return target === null ? null : <RemoveAsk key={target.projectId} target={target} onClose={onClose} />;
}

function RemoveAsk({ target, onClose }: { readonly target: RemoveTarget; readonly onClose: () => void }) {
  const socket = useTransport();
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const remove = () => {
    setBusy(true);
    setFailure(null);
    socket.call('global.projects.remove', { projectId: target.projectId, deleteFiles }).then(onClose, (error: unknown) => {
      setFailure(`Remove failed: ${messageOf(error)}`);
      setBusy(false);
    });
  };
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && !busy && onClose()} title="Remove project?" description="Remove this project from Relay">
      <div className="flex flex-col gap-3 px-4 py-3 text-sm">
        <p>Relay stops tracking this project and drops its records.</p>
        <label className="flex items-center gap-2">
          <Checkbox checked={deleteFiles} onCheckedChange={setDeleteFiles} disabled={busy} />
          Delete project files
        </label>
        <p className="truncate font-mono text-xs text-muted-foreground" title={target.path ?? undefined}>{target.path ?? 'Path not known'}</p>
        {deleteFiles && <p className="text-destructive">Every file in this folder is deleted for good.</p>}
        {failure !== null && <p role="alert" className="text-destructive">{failure}</p>}
      </div>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button size="sm" variant="outline" autoFocus disabled={busy} onClick={onClose}>Cancel</Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={remove}>{busy ? 'Removing…' : deleteFiles ? 'Remove and delete files' : 'Remove'}</Button>
      </div>
    </Modal>
  );
}
