import { Sheet } from '../relay/Templates';
import { DiffStat, Hunks } from './DiffFile';
import type { DiffFileData } from './diff-state';

function notice(file: DiffFileData) {
  if (file.binary) return 'Binary file, no text diff.';
  if (file.truncated) return file.hunks.length ? 'Truncated diff · excerpt only' : 'Diff too large to display.';
  return file.hunks.length ? null : 'No text changes available.';
}

export function SourceDiffSheet({ file, onClose }: { file: DiffFileData; onClose: () => void }) {
  const split = file.path.lastIndexOf('/') + 1;
  const message = notice(file);
  return (
    <Sheet open kind="inspector" onOpenChange={(open) => !open && onClose()}
      title={file.path.slice(split)} wrapTitle
      breadcrumb={<span className="wrap-anywhere">{file.path.slice(0, split)}</span>}
      badges={<DiffStat {...file} />}>
      {message && <p className="small p-3 text-muted-foreground">{message}</p>}
      {!file.binary && <Hunks id="source" file={file} controls={null} />}
    </Sheet>
  );
}
