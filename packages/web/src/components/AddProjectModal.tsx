import { useState, type FormEvent } from 'react';
import { homeHref, navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Modal } from '../ui/modal';
import { Button } from './relay/Button';
import { Callout } from './relay/Extras';
import { Field, Input } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusIcon } from './relay/Status';
import { FolderPicker, joinPath } from './FolderPicker';

type Source = 'folder' | 'clone' | 'init';
const SOURCES = [{ value: 'folder', label: 'Existing folder' }, { value: 'clone', label: 'Clone URL' }, { value: 'init', label: 'New repository' }] as const;
const HOST_VIEW = { name: 'host' } as const;

/** The folder name `git clone` would pick for a URL: its last path segment without `.git`. */
function folderOf(url: string): string {
  const last = url.trim().replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
  return last.replace(/\.git$/, '');
}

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
  const [url, setUrl] = useState('');
  const [typedFolder, setTypedFolder] = useState<string | null>(null);
  const [branch, setBranch] = useState('');
  const projectsDir = useLastReady(useView(HOST_VIEW))?.projectsDir;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const repository = name.trim();
  const cloneFolder = (typedFolder ?? folderOf(url)).trim();
  const ready = {
    folder: folder.trim() !== '',
    clone: projectsDir !== undefined && url.trim() !== '' && cloneFolder !== '' && !cloneFolder.includes('/'),
    init: parent.trim() !== '' && repository !== '' && !repository.includes('/'),
  }[source];
  const requestOf = () => {
    if (source === 'folder') return { op: 'folder', path: folder.trim() } as const;
    if (source === 'init') return { op: 'init', path: joinPath(parent.trim(), repository) } as const;
    return { op: 'clone', url: url.trim(), folder: cloneFolder, ...(branch.trim() === '' ? {} : { branch: branch.trim() }) } as const;
  };
  const add = (event?: FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    setFailure(null);
    const request = requestOf();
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
          ) : source === 'clone' ? (
            <CloneFields url={url} onUrl={setUrl} folder={typedFolder ?? folderOf(url)} onFolder={setTypedFolder} projectsDir={projectsDir} branch={branch} onBranch={setBranch} />
          ) : (
            <>
              <PathField label="Parent folder" value={parent} onChange={setParent} onBrowse={() => setBrowsing(true)} />
              <Field label="Repository name" hint="Relay runs git init in a new folder.">
                <Input placeholder="my-project" value={name} onChange={(event) => setName(event.target.value)} />
              </Field>
            </>
          )}
          {busy && source === 'clone' && (
            <p role="status" className="flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2.5 text-info">
              <StatusIcon tone="building" size={14} />
              <span className="min-w-0 truncate text-foreground">Cloning {folderOf(url)}…</span>
            </p>
          )}
          {failure !== null && source === 'clone' && (
            <div role="alert">
              <Callout tone="destructive" icon="circle-alert" title="Could not clone this repository" description={failure} actions={<Button onClick={() => add()}>Try again</Button>} />
            </div>
          )}
          {failure !== null && source !== 'clone' && <p role="alert" className="text-destructive">{failure}</p>}
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button disabled={busy} onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={!ready || busy}>{busy ? (source === 'clone' ? 'Cloning…' : 'Adding…') : source === 'clone' ? 'Clone & add' : 'Add project'}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

interface CloneFieldsProps {
  readonly url: string;
  readonly onUrl: (value: string) => void;
  readonly folder: string;
  readonly onFolder: (value: string) => void;
  readonly projectsDir: string | undefined;
  readonly branch: string;
  readonly onBranch: (value: string) => void;
}

/** The Clone URL tab: the repository, where it lands under the host's projects folder, and an optional branch. */
function CloneFields({ url, onUrl, folder, onFolder, projectsDir, branch, onBranch }: CloneFieldsProps) {
  return (
    <>
      <Field label="Repository URL" hint="HTTPS or SSH (git@github.com:owner/repo.git). Private repos use the host's git credentials.">
        <Input code placeholder="https://github.com/owner/repo.git" value={url} onChange={(event) => onUrl(event.target.value)} />
      </Field>
      <Field label="Destination" hint={projectsDir === undefined ? 'This host has no projects folder: set RELAY_PROJECTS_DIR.' : 'Must not exist yet.'}>
        <span className="flex h-8 min-w-0 items-center overflow-hidden rounded-md border border-input bg-background focus-within:border-ring">
          <span className="min-w-0 flex-none truncate pl-2.5 font-mono text-muted-foreground">{projectsDir === undefined ? '' : joinPath(projectsDir, '')}</span>
          <input aria-label="Folder name" className="h-full min-w-16 flex-1 bg-transparent pr-2.5 font-mono outline-none" value={folder} onChange={(event) => onFolder(event.target.value)} />
        </span>
      </Field>
      <Field label="Branch (optional)" hint="Becomes the target branch.">
        <Input code placeholder="Default branch" value={branch} onChange={(event) => onBranch(event.target.value)} />
      </Field>
    </>
  );
}

/** A folder's path typed or chosen with Browse. */
function PathField({ label, value, onChange, onBrowse }: { readonly label: string; readonly value: string; readonly onChange: (value: string) => void; readonly onBrowse: () => void }) {
  return (
    <div className="flex items-end gap-2">
      <div className="min-w-0 flex-1">
        <Field label={label}>
          <Input placeholder="/home/you/project" value={value} onChange={(event) => onChange(event.target.value)} />
        </Field>
      </div>
      <Button onClick={onBrowse}>Browse</Button>
    </div>
  );
}
