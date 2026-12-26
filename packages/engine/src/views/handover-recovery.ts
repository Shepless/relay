// What a restart does about a handover the last engine was in the middle of. A committed one is already whole in
// `project.db` (its brief, addresses and unread mail), so only an uncommitted one needs work. Run at engine start,
// before anything can write a blob or start a handover. The runners' temporary folders go with every other session's
// (`sweepSessionRuntime`), the hidden fork session with the pipeline's recovery, and unread mail wakes its chat after
// the host's snapshots (`WakeScheduler.recover`).
import { sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { failAbandonedHandovers, hasAbandonedHandover } from './handover-cutover';

export function recoverHandovers(conn: SqlConnection, blobs: BlobStore, now: number = Date.now()): void {
  // Only an interrupted handover pays for walking `blobs/`: a brief it staged has no row naming it.
  if (!hasAbandonedHandover(conn)) return;
  blobs.removeUnfinished();
  sweepOrphanBlobs(conn, blobs);
  // Marked last, so a stop during the sweep leaves the attempt to be swept again.
  failAbandonedHandovers(conn, now);
}
