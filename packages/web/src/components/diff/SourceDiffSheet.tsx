import type { SliceId } from '@relay-v3/contract';
import { useTransport } from '../../transport/react';
import { type ComponentProps, memo, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { CodeMinimap } from './CodeMinimap';
import { FileIcon, isImageFile } from './file-icons';
import { Sheet } from '../relay/Templates';
import { DiffStat, hasChanges, Hunks, sameControls, Truncated, useSyntax } from './DiffFile';
import type { DiffFileData, FullFiles } from './diff-state';

export function useLoadFullFile(projectId: string, sliceId: SliceId | null) {
  const socket = useTransport();
  return useCallback(async (path: string) => {
    const target = sliceId === null ? { target: 'working' as const } : { target: 'slice' as const, sliceId };
    const diff = await socket.call('git.diff', { ...target, path, fullFile: true }, projectId);
    return diff.files.find(item => item.path === path);
  }, [socket, projectId, sliceId]);
}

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

export type DiffReview = Required<Pick<ComponentProps<typeof Hunks>, 'controls' | 'onLine' | 'looks'>> & {
  full: Pick<FullFiles, 'loaded' | 'onLoaded'>;
  load: (path: string) => Promise<DiffFileData>;
};

function InlineDiff({ file, id, review }: { file: DiffFileData; id: string; review: DiffReview | undefined }) {
  const { controls = null, onLine, looks = [] } = review ?? {};
  const message = notice(file);
  const truncated = review && file.truncated && !file.binary;
  return (
    <div className="min-w-0 overflow-x-auto">
      {message && !truncated && <p className="small p-3 text-muted-foreground">{message}</p>}
      {!file.binary && <Hunks id={id} compact={!controls} file={file} controls={controls} onLine={onLine} looks={looks} />}
      {truncated && <Truncated file={file} loaded={review.full.loaded.has(file.path)}
        load={async () => review.full.onLoaded(await review.load(file.path))} />}
    </div>
  );
}

// Typing in a review must not rebuild hunks in every other open file.
export const SourceDiff = memo(InlineDiff, (prev, next) => {
  if (prev.file !== next.file || prev.id !== next.id) return false;
  const a = prev.review;
  const b = next.review;
  if (!a || !b) return a === b;
  return a.looks === b.looks && a.onLine === b.onLine && a.load === b.load
    && a.full.onLoaded === b.full.onLoaded && a.full.loaded === b.full.loaded
    && sameControls(next.file.path, a.controls, b.controls);
});
