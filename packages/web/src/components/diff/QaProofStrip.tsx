import { recordTitleOf, recordUrlOf, type SliceAttachment } from '@relay-v3/contract';
import { useCallback, useState } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { Button } from '../relay/Button';
import { FileThumb } from '../FileThumb';
import { OpenedRecord } from '../records';

/** The slice's Visual QA screenshots, newest attached first; null when it has none. */
export function QaProofStrip({ projectId, attachments }: { readonly projectId: string; readonly attachments: readonly Pick<SliceAttachment, 'path' | 'kind'>[] | undefined }) {
  const [opened, setOpened] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = useCallback(() => setOpened(null), []);
  const shots = (attachments ?? []).filter((attachment) => attachment.kind === 'screenshot').reverse();
  if (shots.length === 0) return null;
  return (
    <section aria-label="Visual QA proof" className="flex flex-col gap-1.5">
      <h4 className="label">Visual QA proof</h4>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {shots.map(({ path }) => (
          <button key={path} type="button" aria-label={`Open ${recordTitleOf(path)}`} onClick={() => { setError(null); setOpened(path); }}
            className="flex shrink-0 cursor-pointer flex-col items-start gap-1 rounded-md border border-border p-1.5 text-left text-xs hover:border-primary max-md:min-h-11">
            <FileThumb projectId={projectId} file={{ path, kind: 'screenshot', name: recordTitleOf(path), mtimeMs: 0 }} />
            <span className="max-w-32 truncate">{recordTitleOf(path)}</span>
          </button>
        ))}
      </div>
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {opened !== null && <OpenedRecord key={opened} record={{ path: opened, url: recordUrlOf(projectId, opened) }} onClose={close} onFail={setError} />}
    </section>
  );
}

/** Opens the slice's live worktree in Preview; nothing while it has none. */
export function PreviewSliceButton({ projectId, worktree, size = 'md' }: { readonly projectId: string; readonly worktree: { readonly path: string } | null; readonly size?: 'md' | 'touch' }) {
  if (worktree === null) return null;
  return <Button size={size} onClick={() => navigate(projectHref(projectId, 'preview', { target: worktree.path }))}>Preview this slice</Button>;
}
