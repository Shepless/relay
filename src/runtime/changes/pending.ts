import type { FileChange } from '../../shared/contracts/changes';

/** When a chat's changes were last kept: all of them, and file by file. */
export interface Kept {
  all?: number;
  files?: Record<string, number>;
}

/**
 * The changes that are a chat's own to keep or undo. A folder is shared: other chats work in it,
 * the user edits it, and Relay writes its own files there (job reports, a spec's agreed mark). So a
 * file that differs from when this chat last looked is only this chat's when an agent in it changed
 * that file, and did so after the chat's changes to it were last kept. Without this, keeping a
 * change in one chat left it waiting again in every other chat on the same folder.
 */
export function ownChanges(differing: FileChange[], touched: { path: string; at: number }[], kept: Kept = {}): FileChange[] {
  return differing.filter((file) => {
    const since = Math.max(kept.all ?? 0, kept.files?.[file.path] ?? 0);
    return touched.some((change) => change.path === file.path && change.at > since);
  });
}
