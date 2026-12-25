import { useMemo, useState } from 'react';
import { cn } from '../ui/cn';
import { ChangeBadge } from './diff/DiffFile';
import type { DiffFileData } from './diff/diff-state';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { FileIcon } from './diff/file-icons';
interface Folder {
  folders: Map<string, Folder>;
  files: string[];
}

function foldersOf(paths: readonly string[]) {
  const root: Folder = { folders: new Map(), files: [] };
  for (const path of paths) {
    let folder = root;
    for (const part of path.split('/').slice(0, -1)) {
      const child: Folder = folder.folders.get(part) ?? { folders: new Map(), files: [] };
      folder.folders.set(part, child);
      folder = child;
    }
    folder.files.push(path);
  }
  return root;
}

interface TreeProps {
  changes: ReadonlyMap<string, DiffFileData>;
  onOpen: (path: string) => void;
  /** The open file: its row is highlighted and its folders start expanded. */
  selectedPath?: string | null | undefined;
}

interface BranchProps extends TreeProps {
  folder: Folder;
  /** The folder's own path with a trailing slash; empty at the root. */
  prefix: string;
  /** A filter is on: every folder left holds a match, so all are open. */
  filtering: boolean;
  changedFolders: ReadonlySet<string> | null;
}

const row = 'h-6 touch-row w-full justify-start gap-1 px-1 font-normal text-foreground aria-expanded:bg-transparent';

function changedFoldersOf(changes: ReadonlyMap<string, DiffFileData>) {
  const folders = new Set<string>();
  for (const path of changes.keys()) {
    for (let at = path.indexOf('/'); at >= 0; at = path.indexOf('/', at + 1)) folders.add(path.slice(0, at + 1));
  }
  return folders;
}

function Directory({ name, ...props }: BranchProps & { name: string }) {
  const holdsSelected = !!props.selectedPath?.startsWith(props.prefix);
  const [open, setOpen] = useState(holdsSelected);
  const [held, setHeld] = useState(holdsSelected);
  if (held !== holdsSelected) {
    setHeld(holdsSelected);
    if (holdsSelected) setOpen(true);
  }
  const expanded = props.filtering || open;
  return (
    <>
      <Button variant="ghost" size="sm" aria-label={name} aria-expanded={expanded}
        className={row} onClick={() => { if (!props.filtering) setOpen(!open); }}>
        <Icon name="chevron-right" className={expanded ? 'rotate-90 motion-safe:transition-transform' : 'motion-safe:transition-transform'} />
        <FileIcon name={name} expanded={expanded} /><span className="truncate">{name}</span>
        {props.changedFolders?.has(props.prefix) && <span title="Contains changes" className="ml-auto size-1.5 shrink-0 rounded-full bg-warning" />}
      </Button>
      {expanded && <div className="ml-3 border-l border-foreground/20"><Branch {...props} /></div>}
    </>
  );
}

function Branch({ folder, prefix, ...props }: BranchProps) {
  return (
    <>
      {Array.from(folder.folders, ([name, child]) => (
        <Directory key={name} name={name} folder={child} prefix={`${prefix}${name}/`} {...props} />
      ))}
      {folder.files.map((path) => {
        const change = props.changes.get(path);
        const name = path.slice(path.lastIndexOf('/') + 1);
        return (
          <Button key={path} variant="ghost" size="sm" title={path} aria-label={change ? change.status + ' ' + path : path}
            aria-current={path === props.selectedPath || undefined}
            className={cn(row, path === props.selectedPath && 'bg-selection font-medium')} onClick={() => props.onOpen(path)}>
            <span className="w-4 shrink-0" /><FileIcon name={name} />
            <span className="min-w-0 flex-1 truncate text-left">{name}</span>
            {change && <ChangeBadge status={change.status} />}
          </Button>
        );
      })}
    </>
  );
}

interface SourceTreeProps extends TreeProps {
  paths: readonly string[];
  /** Shows only paths containing this, ignoring case. */
  filter?: string | undefined;
  showFolderDots?: boolean | undefined;
}

export function SourceTree({ paths, filter = '', showFolderDots, ...props }: SourceTreeProps) {
  const query = filter.trim().toLowerCase();
  const root = useMemo(() => foldersOf(query ? paths.filter(path => path.toLowerCase().includes(query)) : paths), [paths, query]);
  const changedFolders = useMemo(() => (showFolderDots && props.changes.size > 0 ? changedFoldersOf(props.changes) : null), [showFolderDots, props.changes]);
  return <div className="min-w-0 text-[13px]"><Branch folder={root} prefix="" filtering={query !== ''} changedFolders={changedFolders} {...props} /></div>;
}
