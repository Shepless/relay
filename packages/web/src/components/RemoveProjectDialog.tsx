import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { Button } from './relay/Button';
import { Checkbox } from './relay/Form';
import { Icon } from './relay/Icon';

/** The project a removal is asked about. */
export interface RemoveTarget {
  readonly projectId: string;
  readonly title?: string | null | undefined;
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
  const heading = target.title ? `Remove ${target.title}?` : 'Remove project?';
  const remove = () => {
    setBusy(true);
    setFailure(null);
    socket.call('global.projects.remove', { projectId: target.projectId, deleteFiles }).then(onClose, (error: unknown) => {
      setFailure(`Remove failed: ${messageOf(error)}`);
      setBusy(false);
    });
  };
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && !busy && onClose()} title={heading} description="Remove this project from Relay">
      <div role="alertdialog" aria-label={heading} className="flex flex-col gap-3 px-4 py-3 text-sm">
        <p className="text-[13px] leading-5 text-muted-foreground">Relay stops tracking this project and drops its records.</p>
        <p className="truncate rounded-sm bg-track px-2.5 py-1.5 font-mono text-xs text-muted-foreground" title={target.path ?? undefined}>
          {target.path ?? 'Path not known'}
        </p>
        <Checkbox checked={deleteFiles} onCheckedChange={setDeleteFiles} disabled={busy}>Delete project files</Checkbox>
        {deleteFiles && (
          <p className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-[18px] text-destructive">
            <Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 wrap-anywhere">Every file in this folder is deleted for good, including uncommitted work.</span>
          </p>
        )}
        {failure !== null && (
          <p role="alert" className="flex items-start gap-2 text-xs leading-[18px] text-destructive">
            <Icon name="circle-alert" size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 wrap-anywhere">{failure}</span>
          </p>
        )}
      </div>
      <div className="flex gap-2 border-t border-hairline px-4 py-3 max-md:pb-5 max-md:[&>button]:flex-1 md:justify-end">
        <Button autoFocus disabled={busy} onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={busy} onClick={remove}>{busy ? 'Removing…' : deleteFiles ? 'Remove and delete files' : 'Remove'}</Button>
      </div>
    </Modal>
  );
}
