import { type ComponentProps, type ReactNode, memo, useEffect, useId, useRef, useState } from 'react';
import { cn } from '../../ui/cn';
import { IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { ChangeBadge, DiffStat, Hunks, LEFT_OUT, lineId, LoadLines, sameControls, useSyntax } from './DiffFile';
import { appendPage, type DiffFileData, type FullFiles } from './diff-state';
import type { Focus } from './LookClosely';
import { CodeMinimap } from './CodeMinimap';
import { isImageFile } from './file-icons';

interface ListProps {
  files: readonly DiffFileData[];
  onOpen?: (path: string) => void;
  /** Told each file whose changes are now on screen. */
  onViewed?: ((path: string) => void) | undefined;
  review?: DiffReview;
  focus?: Focus | null;
}

// The inspector already owns the file header and needs the entire scroll area.
type InspectorProps = {
  files: readonly [DiffFileData];
  projectId: string | null;
  line?: number | undefined;
  /** Reads the next page of a long file. */
  loadMore?: (() => Promise<void>) | undefined;
};

export function ChangedFilesList(props: ListProps | InspectorProps) {
  if ('projectId' in props) {
    const [file] = props.files;
    return <section aria-label={file.path} className="h-full min-w-0 tabular-nums">
      <SourceDiff file={file} id="source" projectId={props.projectId} line={props.line} loadMore={props.loadMore} />
    </section>;
  }
  const { files, onOpen, onViewed, review, focus } = props;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-[13px] tabular-nums">
      {files.map((file) => <Change key={file.path} file={file} onOpen={onOpen} onViewed={onViewed}
        review={review} focus={focus?.path === file.path ? focus : null} />)}
    </div>
  );
}

function Change({ file, onOpen, onViewed, review, focus }: {
  file: DiffFileData;
  onOpen: ListProps['onOpen'];
  onViewed: ListProps['onViewed'];
  review: DiffReview | undefined;
  focus: Focus | null;
}) {
  const id = useId();
  const handled = useRef<Focus | null>(null);
  const [expanded, setExpanded] = useState(false);
  // A file left out of the list shows nothing until it is loaded.
  const seen = expanded && !(file.truncated && file.hunks.length === 0);
  useEffect(() => { if (seen) onViewed?.(file.path); }, [seen, onViewed, file.path]);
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
  if (file.truncated) return 'Diff not loaded.';
  return file.hunks.length ? null : empty;
}

/** How a list reads the files it was not sent and the further pages of long ones, with comments where they can be written. */
type DiffReview = Partial<Pick<ComponentProps<typeof Hunks>, 'controls' | 'onLine' | 'looks'>> & {
  full: Pick<FullFiles, 'onLoaded'>;
  load: (path: string, startLine?: number) => Promise<DiffFileData>;
};

interface BodyProps {
  file: DiffFileData;
  id: string;
  review?: DiffReview | undefined;
  projectId?: string | null;
  line?: number | undefined;
  loadMore?: (() => Promise<void>) | undefined;
}

function renderHunks({ file, id, review, projectId, line }: BodyProps, syntax: ReturnType<typeof useSyntax>) {
  if (file.binary || !file.hunks.length) return null;
  const { controls = null, onLine, looks = [] } = review ?? {};
  return <Hunks id={id} syntax={syntax} file={file} compact={projectId === undefined && !controls}
    controls={controls} onLine={onLine} looks={looks} target={line} />;
}

/** What reads the rest of a file: its whole diff when the list left it out, else the page after the last one shown. */
function moreOf({ file, review, loadMore }: BodyProps) {
  if (file.binary) return null;
  if (review && file.truncated) {
    return <LoadLines note={LEFT_OUT[file.truncatedReason ?? 'file_too_large']} label="Load diff"
      load={async () => review.full.onLoaded(await review.load(file.path))} />;
  }
  const { nextLine } = file;
  if (nextLine === undefined) return null;
  const load = review ? async () => review.full.onLoaded(appendPage(file, await review.load(file.path, nextLine))) : loadMore;
  return load ? <LoadLines note="This file continues." label="Load more lines" load={load} /> : null;
}

/** The line over a file's hunks; none where the button to load it says why instead. */
const bodyNotice = ({ file, review, projectId }: BodyProps) =>
  review && file.truncated && !file.binary ? null : notice(file, projectId === undefined ? undefined : 'Empty file.');

function FileBody(props: BodyProps) {
  const { file, projectId } = props;
  const inspector = projectId !== undefined;
  const syntax = useSyntax(file, inspector);
  const message = bodyNotice(props);
  const hunks = renderHunks(props, syntax);
  return (
    <div className={inspector ? 'flex h-full min-w-0 flex-col' : 'min-w-0 overflow-x-auto'}>
      {message && <p className="small p-3 text-muted-foreground">{message}</p>}
      {inspector ? <Inspector file={file} projectId={projectId} syntax={syntax} line={props.line}>{hunks}</Inspector> : hunks}
      {moreOf(props)}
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

const PLAIN_PROPS = ['file', 'id', 'projectId', 'line', 'loadMore'] as const;

// Typing in a review must not rebuild hunks in every other open file.
const SourceDiff = memo(FileBody, (prev, next) => {
  if (PLAIN_PROPS.some((key) => prev[key] !== next[key])) return false;
  const a = prev.review;
  const b = next.review;
  if (!a || !b) return a === b;
  return a.looks === b.looks && a.onLine === b.onLine && a.load === b.load
    && a.full.onLoaded === b.full.onLoaded
    && sameControls(next.file.path, a.controls ?? null, b.controls ?? null);
});
