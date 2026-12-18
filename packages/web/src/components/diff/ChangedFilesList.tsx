import { useEffect, useId, useRef, useState } from 'react';
import { Button, IconButton } from '../relay/Button';
import { ChangeBadge, DiffStat, lineId } from './DiffFile';
import type { DiffFileData } from './diff-state';
import type { Focus } from './LookClosely';
import { SourceDiff, SourceDiffSheet, type DiffReview, type useLoadFullFile } from './SourceDiffSheet';

interface ListProps {
  files: readonly DiffFileData[];
  projectId: string | null;
  loadFullFile: ReturnType<typeof useLoadFullFile>;
  review?: DiffReview;
  focus?: Focus | null;
}

export function ChangedFilesList({ files, projectId, loadFullFile, review, focus }: ListProps) {
  const [selected, select] = useState<string>();
  return (
    <div className="flex min-w-0 flex-col gap-2 text-[13px] tabular-nums">
      {files.map(file => <Change key={file.path} file={file} onOpen={() => select(file.path)}
        review={review} focus={focus?.path === file.path ? focus : null} />)}
      {selected && <SourceDiffSheet key={selected} path={selected} loadFullFile={loadFullFile}
        projectId={projectId} onClose={() => select(undefined)} />}
    </div>
  );
}

function Change({ file, onOpen, review, focus }: {
  file: DiffFileData;
  onOpen: () => void;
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
    <section id={id} aria-label={file.path} className="min-w-0 rounded-lg border border-hairline bg-card">
      <div className="flex items-center">
        <Button variant="ghost" icon={expanded ? 'chevron-down' : 'chevron-right'}
          className="min-w-0 flex-1 gap-1.5 px-2 max-md:min-h-11"
          aria-label={file.status + ' ' + file.path} aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
          <ChangeBadge status={file.status} />
          <span className="flex min-w-0 flex-1 items-center gap-1 text-left">
            <span className="truncate">{file.path.slice(split)}</span>
            <span className="shrink-[2] truncate text-xs text-muted-foreground">{file.path.slice(0, split)}</span>
          </span>
          <DiffStat {...file} />
        </Button>
        <IconButton icon="ArrowSquareOut" label={`Open full diff for ${file.path}`} onClick={onOpen}
          className="text-muted-foreground max-md:size-11" />
      </div>
      {expanded && <SourceDiff id={id} file={file} review={review} />}
    </section>
  );
}
