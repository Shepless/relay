import { useMemo, useState } from 'react';
import { ChangeBadge } from './diff/DiffFile';
import type { DiffFileData } from './diff/diff-state';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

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
  onOpen: (file: DiffFileData) => void;
  filtering: boolean;
}

interface BranchProps extends TreeProps {
  folder: Folder;
}

function Directory({ name, ...props }: BranchProps & { name: string }) {
  const [expanded, setExpanded] = useState(props.filtering);
  return (
    <>
      <Button variant="ghost" size="sm" aria-label={name} aria-expanded={expanded}
        className="min-h-11 w-full justify-start gap-1.5 px-1 md:min-h-7" onClick={() => setExpanded(!expanded)}>
        <Icon name={expanded ? 'CaretDown' : 'CaretRight'} />
        <Icon name="Folder" /><span className="truncate">{name}</span>
      </Button>
      {expanded && <div className="ml-2 border-l border-hairline pl-2"><Branch {...props} /></div>}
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
        const label = <><Icon name="FileCode" /><span className="min-w-0 flex-1 truncate text-left">{path.slice(path.lastIndexOf('/') + 1)}</span></>;
        return change ? (
          <Button key={path} variant="ghost" size="sm" aria-label={change.status + ' ' + path} className="min-h-11 w-full px-1 md:min-h-7" onClick={() => props.onOpen(change)}>
            {label}<ChangeBadge status={change.status} />
          </Button>
        ) : <div key={path} title={path} className="flex min-h-7 items-center gap-2 px-1 text-muted-foreground">{label}</div>;
      })}
    </>
  );
}

export function SourceTree({ paths, ...props }: TreeProps & { paths: readonly string[] }) {
  const root = useMemo(() => foldersOf(paths), [paths]);
  return <div className="text-[13px]"><Branch key={String(props.filtering)} folder={root} {...props} /></div>;
}
