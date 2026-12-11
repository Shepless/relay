import { useState, type FormEvent } from 'react';
import { homeHref, navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Modal } from '../ui/modal';
import { Button } from './relay/Button';
import { Field, Input } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import { FolderPicker, joinPath } from './FolderPicker';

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
          <SegmentedControl aria-label="Source" items={SOURCES} value={source} onValueChange={(next) => { setSource(next as Source); setFailure(null); }} />
          {source === 'folder' ? (
            <PathField label="Folder" value={folder} onChange={setFolder} onBrowse={() => setBrowsing(true)} />
          ) : (
            <>
              <PathField label="Parent folder" value={parent} onChange={setParent} onBrowse={() => setBrowsing(true)} />
              <Field label="Repository name" hint="Relay runs git init in a new folder.">
                <Input placeholder="my-project" value={name} onChange={(event) => setName(event.target.value)} />
              </Field>
            </>
          )}
          {failure !== null && <p role="alert" className="text-destructive">{failure}</p>}
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button disabled={busy} onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={!ready || busy}>{busy ? 'Adding…' : 'Add project'}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** A folder's path typed or chosen with Browse. */
function PathField({ label, value, onChange, onBrowse }: { readonly label: string; readonly value: string; readonly onChange: (value: string) => void; readonly onBrowse: () => void }) {
  return (
    <div className="flex items-end gap-2">
      <div className="min-w-0 flex-1">
        <Field label={label}>
          <Input code placeholder="/home/you/project" value={value} onChange={(event) => onChange(event.target.value)} />
        </Field>
      </div>
      <Button onClick={onBrowse}>Browse</Button>
    </div>
  );
}
