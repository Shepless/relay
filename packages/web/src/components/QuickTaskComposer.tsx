import type { RenderedSurface } from '@relay-v3/contract';
import { OwnerSurface } from './relay/OwnerSurface';
import { useEffect, useState, type FormEvent } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { attemptFor, mintKey, NO_CHECK_WARNING, type Attempt } from './quick-task-state';
import { Button, IconButton } from './relay/Button';
import { Input } from './relay/Form';

/** True once the project is known to have no check; null or a failed read says nothing. */
function useNoCheck(projectId: string): boolean {
  const socket = useTransport();
  // the project it was read for, so switching project never shows the last one's warning
  const [none, setNone] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // a failed read leaves the warning off: starting a task still answers with its own notice
    socket.call('pipeline.tests', { op: 'get' }, projectId).then((answer) => live && setNone(answer.checks.length === 0 ? projectId : null), () => undefined);
    return () => void (live = false);
  }, [socket, projectId]);
  return none === projectId;
}

interface QuickTaskComposerProps {
  readonly projectId: string;
  readonly onStarted?: (() => void) | undefined;
  /** Told when a request goes out and when it is answered, so what picks the project can hold still meanwhile. */
  readonly onSending?: ((sending: boolean) => void) | undefined;
  /** Nothing can be sent, though what is typed stays: the project is no longer there. */
  readonly blocked?: boolean;
}

function useQuickStart({ projectId, onStarted, onSending, blocked }: QuickTaskComposerProps) {
  const socket = useTransport();
  const [intent, setIntent] = useState('');
  const [hints, setHints] = useState('');
  const [last, setLast] = useState<Attempt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // what was said of one project is not said of the next; the words typed stay
  const [shownFor, setShownFor] = useState(projectId);
  if (shownFor !== projectId) {
    setShownFor(projectId);
    setError(null);
    setNotice(null);
  }
  const start = async (event: FormEvent) => {
    event.preventDefault();
    const attempt = busy || blocked ? null : attemptFor(last, intent, hints, mintKey);
    if (attempt === null) return;
    setLast(attempt);
    setBusy(true);
    onSending?.(true);
    setError(null);
    try {
      const answer = await socket.call('pipeline.build', attempt, projectId);
      setNotice(answer.notice ?? null);
      setLast(null);
      setIntent('');
      setHints('');
      onStarted?.();
    } catch (failure) {
      setError(describeSurface(failure));
    }
    setBusy(false);
    onSending?.(false);
  };
  return { intent, setIntent, hints, setHints, busy, error, notice, start };
}

/** One line that starts a standalone quick task at once: Enter or `Build`, with the files it concerns if the owner names any. */
export function QuickTaskComposer(props: QuickTaskComposerProps) {
  const { projectId, blocked = false } = props;
  const { intent, setIntent, hints, setHints, busy, error, notice, start } = useQuickStart(props);
  const noCheck = useNoCheck(projectId);
  const [naming, setNaming] = useState(false);
  const warning = noCheck ? NO_CHECK_WARNING : notice;
  // read-only while sending: a started task clears the line, which would take words typed for the next one with it
  return (
    <form aria-label="New quick task" onSubmit={(event) => void start(event)} className="flex shrink-0 flex-col gap-2 px-4 py-2 md:px-6">
      <div className="flex min-w-0 items-center gap-2">
        <Input className="min-w-0 flex-1" aria-label="What should change?" placeholder="Quick task: what should change?" value={intent} readOnly={busy} onChange={(event) => setIntent(event.target.value)} enterKeyHint="go" />
        <IconButton icon="folder" label="Add a folder or file" aria-expanded={naming} onClick={() => setNaming((shown) => !shown)} />
        <Button type="submit" variant="primary" loading={busy} disabled={blocked || intent.trim() === ''}>Build</Button>
      </div>
      {naming && <Input code aria-label="Files or folders" placeholder="Relative paths, separated by commas" value={hints} readOnly={busy} onChange={(event) => setHints(event.target.value)} />}
      {warning !== null && <p role="status" className="text-xs text-warning">{warning}</p>}
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
    </form>
  );
}
