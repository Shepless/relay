import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Badge } from './relay/Badge';
import { Button, IconButton } from './relay/Button';
import { Checkbox, Input } from './relay/Form';
import { Icon } from './relay/Icon';

export const joinPath = (parent: string, name: string): string => `${parent.replace(/\/+$/, '')}/${name}`;

const parentOf = (path: string): string => path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/';

/** `~` and `~/…` made absolute once the host has said where home is; anything else as given. */
function expandHome(path: string, homeDir: string | null): string {
  const trimmed = path.trim().replace(/(.)\/+$/, '$1');
  if (homeDir === null || (trimmed !== '~' && !trimmed.startsWith('~/'))) return trimmed;
  return trimmed === '~' ? homeDir : joinPath(homeDir, trimmed.slice(2));
}

/**
 * The folders leading to `path`, each with the path that opens it: `/a/b` is `/`, `/a`, `/a/b`. Inside the host user's
 * home the trail starts at `~` instead.
 */
function crumbsOf(path: string, homeDir: string | null): { readonly label: string; readonly path: string }[] {
  const inHome = homeDir !== null && homeDir !== '/' && (path === homeDir || path.startsWith(`${homeDir}/`));
  const root = inHome ? { label: '~', path: homeDir } : { label: '/', path: '/' };
  const names = path.slice(inHome ? homeDir.length : 0).split('/').filter((name) => name !== '');
  return [root, ...names.map((name, index) => ({ label: name, path: joinPath(root.path, names.slice(0, index + 1).join('/')) }))];
}

interface FolderEntry {
  readonly name: string;
  readonly isGitRepo: boolean;
  readonly added: boolean;
  readonly legacy: boolean;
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
  /**
   * What a git repository's row does: `pick` (default) chooses it in one click and refuses one already added; `open`
   * walks into it, for choosing the folder something else goes in.
   */
  readonly repositories?: 'pick' | 'open';
  /** The chosen path, lit in the list; `~/…` is understood. */
  readonly selected?: string;
  readonly onPick: (path: string) => void;
  /** Given, the picker has its own Cancel and `Use this folder`; without it, it sits inline in the caller's step. */
  readonly onCancel?: () => void;
}

/** Filters a loaded folder listing by hidden-folder visibility and the typed query; returns `null` while loading. */
function visibleFolders(shown: Listing | null, filter: string, showHidden: boolean): readonly FolderEntry[] | null {
  if (shown === null) return null;
  const needle = filter.trim().toLowerCase();
  return shown.folders.filter((entry) => (showHidden || !entry.name.startsWith('.')) && entry.name.toLowerCase().includes(needle));
}

/** What to show for `path`: where the host resolved it to, why it could not be listed, and the folders passing the filters. */
function viewOf(listing: Listing | null, path: string, filter: string, showHidden: boolean) {
  const shown = listing?.of === path ? listing : null;
  return { here: shown?.path ?? path, listingProblem: shown?.problem ?? null, visible: visibleFolders(shown, filter, showHidden) };
}

/** The listing of `path` as the host answers it, and where home is once it has said. */
function useListing(path: string) {
  const socket = useTransport();
  const [listing, setListing] = useState<Listing | null>(null);
  const [homeDir, setHomeDir] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    socket.call('global.projects.browse', { op: 'list', path }).then(
      (answer) => {
        if (!current) return;
        if (answer.homeDir !== undefined) setHomeDir(answer.homeDir);
        const folders = answer.entries.filter((entry) => entry.isDir).map((entry) => ({
          name: entry.name,
          isGitRepo: entry.isGitRepo === true,
          added: entry.alreadyAdded === true,
          legacy: entry.hasLegacyRelay === true,
        }));
        setListing({ of: path, path: answer.path, folders, problem: null });
      },
      (error: unknown) => current && setListing({ of: path, path, folders: [], problem: messageOf(error) }),
    );
    return () => void (current = false);
  }, [socket, path]);
  return { listing, homeDir };
}

/**
 * Walks the host's folders (`global.projects.browse`) to choose one: breadcrumbs, quick jumps, a filter, git
 * repositories marked and chosen in one click while plain folders open. `onPick` gets the chosen folder.
 */
export function FolderPicker({ start, projectsDir, allowCreate, repositories = 'pick', selected = '', onPick, onCancel }: FolderPickerProps) {
  const [path, setPath] = useState(start);
  const { listing, homeDir } = useListing(path);
  const [filter, setFilter] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const open = (next: string) => {
    setProblem(null);
    setFilter('');
    setPath(next);
  };
  const { here, listingProblem, visible } = viewOf(listing, path, filter, showHidden);
  const failure = problem ?? listingProblem;
  // With its own actions the picker fills the dialog and scrolls above them; inline, the caller's step scrolls.
  const standalone = onCancel !== undefined;
  return (
    <div className={cn('flex min-h-0 flex-col text-sm', standalone && 'flex-1')}>
      <div className={cn('flex flex-col gap-3 px-4 py-3', standalone && 'min-h-0 overflow-y-auto')}>
        <FilterBar projectsDir={projectsDir} homeDir={homeDir} filter={filter} onOpen={open} onFilter={setFilter} />
        <PathBar path={here} homeDir={homeDir} onOpen={open} />
        <FolderList
          folders={visible}
          repositories={repositories}
          isSelected={(name) => expandHome(selected, homeDir) === joinPath(here, name)}
          onOpen={(name) => open(joinPath(here, name))}
          onSelect={(name) => onPick(joinPath(here, name))}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Checkbox checked={showHidden} onCheckedChange={setShowHidden}>Show hidden</Checkbox>
          {allowCreate === true && <NewFolder parent={here} onProblem={setProblem} onCreated={open} />}
        </div>
        {failure !== null && <p role="alert" className="text-xs leading-[18px] text-destructive wrap-anywhere">{failure}</p>}
      </div>
      {onCancel !== undefined && <PickerFooter onCancel={onCancel} onUse={() => onPick(here)} />}
    </div>
  );
}

/** The standalone picker's actions. */
function PickerFooter({ onCancel, onUse }: { readonly onCancel: () => void; readonly onUse: () => void }) {
  return (
    <div className="flex shrink-0 gap-2 border-t border-hairline px-4 py-3 max-md:pb-5 max-md:[&>button]:flex-1 md:justify-end">
      <Button onClick={onCancel}>Cancel</Button>
      <Button variant="primary" onClick={onUse}>Use this folder</Button>
    </div>
  );
}

interface FilterBarProps {
  readonly projectsDir: string | undefined;
  readonly homeDir: string | null;
  readonly filter: string;
  readonly onOpen: (path: string) => void;
  readonly onFilter: (value: string) => void;
}

/** Quick-jump chips (`Projects` and `Home`) and instant folder filter; stacks cleanly at 390px. */
function FilterBar({ projectsDir, homeDir, filter, onOpen, onFilter }: FilterBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {projectsDir !== undefined && <Button size="sm" variant="toolbar" onClick={() => onOpen(projectsDir)}>Projects</Button>}
      {homeDir !== null && <Button size="sm" variant="toolbar" onClick={() => onOpen(homeDir)}>Home</Button>}
      <Input icon="search" aria-label="Filter folders" placeholder="Filter folders" value={filter} onChange={(event) => onFilter(event.target.value)} className="min-w-32 flex-1 max-md:basis-full" />
    </div>
  );
}

/** Up one folder, and the trail of folders to jump back along. */
function PathBar({ path, homeDir, onOpen }: { readonly path: string; readonly homeDir: string | null; readonly onOpen: (path: string) => void }) {
  return (
    <div className="flex items-center gap-2">
      <IconButton icon="arrow-up" label="Go up one folder" variant="outline" size="sm" disabled={path === '/'} onClick={() => onOpen(parentOf(path))} />
      <Breadcrumbs path={path} homeDir={homeDir} onOpen={onOpen} />
    </div>
  );
}

function Breadcrumbs({ path, homeDir, onOpen }: { readonly path: string; readonly homeDir: string | null; readonly onOpen: (path: string) => void }) {
  return (
    <nav aria-label="Path" className="flex min-w-0 flex-wrap items-center gap-0.5 font-mono text-xs">
      {crumbsOf(path, homeDir).map((crumb, index, all) => {
        const current = index === all.length - 1;
        return (
          <span key={crumb.path} className="inline-flex min-w-0 items-center gap-0.5">
            {index > 0 && <span aria-hidden className="text-muted-foreground/50">›</span>}
            <Button
              variant="ghost"
              size="sm"
              className={cn('px-1.5 font-mono max-md:px-1', current && 'bg-secondary text-foreground')}
              aria-current={current ? 'page' : undefined}
              onClick={() => onOpen(crumb.path)}
            >
              {crumb.label}
            </Button>
          </span>
        );
      })}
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
  if (!expanded) return <Button size="sm" icon="plus" onClick={() => setExpanded(true)}>New folder</Button>;
  return (
    <div className="flex w-full flex-col gap-2 sm:flex-row">
      <Input aria-label="New folder name" placeholder="New folder" value={name} onChange={(event) => setName(event.target.value)} className="min-w-0 flex-1" />
      <Button disabled={name.trim() === '' || name.includes('/')} className="shrink-0" onClick={create}>Create folder</Button>
    </div>
  );
}

interface FolderListProps {
  readonly folders: readonly FolderEntry[] | null;
  readonly repositories: 'pick' | 'open';
  readonly isSelected: (name: string) => boolean;
  readonly onOpen: (name: string) => void;
  readonly onSelect: (name: string) => void;
}

/** The folders of one listing, or that it is loading (`null`) or empty. */
function FolderList({ folders, repositories, isSelected, onOpen, onSelect }: FolderListProps) {
  return (
    <ul aria-label="Folders" aria-busy={folders === null} className="flex max-h-64 min-h-24 flex-col overflow-y-auto rounded-md border border-edge bg-composer p-1 max-md:max-h-[45dvh]">
      {folders === null && <li className="px-2 py-2 text-xs text-muted-foreground">Loading folders…</li>}
      {folders?.map((entry) => {
        const pickable = entry.isGitRepo && repositories === 'pick';
        return (
          <li key={entry.name} className="min-w-0 border-hairline [&+li]:border-t">
            <FolderRow
              entry={entry}
              pickable={pickable}
              selected={pickable && !entry.added && isSelected(entry.name)}
              onClick={() => (pickable ? onSelect(entry.name) : onOpen(entry.name))}
            />
          </li>
        );
      })}
      {folders !== null && folders.length === 0 && <li className="px-2 py-2 text-xs text-muted-foreground">No folders here</li>}
    </ul>
  );
}

/** One folder: a repository is a toggle that chooses it, a plain folder opens. */
function FolderRow({ entry, pickable, selected, onClick }: { readonly entry: FolderEntry; readonly pickable: boolean; readonly selected: boolean; readonly onClick: () => void }) {
  const refused = pickable && entry.added;
  const dimmed = refused ? 'opacity-50' : undefined;
  return (
    <button
      type="button"
      aria-pressed={pickable ? selected : undefined}
      aria-label={pickable ? undefined : `Open ${entry.name}`}
      disabled={refused}
      onClick={onClick}
      className={cn(
        'flex touch-row min-h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1 text-left outline-none enabled:hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed',
        selected && 'bg-sidebar-accent font-medium',
      )}
    >
      <Icon name={entry.isGitRepo ? 'git-branch' : 'folder'} size={14} className={cn('shrink-0 text-muted-foreground', dimmed)} />
      <span className={cn('min-w-0 flex-1 truncate', dimmed)}>{entry.name}</span>
      <FolderBadges entry={entry} />
      <RowMark pickable={pickable} selected={selected} />
    </button>
  );
}

function FolderBadges({ entry }: { readonly entry: FolderEntry }) {
  return (
    <>
      {entry.legacy && <Badge className="bg-warning/12 text-warning">Legacy .relay</Badge>}
      {entry.added && <Badge className="text-muted-foreground">Added</Badge>}
    </>
  );
}

/** A row's trailing cue: the tick of the chosen repository, or the chevron of a folder that opens. */
function RowMark({ pickable, selected }: { readonly pickable: boolean; readonly selected: boolean }) {
  if (!pickable) return <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />;
  return selected ? <Icon name="check" size={14} className="shrink-0 text-primary" /> : null;
}
