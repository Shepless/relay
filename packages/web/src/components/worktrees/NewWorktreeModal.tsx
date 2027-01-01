import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Modal } from '../../ui/modal';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Textarea } from '../relay/Form';
import { PAIRING_AGENT } from './worktree-state';

interface NewWorktreeModalProps {
  readonly projectId: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onStarted: (sessionId: SessionId) => void;
}

/**
 * Starts a pairing workspace: opens the conversation, gives it its own copy of the project, then sends the first
 * message (so the agent never replies before the copy exists). Each step is kept once done, so a retry after a failure
 * resumes instead of opening a second conversation.
 */
export function NewWorktreeModal({ projectId, open, onClose, onStarted }: NewWorktreeModalProps) {
  const socket = useTransport();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const progress = useRef<{ sessionId: SessionId | null; workspace: boolean }>({ sessionId: null, workspace: false });
  const start = async () => {
    const intent = text.trim();
    if (intent === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      const done = progress.current;
      done.sessionId ??= (await socket.call('chat.open', { kind: 'agent', agent: PAIRING_AGENT }, projectId)).sessionId;
      if (!done.workspace) {
        await socket.call('git.workspace', { op: 'start', sessionId: done.sessionId }, projectId);
        done.workspace = true;
      }
      await socket.call('chat.send', { kind: 'message', sessionId: done.sessionId, text: intent }, projectId);
      progress.current = { sessionId: null, workspace: false };
      setText('');
      onStarted(done.sessionId);
    } catch (failure) {
      setError(describeSurface(failure));
    }
    setBusy(false);
  };
  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && !busy && onClose()} title="New worktree" description="Start a worktree: an agent works on its own copy of the project while you watch."
      footer={<Button variant="primary" loading={busy} disabled={text.trim() === ''} onClick={() => void start()}>Start worktree</Button>}>
      <div className="flex flex-col gap-3 p-4">
        <Textarea autoFocus rows={4} aria-label="What do you want to work on?" placeholder="What do you want to work on?" value={text} readOnly={busy} onChange={(event) => setText(event.target.value)} />
        <p className="small text-muted-foreground">Relay makes a separate copy and names the branch for you.</p>
        {error !== null && <OwnerSurface variant="inline" surface={error} />}
      </div>
    </Modal>
  );
}
