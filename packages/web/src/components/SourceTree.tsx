import { useMemo, useState } from 'react';
import { ChangeBadge } from './diff/DiffFile';
import type { DiffFileData } from './diff/diff-state';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { FileIcon, isImageFile } from './diff/file-icons';
import { useFileMeta } from './FileCard';
import { FileViewerModal } from './FileViewerModal';
import { Sheet } from './relay/Templates';
import { Skeleton } from './relay/Extras';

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
  openPath: ((path: string) => void) | null;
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
        <Icon name="CaretRight" className={expanded ? 'rotate-90 motion-safe:transition-transform' : 'motion-safe:transition-transform'} />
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
            className={row} onClick={() => {
              const oversizedImage = change?.truncatedReason === 'file_too_large' && isImageFile(name);
              if (props.openPath && (!change || (change.status !== 'deleted' && (change.binary || oversizedImage)))) {
                props.openPath(path);
              } else if (change) {
                props.onOpen(change);
              }
            }}>
            <span className="w-4 shrink-0" /><FileIcon name={name} />
            <span className="min-w-0 flex-1 truncate text-left">{name}</span>
            {change && <ChangeBadge status={change.status} />}
          </Button>
        );
      })}
    </>
  );
}

export function SourceTree({ paths, projectId, ...props }: Omit<TreeProps, 'openPath'> & { paths: readonly string[]; projectId: string | null }) {
  const root = useMemo(() => foldersOf(paths), [paths]);
  const [path, openPath] = useState<string>();
  return <div className="min-w-0 text-[13px]">
    <Branch folder={root} openPath={projectId === null ? null : openPath} {...props} />
    {projectId !== null && path && <ProjectFile key={path} path={path} projectId={projectId} close={() => openPath(undefined)} />}
  </div>;
}

function ProjectFile({ projectId, path, close }: { projectId: string; path: string; close: () => void }) {
  const url = `/api/file/${encodeURIComponent(projectId)}/${path.split('/').map(encodeURIComponent).join('/')}`;
  const state = useFileMeta(url);
  const onOpenChange = (open: boolean) => { if (!open) close(); };
  if (state.status === 'ready') return <FileViewerModal open onOpenChange={onOpenChange} path={path} url={url} meta={state.meta} line={null} />;
  return <Sheet open kind="inspector" title={path} wrapTitle onOpenChange={onOpenChange}>
    {state.status === 'loading' ? <Skeleton className="h-24" /> : <p role="alert">{state.error}</p>}
  </Sheet>;
}
