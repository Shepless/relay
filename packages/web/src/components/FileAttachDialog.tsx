import { type RenderedSurface, ATTACHMENT_NOTE_MAX_CHARS } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { formatBytes, type ProjectFile } from './files-grouping';
import { MENTION_SEARCH_MS } from './MentionPicker';
import type { Mention } from './composer-trigger';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';

const mentionKey = (mention: Mention): string => (mention.kind === 'milestone' ? mention.milestoneId : mention.sliceId);

type Found = { readonly status: 'loading' } | { readonly status: 'error'; readonly surface: RenderedSurface } | { readonly status: 'ready'; readonly candidates: readonly Mention[] };

/** The roadmap searched for `query`: at once for the empty query (the dialog just opened), once typing rests for any other. */
function useRoadmapSearch(projectId: string, query: string): Found {
  const socket = useTransport();
  const [found, setFound] = useState<{ readonly query: string; readonly result: Found } | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      socket.call('roadmap.search', { query, limit: 20 }, projectId).then(
        ({ candidates }) => live && setFound({ query, result: { status: 'ready', candidates } }),
        (cause: unknown) => live && setFound({ query, result: { status: 'error', surface: describeSurface(cause) } }),
      );
    }, query === '' ? 0 : MENTION_SEARCH_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [socket, projectId, query]);
  // what the last search found stays shown while the next runs, so the list never blinks between keystrokes
  return found?.result ?? { status: 'loading' };
}

interface AttachFilesDialogProps {
  readonly projectId: string;
  /** The files to attach, as record paths. */
  readonly paths: readonly string[];
  readonly onClose: () => void;
  /** Some files were attached: the list reads them again. */
  readonly onAttached: () => void;
}

/** `Attach to…`: pick a milestone or slice, add an optional note, and attach one or many files to it. */
export function AttachFilesDialog({ projectId, paths, onClose, onAttached }: AttachFilesDialogProps) {
  const socket = useTransport();
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<Mention | null>(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<{ readonly busy: boolean; readonly error: { prefix: string; surface: RenderedSurface } | null }>({ busy: false, error: null });
  const found = useRoadmapSearch(projectId, query);
  const attach = async () => {
    if (chosen === null) return;
    const trimmed = note.trim();
    const extra = trimmed === '' ? {} : { note: trimmed };
    setSending({ busy: true, error: null });
    const results = await Promise.allSettled(paths.map((path) =>
      socket.call('roadmap.attach', chosen.kind === 'milestone' ? { target: 'milestone', milestoneId: chosen.milestoneId, path, ...extra } : { target: 'slice', sliceId: chosen.sliceId, path, ...extra }, projectId)));
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed.length < results.length) onAttached();
    if (failed.length === 0) return onClose();
    setSending({ busy: false, error: { prefix: `${failed.length} of ${results.length} couldn't be attached`, surface: describeSurface(failed[0]?.reason) } });
  };
  const label = paths.length === 1 ? 'this file' : `${paths.length} files`;
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && !sending.busy && onClose()} title="Attach to…" description={`Attach ${label} to a milestone or slice`}>
      <div className="flex flex-col gap-3 px-4 py-3 text-sm">
        <Input icon="search" aria-label="Find a milestone or slice" placeholder="Milestone or slice, e.g. M72 or a title word" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
        <Candidates found={found} chosen={chosen} onChoose={setChosen} />
        <Input aria-label="Note" placeholder="Optional note, e.g. Concept 3C" maxLength={ATTACHMENT_NOTE_MAX_CHARS} value={note} onChange={(event) => setNote(event.currentTarget.value)} />
        {sending.error !== null && <OwnerSurface variant="inline" {...sending.error} />}
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <Button disabled={sending.busy} onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={chosen === null} loading={sending.busy} onClick={() => void attach()}>{`Attach ${label}`}</Button>
      </div>
    </Modal>
  );
}

function Candidates({ found, chosen, onChoose }: { readonly found: Found; readonly chosen: Mention | null; readonly onChoose: (mention: Mention) => void }) {
  if (found.status === 'error') return <OwnerSurface variant="inline" prefix="Couldn't search the roadmap" surface={found.surface} />;
  if (found.status === 'loading') return <div role="status" aria-label="Searching the roadmap" className="flex flex-col gap-1.5"><Skeleton className="h-8" /><Skeleton className="h-8 w-4/5" /></div>;
  if (found.candidates.length === 0) return <p role="status" className="text-muted-foreground">No milestone or slice matches.</p>;
  return (
    <ul aria-label="Milestones and slices" className="-mx-1 flex max-h-52 flex-col overflow-y-auto">
      {found.candidates.map((mention) => {
        const picked = chosen !== null && mentionKey(chosen) === mentionKey(mention);
        return (
          <li key={mentionKey(mention)}>
            <Button variant="ghost" aria-pressed={picked} onClick={() => onChoose(mention)} className={cn('h-auto w-full justify-start gap-2 px-2 py-1.5 font-normal', picked && 'bg-primary/12 shadow-[inset_0_0_0_1px] shadow-primary/45')}>
              <Icon name={mention.kind === 'milestone' ? 'flag' : 'layers'} size={14} className="text-muted-foreground" />
              {mention.code !== null && <span className="caption tabular-nums text-muted-foreground">{mention.code}</span>}
              <span className="min-w-0 flex-1 truncate text-left">{mention.title}</span>
              {picked && <Icon name="check" size={14} className="text-primary" />}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

interface DeleteFilesDialogProps {
  readonly projectId: string;
  readonly files: readonly ProjectFile[];
  readonly onClose: () => void;
  /** Files were deleted: the list reads them gone. */
  readonly onDeleted: () => void;
}

/** Asks before deleting one or many files, naming how many attachments on milestones and slices the delete detaches. */
export function DeleteFilesDialog({ projectId, files, onClose, onDeleted }: DeleteFilesDialogProps) {
  const socket = useTransport();
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: RenderedSurface | null }>({ busy: false, error: null });
  const detaching = files.reduce((sum, file) => sum + file.attachments.length, 0);
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const what = files.length === 1 ? (files[0]?.name ?? 'this file') : `${files.length} files`;
  const remove = () => {
    setState({ busy: true, error: null });
    socket.call('files.delete', { paths: files.map((file) => file.path) }, projectId).then(
      () => { onDeleted(); onClose(); },
      (error: unknown) => setState({ busy: false, error: describeSurface(error) }),
    );
  };
  return (
    <Modal size="dialog" open onOpenChange={(open) => !open && !state.busy && onClose()} title={`Delete ${what}?`} description="Deleting a file removes it from the project for good">
      <div className="flex flex-col gap-2 px-4 py-3 text-sm">
        <p>{`${files.length === 1 ? 'This file' : `These ${files.length} files`} (${formatBytes(bytes)}) will be deleted for good.`}</p>
        {detaching > 0 && (
          <p role="alert" className="text-warning">
            {`${detaching} ${detaching === 1 ? 'attachment' : 'attachments'} on milestones and slices will be detached.`}
          </p>
        )}
        {state.error !== null && <OwnerSurface variant="inline" prefix="Delete failed" surface={state.error} />}
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <Button autoFocus disabled={state.busy} onClick={onClose}>Cancel</Button>
        <Button variant="danger" loading={state.busy} onClick={remove}>{state.busy ? 'Deleting…' : 'Delete'}</Button>
      </div>
    </Modal>
  );
}
