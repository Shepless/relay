import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Modal, ConfirmModal } from '../../ui/modal';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { handOffWords, type HandOffTarget } from './worktree-state';

interface Facts {
  readonly branch: string;
  readonly files: number;
}

interface HandOffModalProps {
  readonly projectId: string;
  readonly sessionId: SessionId;
  readonly facts: Facts;
  readonly target: HandOffTarget;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

/** What hand-off does, in order, with the wording of where the work lands; `Hand off` locks the session. */
export function HandOffModal({ projectId, sessionId, facts, target, onClose, onDone }: HandOffModalProps) {
  const socket = useTransport();
  const words = handOffWords(target);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const handOff = async () => {
    setBusy(true);
    setError(null);
    try {
      await socket.call('git.workspace', { op: 'handOff', sessionId }, projectId);
      onDone();
    } catch (failure) {
      setError(describeSurface(failure));
      setBusy(false);
    }
  };
  const steps = [
    ['This session locks', 'You can still read it.'],
    ['Checks run', 'The same checks as any other change.'],
    ['A fresh reviewer reads it', 'If something needs you, it comes to your Inbox.'],
    [words.last, words.lastNote],
  ] as const;
  return (
    <Modal size="dialog" open onOpenChange={(next) => !next && !busy && onClose()} title="Hand off to Review & Merge" description={words.lands}
      footer={<><Button disabled={busy} onClick={onClose}>Keep working</Button><Button variant="primary" loading={busy} onClick={() => void handOff()}>Hand off</Button></>}>
      <div className="flex flex-col gap-3 p-4">
        <p className="flex items-center gap-2 text-sm tabular-nums"><Icon name="git-branch" size={14} className="text-muted-foreground" /><span className="font-mono">{facts.branch}</span><span className="text-muted-foreground">{facts.files} {facts.files === 1 ? 'file' : 'files'}</span></p>
        <p className="label">{words.lands}</p>
        <ol className="flex flex-col gap-2">
          {steps.map(([title, note], index) => (
            <li key={title} className="flex gap-2 text-sm"><span className="tabular-nums text-muted-foreground">{index + 1}.</span><span><b className="font-medium">{title}</b><span className="block text-muted-foreground">{note}</span></span></li>
          ))}
        </ol>
        {error !== null && <OwnerSurface variant="inline" surface={error} />}
      </div>
    </Modal>
  );
}

interface DiscardProps {
  readonly projectId: string;
  readonly sessionId: SessionId;
  readonly files: number;
  readonly onClose: () => void;
  readonly onDone: () => void;
}

/** Asks before throwing a worktree away: its branch and changes go, main is untouched. */
export function DiscardConfirm({ projectId, sessionId, files, onClose, onDone }: DiscardProps) {
  const socket = useTransport();
  const [error, setError] = useState<RenderedSurface | null>(null);
  const discard = async () => {
    setError(null);
    try {
      await socket.call('git.workspace', { op: 'discard', sessionId }, projectId);
      onDone();
    } catch (failure) {
      setError(describeSurface(failure));
    }
  };
  const lost = files > 0 ? `This deletes the branch and its changes to ${files} ${files === 1 ? 'file' : 'files'}. ` : 'This deletes the branch. ';
  return (
    <ConfirmModal open title="Discard this worktree?" action="Discard worktree" onCancel={onClose} onConfirm={() => void discard()}
      message={<><p>{lost}You can&apos;t undo it. Main isn&apos;t affected.</p>{error !== null && <OwnerSurface variant="inline" surface={error} />}</>} />
  );
}
