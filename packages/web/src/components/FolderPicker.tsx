import { Folder, GitBranch } from 'lucide-react';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Badge } from './relay/Badge';
import { Button, IconButton } from './relay/Button';
import { Checkbox, Input } from './relay/Form';

export const joinPath = (parent: string, name: string): string => `${parent.replace(/\/+$/, '')}/${name}`;

const parentOf = (path: string): string => path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';

/** The folders leading to `path`, each with the path that opens it: `/a/b` is `/`, `/a`, `/a/b`. */
function crumbsOf(path: string): { readonly label: string; readonly path: string }[] {
  const names = path.split('/').filter((name) => name !== '');
  return [{ label: '/', path: '/' }, ...names.map((name, index) => ({ label: name, path: `/${names.slice(0, index + 1).join('/')}` }))];
}

interface FolderEntry {
  readonly name: string;
  readonly isGitRepo: boolean;
}

/** What the host answered for one folder, kept with the folder asked for: a listing for any other folder reads as loading. */
interface Listing {
  readonly of: string;
  /** The folder as the host resolved it (`~` made absolute). */
  readonly path: string;
  readonly folders: readonly FolderEntry[];
  readonly problem: string | null;
}

interface FolderPickerProps {
  /** Where it opens; `~` is the host user's home. */
  readonly start: string;
  /** The host's projects folder, offered as a quick jump. */
  readonly projectsDir?: string | undefined;
  /** Offers `+ New folder`, for picking where a new repository will be made. */
  readonly allowCreate?: boolean;
  readonly onPick: (path: string) => void;
  readonly onCancel: () => void;
}

/** Filters a loaded folder listing by hidden-folder visibility and the typed query; returns `null` while loading. */
function visibleFolders(shown: Listing | null, filter: string, showHidden: boolean): readonly FolderEntry[] | null {
  if (shown === null) return null;
  const needle = filter.trim().toLowerCase();
  return shown.folders.filter((entry) => (showHidden || !entry.name.startsWith('.')) && entry.name.toLowerCase().includes(needle));
}

/**
 * Walks the host's folders (`global.projects.browse`) to choose one: breadcrumbs, quick jumps, a filter, git
 * repositories marked and selectable in one click. `onPick` gets the chosen folder.
 */
export function FolderPicker({ start, projectsDir, allowCreate, onPick, onCancel }: FolderPickerProps) {
  const socket = useTransport();
  const [path, setPath] = useState(start);
  const [listing, setListing] = useState<Listing | null>(null);
  const [homeDir, setHomeDir] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    socket.call('global.projects.browse', { op: 'list', path }).then(
      (answer) => {
        if (!current) return;
        if (answer.homeDir !== undefined) setHomeDir(answer.homeDir);
        const folders = answer.entries.filter((entry) => entry.isDir).map((entry) => ({ name: entry.name, isGitRepo: entry.isGitRepo === true }));
        setListing({ of: path, path: answer.path, folders, problem: null });
      },
      (error: unknown) => current && setListing({ of: path, path, folders: [], problem: messageOf(error) }),
    );
    return () => void (current = false);
  }, [socket, path]);
  const open = (next: string) => {
    setProblem(null);
    setFilter('');
    setPath(next);
  };
  const shown = listing?.of === path ? listing : null;
  const here = shown?.path ?? path;
  const failure = problem ?? shown?.problem ?? null;
  const visible = visibleFolders(shown, filter, showHidden);
  return (
    <div className="flex flex-col gap-3 px-4 py-3 text-sm">
      <div className="flex items-center gap-2">
        <IconButton icon="arrow-up" label="Go up one folder" variant="outline" disabled={here === '/'} onClick={() => open(parentOf(here))} />
        <Breadcrumbs path={here} onOpen={open} />
      </div>
      <FilterBar projectsDir={projectsDir} homeDir={homeDir} filter={filter} showHidden={showHidden} onOpen={open} onFilter={setFilter} onShowHidden={setShowHidden} />
      <FolderList folders={visible} onOpen={(name) => open(joinPath(here, name))} onSelect={(name) => onPick(joinPath(here, name))} />
      {allowCreate === true && <NewFolder parent={here} onProblem={setProblem} onCreated={open} />}
      {failure !== null && <p role="alert" className="text-destructive">{failure}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" onClick={() => onPick(here)}>Use this folder</Button>
      </div>
    </div>
  );
}

interface FilterBarProps {
  readonly projectsDir: string | undefined;
  readonly homeDir: string | null;
  readonly filter: string;
  readonly showHidden: boolean;
  readonly onOpen: (path: string) => void;
  readonly onFilter: (value: string) => void;
  readonly onShowHidden: (checked: boolean) => void;
}

/** Quick-jump chips (`Projects` and `Home`), instant folder filter, and hidden-dotfolder toggle. */
function FilterBar({ projectsDir, homeDir, filter, showHidden, onOpen, onFilter, onShowHidden }: FilterBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {projectsDir !== undefined && <Button size="sm" onClick={() => onOpen(projectsDir)}>Projects</Button>}
      {homeDir !== null && <Button size="sm" onClick={() => onOpen(homeDir)}>Home</Button>}
      <Input aria-label="Filter folders" placeholder="Filter folders" value={filter} onChange={(event) => onFilter(event.target.value)} className="min-w-32 flex-1" />
      <Checkbox checked={showHidden} onCheckedChange={onShowHidden}>Show hidden</Checkbox>
    </div>
  );
}

function Breadcrumbs({ path, onOpen }: { readonly path: string; readonly onOpen: (path: string) => void }) {
  return (
    <nav aria-label="Path" className="flex min-w-0 flex-wrap items-center gap-0.5 font-mono text-xs">
      {crumbsOf(path).map((crumb, index, all) => (
        <Button key={crumb.path} variant="ghost" size="sm" className="px-1.5 font-mono" aria-current={index === all.length - 1 ? 'page' : undefined} onClick={() => onOpen(crumb.path)}>{crumb.label}</Button>
      ))}
    </nav>
  );
}

/** `+ New folder`: a disclosure that makes a folder inside `parent` and opens it. */
function NewFolder({ parent, onProblem, onCreated }: { readonly parent: string; readonly onProblem: (problem: string | null) => void; readonly onCreated: (path: string) => void }) {
  const socket = useTransport();
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState('');
  const create = () => {
    const next = joinPath(parent, name.trim());
    socket.call('global.projects.browse', { op: 'mkdir', path: next }).then(
      () => {
        setName('');
        setExpanded(false);
        onCreated(next);
      },
      (error: unknown) => onProblem(`Could not create the folder: ${messageOf(error)}`),
    );
  };
  if (!expanded) return <Button size="sm" className="self-start" icon="plus" onClick={() => setExpanded(true)}>New folder</Button>;
  return (
    <div className="flex gap-2">
      <Input aria-label="New folder name" placeholder="New folder" value={name} onChange={(event) => setName(event.target.value)} />
      <Button disabled={name.trim() === '' || name.includes('/')} onClick={create}>Create folder</Button>
    </div>
  );
}

/** The folders of one listing, or that it is loading (`null`) or empty. */
function FolderList({ folders, onOpen, onSelect }: { readonly folders: readonly FolderEntry[] | null; readonly onOpen: (name: string) => void; readonly onSelect: (name: string) => void }) {
  return (
    <ul aria-label="Folders" aria-busy={folders === null} className="flex max-h-56 min-h-24 flex-col overflow-y-auto rounded-md border border-border p-1">
      {folders === null && <li className="px-2 py-1.5 text-muted-foreground">Loading folders…</li>}
      {folders?.map((entry) => (
        <li key={entry.name} className="flex items-center gap-1">
          <Button variant="ghost" className="min-w-0 flex-1 justify-start font-normal" onClick={() => onOpen(entry.name)}>
            {entry.isGitRepo ? <GitBranch /> : <Folder />}
            <span className="truncate">{entry.name}</span>
          </Button>
          {entry.isGitRepo && <Badge variant="outline">Git</Badge>}
          {entry.isGitRepo && <Button size="sm" aria-label={`Select ${entry.name}`} onClick={() => onSelect(entry.name)}>Select</Button>}
        </li>
      ))}
      {folders !== null && folders.length === 0 && <li className="px-2 py-1.5 text-muted-foreground">No folders here</li>}
    </ul>
  );
}
