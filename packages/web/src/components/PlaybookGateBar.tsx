import type { RunId } from '@relay-v3/contract';
import { useState } from 'react';
import { Textarea } from '../ui/textarea';
import { Button } from './relay/Button';
import { redoStepOf, useAsk, type PlaybookActions, type ResolveGate } from './PlaybookRunCard';

/** Stop, disabled while asked; why it failed if it did. */
export function StopBar({ runId, stop }: { readonly runId: RunId; readonly stop: PlaybookActions['stop'] }) {
  const { busy, error, ask } = useAsk();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <Button size="sm" icon="square" disabled={busy} onClick={() => ask(() => stop(runId))}>{busy ? 'Stopping…' : 'Stop'}</Button>
      {error !== null && <span role="alert" className="small min-w-0 break-words text-destructive">{error}</span>}
    </div>
  );
}

/**
 * The gate's answer in the drawer's sticky footer: Stop, Request changes (opens the note field; with a note it sends the
 * step before the gate back with it as feedback) and Approve (the optional note steers the steps after the gate).
 */
export function GateBar({ runId, steps, resolveGate }: { readonly runId: RunId; readonly steps: Parameters<typeof redoStepOf>[0]; readonly resolveGate: ResolveGate }) {
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);
  const [needsNote, setNeedsNote] = useState(false);
  const { busy, error, ask } = useAsk();
  const redoStep = redoStepOf(steps);
  const kept = note.trim() === '' ? undefined : note;
  const answer = (approve: boolean) => { setNeedsNote(false); ask(() => resolveGate(runId, approve, kept)); };
  const requestChanges = () => {
    if (!open) return setOpen(true);
    if (kept === undefined) return setNeedsNote(true);
    setNeedsNote(false);
    ask(() => resolveGate(runId, false, kept, true));
  };
  const problem = needsNote && redoStep !== null ? `Say what ${redoStep} should change, then send it back.` : error;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      {open && (
        <Textarea
          aria-label="Note for the next steps"
          placeholder={redoStep === null ? 'Optional: steer the steps after this gate' : `Required to request changes to ${redoStep}`}
          value={note}
          disabled={busy}
          onChange={(event) => { setNote(event.target.value); setNeedsNote(false); }}
        />
      )}
      {problem !== null && <p role="alert" className="small break-words text-destructive">{problem}</p>}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button variant="danger" size="sm" icon="square" disabled={busy} onClick={() => answer(false)}>Stop</Button>
        <span className="flex-1" />
        {redoStep !== null && <Button size="sm" icon="rotate-ccw" disabled={busy} onClick={requestChanges}>Request changes</Button>}
        <Button variant="primary" size="sm" icon="check" disabled={busy} onClick={() => answer(true)}>Approve</Button>
      </div>
    </div>
  );
}
