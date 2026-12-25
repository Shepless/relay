import { useEffect, useMemo, useState } from 'react';
import { enqueueLeadDraftHandoff } from '../architecture/lead-draft-handoff';
import { ChangedFilesList } from '../diff/ChangedFilesList';
import { DiffStat, hasChanges } from '../diff/DiffFile';
import type { Diff, DiffFileData } from '../diff/diff-state';
import { FileIcon } from '../diff/file-icons';
import { useCopyPath } from '../FileViewerModal';
import { Button, IconButton } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { SegmentedControl } from '../relay/SegmentedControl';

interface CodeFileViewerProps {
  path: string;
  /** A line of the current file to highlight and scroll to. */
  line?: number | undefined;
  projectId: string;
  /** Lets the image preview read the file off disk: only the primary checkout is served. */
  preview: boolean;
  /** The checkout's name when it isn't the primary one, so Lead knows which copy is meant. */
  checkout: string | null;
  /** The latest Source snapshot: a new one reads the file again. */
  revision: Diff;
  loadFullFile: (path: string) => Promise<DiffFileData | undefined>;
  phone: boolean;
}

/** The new side of a diff alone: what the file says now, with no change marks. */
function rawOf(file: DiffFileData): DiffFileData {
  return {
    ...file, additions: 0, deletions: 0,
    hunks: file.hunks.map(hunk => ({ ...hunk, lines: hunk.lines.filter(line => line.kind !== 'del').map(line => ({ ...line, kind: 'context' as const })) })),
  };
}

function useFile(path: string, loadFullFile: CodeFileViewerProps['loadFullFile'], revision: Diff) {
  const [attempt, setAttempt] = useState(0);
  const [file, setFile] = useState<DiffFileData | 'loading' | 'error'>('loading');
  useEffect(() => {
    let active = true;
    loadFullFile(path).then(
      result => { if (active) setFile(result ?? 'error'); },
      () => { if (active) setFile('error'); },
    );
    return () => { active = false; };
  }, [loadFullFile, path, revision, attempt]);
  const retry = () => {
    setFile('loading');
    setAttempt(value => value + 1);
  };
  return { file, retry };
}

function FileActions({ projectId, path, line, checkout, phone }: Pick<CodeFileViewerProps, 'projectId' | 'path' | 'line' | 'checkout' | 'phone'>) {
  const { said, icon, copy, reset } = useCopyPath(path);
  const askLead = () => enqueueLeadDraftHandoff(projectId,
    `About \`${path}${line === undefined ? '' : `:${line}`}\`${checkout ? ` in ${checkout}` : ''}: `);
  if (phone) return <>
    <IconButton size="md" icon={icon} label={said} onClick={copy} onBlur={reset} />
    <IconButton size="md" icon="message-square" label="Ask Lead" onClick={askLead} />
  </>;
  return <>
    <Button variant="ghost" size="sm" icon={icon} onClick={copy} onBlur={reset}>{said}</Button>
    <Button variant="ghost" size="sm" icon="message-square" onClick={askLead}>Ask Lead</Button>
  </>;
}

/** One file of a checkout, full height: raw or as a diff, with its path to copy or to hand to Lead. Key it by path and line. */
export function CodeFileViewer({ path, line, projectId, preview, checkout, revision, loadFullFile, phone }: CodeFileViewerProps) {
  const { file, retry } = useFile(path, loadFullFile, revision);
  const [mode, setMode] = useState(line === undefined ? 'diff' : 'raw');
  const loaded = typeof file === 'string' ? null : file;
  const changed = loaded !== null && hasChanges(loaded);
  const comparable = changed && loaded.status !== 'added' && loaded.status !== 'deleted';
  const shown = useMemo(() => (loaded && comparable && mode === 'raw' ? rawOf(loaded) : loaded), [loaded, comparable, mode]);
  const split = path.lastIndexOf('/') + 1;
  const name = path.slice(split);
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col tabular-nums">
      <header className="flex shrink-0 flex-col gap-0.5 border-b border-hairline py-2 pr-3 pl-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <FileIcon name={name} />
          <h2 className="m-0 min-w-0 truncate text-[13px] font-semibold">{name}</h2>
          {changed && <DiffStat {...loaded} />}
          <span className="flex-1" />
          {comparable && <SegmentedControl aria-label="File view" size="slim" value={mode} onValueChange={setMode}
            items={[{ value: 'raw', label: 'Raw' }, { value: 'diff', label: 'Diff' }]} />}
          <FileActions projectId={projectId} path={path} line={line} checkout={checkout} phone={phone} />
        </div>
        <p className="m-0 pl-6 text-xs wrap-anywhere text-muted-foreground">{split > 0 ? path.slice(0, split - 1) : 'Project root'}</p>
      </header>
      <div className="min-h-0 flex-1">
        {shown ? <ChangedFilesList files={[shown]} line={line} projectId={preview ? projectId : null} />
          : file === 'error' ? <div className="p-4 text-[13px]" role="alert">Couldn’t load this file. <Button onClick={retry}>Retry</Button></div>
            : <div className="p-4" role="status" aria-label="Reading file"><Skeleton className="h-24" /></div>}
      </div>
    </div>
  );
}
