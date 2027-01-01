import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Modal, ConfirmModal } from '../../ui/modal';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Textarea } from '../relay/Form';
import { Icon } from '../relay/Icon';

interface HandToLeadProps {
  readonly projectId: string;
  readonly sessionId: SessionId;
  readonly facts: { readonly branch: string; readonly files: number };
  readonly onClose: () => void;
}

const HAND_TO_LEAD_STEPS = [
  'This prototype locks while Lead inspects it. You can unlock it anytime.',
  'Lead reviews the branch and decides whether to land it or break it into clean slices.',
  'You can still inspect Preview and Diff.',
] as const;

/** What handing over does, in order, with an optional note for Lead. */
export function HandToLeadModal({ projectId, sessionId, facts, onClose }: HandToLeadProps) {
  const socket = useTransport();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const handOver = async () => {
    setBusy(true);
    setError(null);
    try {
      const said = note.trim();
      await socket.call('git.workspace', { op: 'handToLead', sessionId, ...(said === '' ? {} : { note: said }) }, projectId);
      onClose();
    } catch (failure) {
      setError(describeSurface(failure));
      setBusy(false);
    }
  };
  return (
    <Modal size="dialog" open onOpenChange={(next) => !next && !busy && onClose()} title="Hand over to Lead" description="Lead takes it from here."
      footer={<><Button disabled={busy} onClick={onClose}>Keep working</Button><Button variant="primary" loading={busy} onClick={() => void handOver()}>Hand over to Lead</Button></>}>
      <div className="flex flex-col gap-3 p-4">
        <p className="flex items-center gap-2 text-sm tabular-nums"><Icon name="git-branch" size={14} className="text-muted-foreground" /><span className="min-w-0 truncate font-mono">{facts.branch}</span><span className="shrink-0 text-muted-foreground">{facts.files} {facts.files === 1 ? 'file' : 'files'}</span></p>
        <ol className="flex flex-col gap-2">
          {HAND_TO_LEAD_STEPS.map((step, index) => (
            <li key={step} className="flex gap-2 text-sm"><span className="tabular-nums text-muted-foreground">{index + 1}.</span><span>{step}</span></li>
          ))}
        </ol>
        <Textarea rows={3} aria-label="Note for Lead" placeholder="Note for Lead (optional)" value={note} readOnly={busy} onChange={(event) => setNote(event.target.value)} />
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

/** Asks before throwing a prototype away: its branch and changes go, main is untouched. */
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
    <ConfirmModal open title="Discard this prototype?" action="Discard prototype" onCancel={onClose} onConfirm={() => void discard()}
      message={<><p>{lost}You can&apos;t undo it. Main isn&apos;t affected.</p>{error !== null && <OwnerSurface variant="inline" surface={error} />}</>} />
  );
}
