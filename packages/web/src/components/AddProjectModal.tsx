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
import { FolderInspectionCallout, useFolderInspection } from './FolderInspectionCallout';
import { FolderPicker, joinPath } from './FolderPicker';

type Source = 'folder' | 'clone' | 'init';
const SOURCES = [{ value: 'folder', label: 'Existing folder' }, { value: 'clone', label: 'Clone URL' }, { value: 'init', label: 'New repository' }] as const;
const HOST_VIEW = { name: 'host' } as const;

/** The folder name `git clone` would pick for a URL: its last path segment without `.git`. */
export function folderOf(url: string): string {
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
  const host = useLastReady(useView(HOST_VIEW));
  const projectsDir = host?.projectsDir;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const inspection = useFolderInspection(folder, source === 'folder' && !browsing);
  const repository = name.trim();
  const cloneInput = typedFolder ?? folderOf(url);
  const cloneFolder = cloneInput.trim();
  const ready = isReady(source, { folder, parent, repository, url, cloneFolder, projectsDir });
  const requestOf = () => {
    if (source === 'folder') return { op: 'folder', path: folder.trim() } as const;
    if (source === 'init') return { op: 'init', path: joinPath(parent.trim(), repository) } as const;
    return { op: 'clone', url: url.trim(), folder: cloneFolder, ...(branch.trim() === '' ? {} : { branch: branch.trim() }) } as const;
  };
  const add = (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready || busy) return;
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
  const heading = modalHeading(browsing);
  return (
    <Modal
      size="dialog"
      open
      onOpenChange={(next) => !next && !busy && onClose()}
      title={heading.title}
      description={heading.description}
    >
      {browsing ? (
        <FolderPicker start={browseStart(chosen, projectsDir)} projectsDir={projectsDir} allowCreate={source === 'init'} onPick={picked} onCancel={() => setBrowsing(false)} />
      ) : (
        <form onSubmit={add} className="flex min-h-0 flex-col text-sm">
          <div className="flex flex-col gap-3 px-4 py-3">
            {/* The source is locked while an add runs, so its result always lands on the tab that started it. */}
            <SegmentedControl block size="sm" aria-label="Source" items={SOURCES.map((item) => ({ ...item, disabled: busy && item.value !== source }))} value={source} onValueChange={(next) => { setSource(next as Source); setFailure(null); }} />
            {source === 'folder' ? (
              <>
                <PathField label="Folder" value={folder} onChange={setFolder} onBrowse={() => setBrowsing(true)} />
                <FolderInspectionCallout inspection={inspection} />
              </>
            ) : source === 'clone' ? (
              <CloneFields url={url} onUrl={setUrl} folder={cloneInput} onFolder={setTypedFolder} projectsDir={projectsDir} hostLoaded={host !== null} branch={branch} onBranch={setBranch} />
            ) : (
              <>
                <PathField label="Parent folder" value={parent} onChange={setParent} onBrowse={() => setBrowsing(true)} />
                <Field label="Repository name" hint="Relay runs git init in a new folder.">
                  <Input code placeholder="my-project" value={name} onChange={(event) => setName(event.target.value)} />
                </Field>
              </>
            )}
            {source === 'clone' ? (
              <CloneFeedback busy={busy} failure={failure} folder={cloneFolder} canRetry={ready} onRetry={() => add()} />
            ) : (
              failure !== null && <p role="alert" className="text-xs leading-[18px] text-destructive wrap-anywhere">{failure}</p>
            )}
          </div>
          <div className="flex gap-2 border-t border-hairline px-4 py-3 max-md:pb-5 max-md:[&>button]:flex-1 md:justify-end">
            <Button disabled={busy} onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={!ready || busy}>{submitLabel(source, busy)}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Where `Browse` opens: the typed absolute path if one is there, else the projects folder, else the host user's home. */
function browseStart(chosen: string, projectsDir: string | undefined): string {
  return chosen.startsWith('/') ? chosen : (projectsDir ?? '~');
}

/** A single new folder's name: not empty and not a path. */
function isFolderName(name: string): boolean {
  return name !== '' && !name.includes('/');
}

interface Draft {
  readonly folder: string;
  readonly parent: string;
  readonly repository: string;
  readonly url: string;
  readonly cloneFolder: string;
  readonly projectsDir: string | undefined;
}

/** Whether the chosen source has everything it needs to submit. */
function isReady(source: Source, draft: Draft): boolean {
  if (source === 'folder') return draft.folder.trim() !== '';
  if (source === 'init') return draft.parent.trim() !== '' && isFolderName(draft.repository);
  return draft.projectsDir !== undefined && draft.url.trim() !== '' && isFolderName(draft.cloneFolder);
}

function modalHeading(browsing: boolean) {
  return browsing
    ? { title: 'Choose folder', description: 'Pick a git repository on this host' }
    : { title: 'Add project', description: 'Add a folder you already have, or start a new repository' };
}

function submitLabel(source: Source, busy: boolean): string {
  if (source === 'clone') return busy ? 'Cloning…' : 'Clone & add';
  return busy ? 'Adding…' : 'Add project';
}

/** The clone's live state: an indeterminate progress line while it runs, and a retryable error once it fails. */
function CloneFeedback({ busy, failure, folder, canRetry, onRetry }: { readonly busy: boolean; readonly failure: string | null; readonly folder: string; readonly canRetry: boolean; readonly onRetry: () => void }) {
  if (busy) {
    return (
      <p role="status" className="flex items-center gap-2 rounded-md bg-secondary px-3 py-2 text-[13px] text-info">
        <StatusIcon tone="building" size={14} />
        <span className="min-w-0 truncate text-foreground">Cloning {folder}…</span>
      </p>
    );
  }
  if (failure === null) return null;
  return (
    <div role="alert">
      <Callout tone="destructive" icon="circle-alert" title="Could not clone this repository" description={failure} actions={<Button icon="rotate-cw" disabled={!canRetry} onClick={onRetry}>Try again</Button>} />
    </div>
  );
}

interface CloneFieldsProps {
  readonly url: string;
  readonly onUrl: (value: string) => void;
  readonly folder: string;
  readonly onFolder: (value: string) => void;
  readonly projectsDir: string | undefined;
  /** Whether the host view has arrived, so an unset `projectsDir` means the host has none rather than still loading. */
  readonly hostLoaded: boolean;
  readonly branch: string;
  readonly onBranch: (value: string) => void;
}

/** The Clone URL tab: the repository, where it lands under the host's projects folder, and an optional branch. */
function CloneFields({ url, onUrl, folder, onFolder, projectsDir, hostLoaded, branch, onBranch }: CloneFieldsProps) {
  return (
    <>
      <Field label="Repository URL" hint="HTTPS or SSH (git@github.com:owner/repo.git). Private repos use the host's git credentials.">
        <Input code placeholder="https://github.com/owner/repo.git" value={url} onChange={(event) => onUrl(event.target.value)} />
      </Field>
      <Field label="Destination" hint={hostLoaded && projectsDir === undefined ? 'This host has no projects folder: set RELAY_PROJECTS_DIR.' : 'Must not exist yet.'}>
        <span className="flex h-[34px] min-w-0 items-center overflow-hidden rounded-sm border border-field-edge bg-background/70 transition-colors focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/30 max-md:h-9">
          <span className="min-w-0 flex-initial truncate pl-2.5 font-mono text-[16px] text-muted-foreground md:text-[13px]">{projectsDir === undefined ? '' : joinPath(projectsDir, '')}</span>
          <input aria-label="Folder name" className="h-full min-w-16 flex-1 bg-transparent pr-2.5 font-mono text-[16px] outline-none md:text-[13px]" value={folder} onChange={(event) => onFolder(event.target.value)} />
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
    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
      <div className="min-w-0 flex-1">
        <Field label={label}>
          <Input code placeholder="/home/you/project" value={value} onChange={(event) => onChange(event.target.value)} />
        </Field>
      </div>
      <Button className="w-full sm:w-auto" onClick={onBrowse}>Browse</Button>
    </div>
  );
}
