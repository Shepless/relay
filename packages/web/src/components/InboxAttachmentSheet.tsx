import { recordUrlOf, type InboxItem, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useState } from 'react';
import { MilestoneChangesTab, ReleaseChangesTab } from './diff/SliceChangesTab';
import { useFileMeta } from './FileCard';
import { FileToolbar, FileView } from './FileViewerModal';
import { OwnerSurface } from './relay/OwnerSurface';
import { Skeleton } from './relay/Extras';
import { Sheet } from './relay/Templates';
import { SliceSlideOver } from './SliceSlideOver';

interface InboxAttachmentSheetProps {
  readonly projectId: string;
  readonly attachment: NonNullable<InboxItem['attachment']>;
  /** The release a milestone's code went out in, if it has one. */
  readonly releaseId?: string | undefined;
  readonly title: string;
  readonly onClose: () => void;
}

/**
 * What an item's attachment opens, over the screen the owner is on: a build on its Changes tab, a release's or
 * milestone's changes, or the saved design, report or document. It is chosen by the attachment alone.
 */
export function InboxAttachmentSheet({ projectId, attachment, releaseId, title, onClose }: InboxAttachmentSheetProps) {
  if (attachment.kind !== 'code') return <SavedRecord projectId={projectId} path={attachment.path} title={title} onClose={onClose} />;
  if (attachment.sliceId !== undefined) return <SliceChanges projectId={projectId} sliceId={attachment.sliceId} onClose={onClose} />;
  return <ChangesSheet projectId={projectId} releaseId={releaseId} milestoneId={attachment.milestoneId} title={title} onClose={onClose} />;
}

/** The build inspector, opened on what it changed; it can follow on to another build. */
function SliceChanges({ projectId, sliceId, onClose }: { readonly projectId: string; readonly sliceId: SliceId; readonly onClose: () => void }) {
  const [shown, setShown] = useState(sliceId);
  return <SliceSlideOver projectId={projectId} sliceId={shown} initialTab="changes" onClose={onClose} onOpenSlice={setShown} />;
}

interface ChangesSheetProps {
  readonly projectId: string;
  readonly releaseId: string | undefined;
  readonly milestoneId: MilestoneId | undefined;
  readonly title: string;
  readonly onClose: () => void;
}

function ChangesSheet({ projectId, releaseId, milestoneId, title, onClose }: ChangesSheetProps) {
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" className="max-md:h-[92vh]" title={title} wrapTitle>
      <div className="px-4 py-4 text-[13px] md:px-6">
        {releaseId !== undefined ? <ReleaseChangesTab projectId={projectId} releaseId={releaseId} />
          : milestoneId !== undefined ? <MilestoneChangesTab projectId={projectId} milestoneId={milestoneId} />
            : <p className="text-muted-foreground">There are no changes to show for this item.</p>}
      </div>
    </Sheet>
  );
}

/** A saved design, report or document in the file viewer's own body, or why it cannot be read. */
function SavedRecord({ projectId, path, title, onClose }: { readonly projectId: string; readonly path: string; readonly title: string; readonly onClose: () => void }) {
  const url = recordUrlOf(projectId, path);
  const file = useFileMeta(url);
  return (
    <Sheet
      open onOpenChange={(open) => !open && onClose()} kind="inspector" className="max-md:h-[92vh]" title={title} wrapTitle
      below={file.status === 'ready' && (
        <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-hairline px-4 pb-2 md:px-6">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={path}>{path}</span>
          <FileToolbar path={path} url={url} kind={file.meta.kind} />
        </div>
      )}
    >
      {file.status === 'ready' ? <div className="flex h-full min-h-0 flex-col"><FileView url={url} name={path.split('/').at(-1) ?? path} meta={file.meta} line={null} /></div>
        : file.status === 'failed' ? <OwnerSurface variant="inline" prefix="Couldn’t open the attachment" surface={file.error} />
          : <div role="status" aria-busy="true" aria-label="Reading the file" className="px-4 py-4 md:px-6"><Skeleton className="h-40 w-full" /></div>}
    </Sheet>
  );
}
