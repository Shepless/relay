import { Folder } from 'lucide-react';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button, IconButton } from './relay/Button';
import { Input } from './relay/Form';

export const joinPath = (parent: string, name: string): string => `${parent.replace(/\/+$/, '')}/${name}`;

const parentOf = (path: string): string => path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';

/** What the host answered for one folder, kept with the folder it is for: a listing for any other folder reads as loading. */
interface Listing {
  readonly of: string;
  readonly folders: readonly string[];
  readonly problem: string | null;
}

/**
 * Walks the host's folders (`global.projects.browse`) to choose one, creating a new one on the way; `start` is where it
 * opens and `onPick` gets the folder it is showing.
 */
export function FolderPicker({ start, onPick, onCancel }: { readonly start: string; readonly onPick: (path: string) => void; readonly onCancel: () => void }) {
  const socket = useTransport();
  const [path, setPath] = useState(start);
  const [listing, setListing] = useState<Listing | null>(null);
  const [created, setCreated] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    socket.call('global.projects.browse', { op: 'list', path }).then(
      (answer) => current && setListing({ of: path, folders: answer.entries.filter((entry) => entry.isDir).map((entry) => entry.name), problem: null }),
      (error: unknown) => current && setListing({ of: path, folders: [], problem: messageOf(error) }),
    );
    return () => void (current = false);
  }, [socket, path]);
  const open = (next: string) => {
    setProblem(null);
    setPath(next);
  };
  const create = () => {
    const next = joinPath(path, created.trim());
    socket.call('global.projects.browse', { op: 'mkdir', path: next }).then(
      () => {
        setCreated('');
        open(next);
      },
      (error: unknown) => setProblem(`Could not create the folder: ${messageOf(error)}`),
    );
  };
  const shown = listing?.of === path ? listing : null;
  const failure = problem ?? shown?.problem ?? null;
  return (
    <div className="flex flex-col gap-3 px-4 py-3 text-sm">
      <div className="flex items-center gap-2">
        <IconButton icon="arrow-up" label="Go up one folder" variant="outline" disabled={path === '/'} onClick={() => open(parentOf(path))} />
        <p className="truncate font-mono text-xs" title={path}>{path}</p>
      </div>
      <FolderList listing={shown} onOpen={(name) => open(joinPath(path, name))} />
      <div className="flex gap-2">
        <Input aria-label="New folder name" placeholder="New folder" value={created} onChange={(event) => setCreated(event.target.value)} />
        <Button disabled={created.trim() === '' || created.includes('/')} onClick={create}>Create folder</Button>
      </div>
      {failure !== null && <p role="alert" className="text-destructive">{failure}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" onClick={() => onPick(path)}>Use this folder</Button>
      </div>
    </div>
  );
}

/** The folders of one listing, or that it is loading (`null`) or empty. */
function FolderList({ listing, onOpen }: { readonly listing: Listing | null; readonly onOpen: (name: string) => void }) {
  return (
    <ul aria-label="Folders" aria-busy={listing === null} className="flex max-h-48 min-h-24 flex-col overflow-y-auto rounded-md border border-border p-1">
      {listing === null && <li className="px-2 py-1.5 text-muted-foreground">Loading folders…</li>}
      {listing?.folders.map((name) => (
        <li key={name}>
          <Button variant="ghost" className="w-full justify-start font-normal" onClick={() => onOpen(name)}><Folder />{name}</Button>
        </li>
      ))}
      {listing !== null && listing.problem === null && listing.folders.length === 0 && <li className="px-2 py-1.5 text-muted-foreground">No folders here</li>}
    </ul>
  );
}
