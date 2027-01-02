import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { GIT_PROCEDURES } from './git';
import { count, milestoneId, name, procedure, sessionId, sliceId, timestamp, workKey } from './common';

/** Where a pairing workspace stands: `working` (editable), locked while Lead reviews it, handed to review and merge, or thrown away. */
const workspaceState = oneOf(['working', 'handed_to_lead', 'handed_off', 'discarded']);

/**
 * One pairing workspace: the conversation that works in it, its own branch, and what it was started for. `sliceId` is
 * the slice a hand-off made (or the one it was started for); either link is null once what it named is gone.
 */
const pairingWorkspace = object({
  sessionId, title: string(), state: workspaceState, branch: name,
  milestoneId: nullable(milestoneId), sliceId: nullable(sliceId),
  createdAt: timestamp, handedOffAt: nullable(timestamp), lockedForLeadAt: nullable(timestamp), discardedAt: nullable(timestamp),
  /** The backlog item the conversation was started from (or, once handed off, its slice's); absent when none. */
  ticket: optional(workKey),
  /** Whether the conversation has a reply past the owner's read cursor, as on a chat's summary. */
  unread: optional(boolean()),
});

/** Every workspace still being worked in, and the newest few that were handed off or discarded, newest first. */
export const pairingWorkspaces = object({ workspaces: array(pairingWorkspace) });

export const WORKSPACE_PROCEDURES = {
  /**
   * Pairing workspaces, one procedure for all of them: `list` them (as the `worktrees` view shows them), `start` the
   * one of a conversation (or, with no `sessionId`, a new conversation with an optional `title` and first `prompt`),
   * `handToLead` to lock it for Lead's review, `unlock` it to keep editing, read its live `diff` (everything changed since its base, committed or not, within
   * `DIFF_LIMITS`; `path` answers that one file alone, paged from `startLine`), `handOff` its changes to review and merge, or `discard` it.
   * A hand-off is refused unless the conversation is quiet and the branch safe, and is safe to repeat; a discard is
   * refused once handed off.
   */
  'git.workspace': procedure(
    discriminated(
      'op',
      object({ op: literal('list') }),
      object({
        op: literal('start'), sessionId: optional(sessionId), milestoneId: optional(milestoneId), sliceId: optional(sliceId),
        title: optional(name), prompt: optional(name),
      }),
      object({ op: literal('diff'), sessionId, path: optional(name), fullFile: optional(boolean()), startLine: optional(count) }),
      object({ op: literal('handOff'), sessionId, title: optional(name), intent: optional(name), mode: optional(oneOf(['review', 'quick'])) }),
      object({ op: literal('discard'), sessionId }),
      object({ op: literal('handToLead'), sessionId, note: optional(name) }),
      object({ op: literal('unlock'), sessionId }),
    ),
    discriminated(
      'op',
      object({ op: literal('list'), ...pairingWorkspaces.shape }),
      object({ op: literal('start'), sessionId, path: name, branch: nullable(name) }),
      object({ op: literal('diff'), diff: GIT_PROCEDURES['git.diff'].output }),
      object({ op: literal('handOff'), sliceId, alreadyHandedOff: boolean() }),
      object({ op: literal('discard') }),
      object({ op: literal('handToLead'), lockedAt: timestamp }),
      object({ op: literal('unlock') }),
    ),
  ),
} as const;
