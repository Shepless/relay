import { useEffect, useRef, useState } from 'react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { CodeMinimap } from './CodeMinimap';
import type { Syntax } from './highlight';
import { FileIcon, isImageFile } from './file-icons';
import { Sheet } from '../relay/Templates';
import { DiffStat, hasChanges, Hunks } from './DiffFile';
import type { DiffFileData } from './diff-state';

function notice(file: DiffFileData, empty = 'No text changes available.') {
  if (file.binary) return 'Binary file, no text diff.';
  if (file.truncated) return file.hunks.length ? 'Truncated diff · excerpt only' : 'Diff too large to display.';
  return file.hunks.length ? null : empty;
}

interface SheetProps {
  path: string;
  projectId: string | null;
  loadFullFile: (path: string) => Promise<DiffFileData | undefined>;
  onClose: () => void;
}

export function SourceDiffSheet({ path, projectId, loadFullFile, onClose }: SheetProps) {
  const [attempt, setAttempt] = useState(0);
  const [file, setFile] = useState<DiffFileData | 'loading' | 'error'>('loading');
  useEffect(() => {
    let active = true;
    loadFullFile(path).then(
      result => { if (active) setFile(result ?? 'error'); },
      () => { if (active) setFile('error'); },
    );
    return () => { active = false; };
  }, [loadFullFile, path, attempt]);
  const split = path.lastIndexOf('/') + 1;
  const name = path.slice(split);
  return (
    <Sheet open kind="inspector" className="max-md:h-[90dvh] md:w-[50vw] md:min-w-[520px] md:max-w-[960px]"
      onOpenChange={open => !open && onClose()} title={<><span className="mr-2 inline-block align-middle"><FileIcon name={name} /></span>{name}</>} wrapTitle
      breadcrumb={<span className="wrap-anywhere">{path.slice(0, split)}</span>}
      badges={typeof file !== 'string' && hasChanges(file) && <DiffStat {...file} />}>
      {file === 'loading' ? <div role="status" aria-label="Reading file"><Skeleton className="h-24" /></div>
        : file === 'error' ? <div className="p-3" role="alert">Couldn’t load this file. <Button onClick={() => {
          setFile('loading');
          setAttempt(value => value + 1);
        }}>Retry</Button></div>
        : <FullFile file={file} projectId={projectId} />}
    </Sheet>
  );
}

function useSyntax(file: DiffFileData) {
  const [syntax, setSyntax] = useState<Syntax>();
  useEffect(() => {
    if (file.binary || !file.hunks.length) return;
    let active = true;
    async function colorize() {
      const { highlight } = await import('./highlight');
      if (!active) return;
      const lines = file.hunks.flatMap(hunk => hunk.lines);
      const tokens = await highlight(file.path, lines.map(line => line.text));
      if (active && tokens) setSyntax(new Map(lines.map((line, i) => [line, tokens[i]!])));
    }
    void colorize().catch(error => console.warn('Syntax highlighting unavailable', error));
    return () => { active = false; };
  }, [file]);
  return syntax;
}

function FullFile({ file, projectId }: { file: DiffFileData; projectId: string | null }) {
  const syntax = useSyntax(file);
  const scroll = useRef<HTMLDivElement>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const preview = projectId && file.status !== 'deleted' && (file.binary || file.truncated) && isImageFile(file.path);
  const message = notice(file, 'Empty file.');
  return (
    <div className="flex h-full min-w-0 flex-col">
      {message && <p className="small p-3 text-muted-foreground">{message}</p>}
      {preview && !imageFailed && <img className="min-h-0 object-contain" alt={file.path} onError={() => setImageFailed(true)}
        src={`/api/file/${encodeURIComponent(projectId)}/${file.path.split('/').map(encodeURIComponent).join('/')}`} />}
      {!file.binary && file.hunks.length > 0 && <div className="flex min-h-0 flex-1">
        <div ref={scroll} tabIndex={0} className="min-w-0 flex-1 overflow-auto md:whitespace-pre md:[&_code]:whitespace-pre">
          <Hunks id="source" syntax={syntax} file={file} controls={null} />
        </div>
        <CodeMinimap syntax={syntax} file={file} scroll={scroll} />
      </div>}
    </div>
  );
}

export function SourceDiff({ file }: { file: DiffFileData }) {
  const message = notice(file);
  return (
    <div className="min-w-0 overflow-x-auto">
      {message && <p className="small p-3 text-muted-foreground">{message}</p>}
      {!file.binary && <Hunks id="source" compact file={file} controls={null} />}
    </div>
  );
}
