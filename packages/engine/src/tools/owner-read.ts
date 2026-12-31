import { OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { primarySource } from '../acp/chat-runner';
import { pairingFolder } from '../acp/pairing-place';
import { lookupOwner } from '../guardrails/lookup';
import { JobCaller } from '../pipeline/remote';
import type { ToolCaller } from './server';

function request({ ownerId, cursor, limit, ...extra }: Readonly<Record<string, unknown>>) {
  if (Object.keys(extra).length || typeof ownerId !== 'string' || !ownerId ||
      (cursor !== undefined && typeof cursor !== 'string') || (limit !== undefined && typeof limit !== 'number')) {
    throw new Error('Expected an owner ID and optional cursor and limit');
  }
  return { ownerId, page: { ...(cursor !== undefined && { cursor }), ...(limit !== undefined && { limit }) } };
}

/** files_read owner_sites receives only the action's arguments, after composeTools strips action. */
export function ownerReadTool({ conn, repoDir }: { conn: SqlConnection; repoDir: string }) {
  const owners = new OwnersStore(conn);
  return async (args: Readonly<Record<string, unknown>>, caller: ToolCaller) => {
    const { ownerId, page } = request(args);
    if (caller.role === 'worker' || caller.dispatchId !== null) {
      const job = JobCaller.inputOf(caller);
      if (!job?.inputCommit) throw new Error('No active job for owner lookup');
      const base = job.localPath === null ? job.inputCommit : null;
      const result = await lookupOwner(job.localPath ?? repoDir, owners.read(), ownerId, { ...page, base });
      // The turn can end while Git is reading the snapshot.
      if (JobCaller.inputOf(caller) !== job) throw new Error('Job expired during owner lookup');
      return base === null ? result : { ...result, source: 'starting snapshot', inputCommit: base };
    }

    const folder = caller.role === 'lead' && primarySource(conn, caller.sessionId)
      ? repoDir : pairingFolder(conn, caller.sessionId);
    if (!folder) throw new Error('No authorized workspace for owner lookup');
    return lookupOwner(folder, owners.read(), ownerId, page);
  };
}
