import { recordUrlOf, type InboxItem, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { MilestoneChangesTab, ReleaseChangesTab } from './diff/SliceChangesTab';
import { OpenedRecord } from './records';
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
  if (attachment.kind !== 'code') return <SavedRecord projectId={projectId} path={attachment.path} onClose={onClose} />;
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

/** A saved record in the file viewer; a read that fails says why in a sheet of its own. */
function SavedRecord({ projectId, path, onClose }: { readonly projectId: string; readonly path: string; readonly onClose: () => void }) {
  const [failure, setFailure] = useState<string | null>(null);
  // the viewer closes itself after a failed read: the failure keeps this open instead
  const failed = useRef(false);
  if (failure !== null) {
    return (
      <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" title="Couldn't open the file">
        <p role="alert" className="caption px-4 py-4 text-destructive wrap-anywhere">{failure}</p>
      </Sheet>
    );
  }
  const fail = (message: string) => {
    failed.current = true;
    setFailure(message);
  };
  return <OpenedRecord record={{ path, url: recordUrlOf(projectId, path) }} onFail={fail} onClose={() => !failed.current && onClose()} />;
}
