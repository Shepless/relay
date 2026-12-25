import { type ComponentProps, type ReactNode, memo, useEffect, useId, useRef, useState } from 'react';
import { cn } from '../../ui/cn';
import { IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { ChangeBadge, DiffStat, Hunks, lineId, sameControls, Truncated, useSyntax } from './DiffFile';
import type { DiffFileData, FullFiles } from './diff-state';
import type { Focus } from './LookClosely';
import { CodeMinimap } from './CodeMinimap';
import { isImageFile } from './file-icons';

interface ListProps {
  files: readonly DiffFileData[];
  onOpen?: (path: string) => void;
  review?: DiffReview;
  focus?: Focus | null;
}

// The inspector already owns the file header and needs the entire scroll area.
type InspectorProps = { files: readonly [DiffFileData]; projectId: string | null; line?: number | undefined };

export function ChangedFilesList(props: ListProps | InspectorProps) {
  if ('projectId' in props) {
    const [file] = props.files;
    return <section aria-label={file.path} className="h-full min-w-0 tabular-nums">
      <SourceDiff file={file} id="source" projectId={props.projectId} line={props.line} />
    </section>;
  }
  const { files, onOpen, review, focus } = props;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-[13px] tabular-nums">
      {files.map((file) => <Change key={file.path} file={file} onOpen={onOpen}
        review={review} focus={focus?.path === file.path ? focus : null} />)}
    </div>
  );
}

function Change({ file, onOpen, review, focus }: {
  file: DiffFileData;
  onOpen: ListProps['onOpen'];
  review: DiffReview | undefined;
  focus: Focus | null;
}) {
  const id = useId();
  const handled = useRef<Focus | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!focus || handled.current === focus) return;
    if (!expanded) { setExpanded(true); return; }
    handled.current = focus;
    (document.getElementById(lineId(id, focus.line)) ?? document.getElementById(id))?.scrollIntoView({ block: 'center' });
  }, [expanded, focus, id]);
  const split = file.path.lastIndexOf('/') + 1;
  return (
    <section id={id} aria-label={file.path} className="min-w-0 overflow-hidden rounded-lg border border-hairline bg-card">
      <div className="flex items-center transition-colors has-[>[data-diff-toggle]:hover]:bg-secondary has-[>[data-diff-toggle]:active]:bg-foreground/12">
        <button type="button" data-diff-toggle
          className="flex min-w-0 flex-1 cursor-pointer touch-row items-center gap-2 px-2.5 py-2 text-left text-foreground select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
          aria-label={file.status + ' ' + file.path} aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
          <Icon name="chevron-right" size={14} className={cn('text-muted-foreground motion-safe:transition-transform duration-150', expanded && 'rotate-90')} />
          <ChangeBadge status={file.status} />
          <span className="flex min-w-0 flex-1 flex-col text-left md:flex-row md:items-center md:gap-1.5">
            <span className="truncate font-medium">{file.path.slice(split)}</span>
            {split > 0 && <span className="truncate text-xs font-normal text-muted-foreground">{file.path.slice(0, split)}</span>}
          </span>
          <SliceCodes file={file} />
          <DiffStat {...file} />
        </button>
        {onOpen && <IconButton icon="external-link" label={`Open full diff for ${file.path}`} onClick={() => onOpen(file.path)}
          className="text-muted-foreground" />}
      </div>
      {expanded && <div className="motion-screen"><SourceDiff id={id} file={file} review={review} /></div>}
    </section>
  );
}

// Only release diffs tag files with the slices that changed them; a slice's own diff sends none.
function SliceCodes({ file }: { file: DiffFileData }) {
  if (file.slices.length === 0) return null;
  return (
    <span aria-label={`Slices that changed ${file.path}`} className="inline-flex shrink-0 items-center gap-1">
      {file.slices.map((slice) => (
        <span key={slice.sliceId} title={slice.title} className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-[11px] font-normal text-muted-foreground">
          {slice.code}
        </span>
      ))}
    </span>
  );
}

function notice(file: DiffFileData, empty = 'No text changes available.') {
  if (file.binary) return 'Binary file, no text diff.';
  if (file.truncated) return file.hunks.length ? 'Truncated diff · excerpt only' : 'Diff too large to display.';
  return file.hunks.length ? null : empty;
}

type DiffReview = Required<Pick<ComponentProps<typeof Hunks>, 'controls' | 'onLine' | 'looks'>> & {
  full: Pick<FullFiles, 'loaded' | 'onLoaded'>;
  load: (path: string) => Promise<DiffFileData>;
};

interface BodyProps {
  file: DiffFileData;
  id: string;
  review?: DiffReview | undefined;
  projectId?: string | null;
  line?: number | undefined;
}

function renderHunks({ file, id, review, projectId, line }: BodyProps, syntax: ReturnType<typeof useSyntax>) {
  if (file.binary || !file.hunks.length) return null;
  const { controls = null, onLine, looks = [] } = review ?? {};
  return <Hunks id={id} syntax={syntax} file={file} compact={projectId === undefined && !controls}
    controls={controls} onLine={onLine} looks={looks} target={line} />;
}

function FileBody(props: BodyProps) {
  const { file, review, projectId } = props;
  const inspector = projectId !== undefined;
  const syntax = useSyntax(file, inspector);
  const truncated = review && file.truncated && !file.binary;
  const message = notice(file, inspector ? 'Empty file.' : undefined);
  const hunks = renderHunks(props, syntax);
  return (
    <div className={inspector ? 'flex h-full min-w-0 flex-col' : 'min-w-0 overflow-x-auto'}>
      {message && !truncated && <p className="small p-3 text-muted-foreground">{message}</p>}
      {inspector ? <Inspector file={file} projectId={projectId} syntax={syntax} line={props.line}>{hunks}</Inspector> : hunks}
      {truncated && <Truncated file={file} loaded={review.full.loaded.has(file.path)}
        load={async () => review.full.onLoaded(await review.load(file.path))} />}
    </div>
  );
}

function Inspector({ file, projectId, syntax, line, children }: {
  file: DiffFileData;
  projectId: string | null;
  syntax: ReturnType<typeof useSyntax>;
  line: number | undefined;
  children: ReactNode;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (line !== undefined) scroll.current?.querySelector(`[id="${lineId('source', line)}"]`)?.scrollIntoView({ block: 'center' });
  }, [line]);
  const [imageFailed, setImageFailed] = useState(false);
  const preview = projectId && file.status !== 'deleted' && (file.binary || file.truncated) && isImageFile(file.path);
  return (
    <>
      {preview && !imageFailed && <img className="min-h-0 object-contain" alt={file.path} onError={() => setImageFailed(true)}
        src={`/api/file/${encodeURIComponent(projectId)}/${file.path.split('/').map(encodeURIComponent).join('/')}`} />}
      {children && <div className="flex min-h-0 flex-1">
        <div ref={scroll} tabIndex={0} className="min-w-0 flex-1 overflow-auto md:whitespace-pre md:[&_code]:whitespace-pre">
          {children}
        </div>
        <CodeMinimap syntax={syntax} file={file} scroll={scroll} />
      </div>}
    </>
  );
}

// Typing in a review must not rebuild hunks in every other open file.
const SourceDiff = memo(FileBody, (prev, next) => {
  if (prev.file !== next.file || prev.id !== next.id || prev.projectId !== next.projectId || prev.line !== next.line) return false;
  const a = prev.review;
  const b = next.review;
  if (!a || !b) return a === b;
  return a.looks === b.looks && a.onLine === b.onLine && a.load === b.load
    && a.full.onLoaded === b.full.onLoaded && a.full.loaded === b.full.loaded
    && sameControls(next.file.path, a.controls, b.controls);
});
