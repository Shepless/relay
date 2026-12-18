import { useMemo, useState } from 'react';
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
}

interface BranchProps extends TreeProps {
  folder: Folder;
}

const row = 'h-6 pointer-coarse:h-11 w-full justify-start gap-1 px-1 font-normal text-foreground aria-expanded:bg-transparent';

function Directory({ name, ...props }: BranchProps & { name: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <Button variant="ghost" size="sm" aria-label={name} aria-expanded={expanded}
        className={row} onClick={() => setExpanded(!expanded)}>
        <Icon name="chevron-right" className={expanded ? 'rotate-90 motion-safe:transition-transform' : 'motion-safe:transition-transform'} />
        <FileIcon name={name} expanded={expanded} /><span className="truncate">{name}</span>
      </Button>
      {expanded && <div className="ml-3 border-l border-foreground/20"><Branch {...props} /></div>}
    </>
  );
}

function Branch({ folder, ...props }: BranchProps) {
  return (
    <>
      {Array.from(folder.folders, ([name, child]) => (
        <Directory key={name} name={name} folder={child} {...props} />
      ))}
      {folder.files.map((path) => {
        const change = props.changes.get(path);
        const name = path.slice(path.lastIndexOf('/') + 1);
        return (
          <Button key={path} variant="ghost" size="sm" title={path} aria-label={change ? change.status + ' ' + path : path}
            className={row} onClick={() => props.onOpen(path)}>
            <span className="w-4 shrink-0" /><FileIcon name={name} />
            <span className="min-w-0 flex-1 truncate text-left">{name}</span>
            {change && <ChangeBadge status={change.status} />}
          </Button>
        );
      })}
    </>
  );
}

export function SourceTree({ paths, ...props }: TreeProps & { paths: readonly string[] }) {
  const root = useMemo(() => foldersOf(paths), [paths]);
  return <div className="min-w-0 text-[13px]"><Branch folder={root} {...props} /></div>;
}
