import { useId, useState, type FormEvent } from 'react';
import { homeHref, navigate, projectHref, useLocation } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Input } from '../ui/input';
import { Modal } from '../ui/modal';
import { FolderPicker, joinPath } from './FolderPicker';
import { messageOf } from '../transport/error';

type Source = 'folder' | 'init';
const SOURCES = [{ value: 'folder', label: 'Existing folder' }, { value: 'init', label: 'New repository' }] as const;

/**
 * The Add project dialog, open while the location is `#/home?add=1` so Back, reload and the switcher's link all reach
 * it; closing replaces that query away. Adding goes to the new project's Lead chat.
 */
export function AddProjectModal() {
  const location = useLocation();
  const open = location.kind === 'home' && location.params.get('add') === '1';
  return open ? <AddProject onClose={() => navigate(homeHref(), { replace: true })} /> : null;
}

function AddProject({ onClose }: { readonly onClose: () => void }) {
  const socket = useTransport();
  const ids = { folder: useId(), parent: useId(), name: useId() };
  const [source, setSource] = useState<Source>('folder');
  const [folder, setFolder] = useState('');
  const [parent, setParent] = useState('');
  const [name, setName] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const repository = name.trim();
  const ready = source === 'folder' ? folder.trim() !== '' : parent.trim() !== '' && repository !== '' && !repository.includes('/');
  const add = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailure(null);
    const request = source === 'folder' ? { op: 'folder', path: folder.trim() } as const : { op: 'init', path: joinPath(parent.trim(), repository) } as const;
    socket.call('global.projects.add', request).then(
      ({ projectId, said }) => {
        if (projectId === null) {
          setFailure(said ?? 'Relay could not add this project');
          setBusy(false);
          return;
        }
        // The query goes first so Back from the new project does not reopen this dialog.
        onClose();
        navigate(projectHref(projectId, 'lead'));
      },
      (error: unknown) => {
        setFailure(messageOf(error));
        setBusy(false);
      },
    );
  };
  const chosen = source === 'folder' ? folder : parent;
  const picked = (path: string) => {
    (source === 'folder' ? setFolder : setParent)(path);
    setBrowsing(false);
  };
  return (
    <Modal size="dialog" open onOpenChange={(next) => !next && !busy && onClose()} title="Add project" description="Add a folder you already have, or start a new repository">
      {browsing ? (
        <FolderPicker start={chosen.startsWith('/') ? chosen : '/'} onPick={picked} onCancel={() => setBrowsing(false)} />
      ) : (
        <form onSubmit={add} className="flex flex-col gap-3 px-4 py-3 text-sm">
          <ButtonGroup label="Source" options={SOURCES} value={source} onChange={(next) => { setSource(next); setFailure(null); }} />
          {source === 'folder' ? (
            <PathField id={ids.folder} label="Folder" value={folder} onChange={setFolder} onBrowse={() => setBrowsing(true)} />
          ) : (
            <>
              <PathField id={ids.parent} label="Parent folder" value={parent} onChange={setParent} onBrowse={() => setBrowsing(true)} />
              <div className="flex flex-col gap-1.5">
                <label htmlFor={ids.name}>Repository name</label>
                <Input id={ids.name} placeholder="my-project" value={name} onChange={(event) => setName(event.target.value)} />
                <p className="text-xs text-muted-foreground">Relay runs <span className="font-mono">git init</span> in a new folder.</p>
              </div>
            </>
          )}
          {failure !== null && <p role="alert" className="text-destructive">{failure}</p>}
          <div className="flex justify-end gap-2 border-t pt-3">
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" size="sm" disabled={!ready || busy}>{busy ? 'Adding…' : 'Add project'}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** A folder's path typed or chosen with Browse. */
function PathField({ id, label, value, onChange, onBrowse }: { readonly id: string; readonly label: string; readonly value: string; readonly onChange: (value: string) => void; readonly onBrowse: () => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id}>{label}</label>
      <div className="flex gap-2">
        <Input id={id} className="font-mono" placeholder="/home/you/project" value={value} onChange={(event) => onChange(event.target.value)} />
        <Button type="button" variant="outline" onClick={onBrowse}>Browse</Button>
      </div>
    </div>
  );
}
