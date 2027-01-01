// Starting, handing off and discarding a pairing workspace. Hand-off is one pass: check, commit with the existing
// `commitPending`, then one transaction that makes the slice, links it and queues it. The queue move stamps the
// conversation as handed off (a trigger), so the lock lands with the slice; a crash before that transaction leaves a
// committed branch that a retry simply finds clean, and a crash after it leaves a finished hand-off a retry reports.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ExternalLinksStore, readSetup, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { assertOtherAgent } from '../views/primary-lead';
import { externalLinkId } from '../external/link-id';
import { currentBranch, gitTest, runGit } from '../git/git';
import { formatPairBranch, pickAvailableBranch, resolveBranchContext } from '../git/branch-name';
import { freshTargetBase, sliceCommitMessage } from '../git/merge-queue';
import { runCommand } from '../git/github';
import type { Worktree, Worktrees } from '../git/worktrees';
import type { PipelineCoordinator } from '../pipeline/coordinator';
import { quickIntent, quickTaskId, quickTitle } from '../pipeline/quick-task';

const SESSION = `SELECT s.title AS title, w.slice_id AS sliceId, w.discarded_at AS discardedAt, w.handed_off_at AS handedOffAt
  FROM worktree_sessions AS w JOIN sessions AS s ON s.id = w.session_id WHERE w.session_id = ?`;
const REPLYING = "SELECT 1 FROM turns WHERE session_id = ? AND state IN ('queued', 'running') LIMIT 1";
// Spelled exactly as the partial index `items_open_questions` is, so the planner seeks it.
const OPEN_QUESTION = `SELECT 1 FROM items INDEXED BY items_open_questions WHERE kind = 'question' AND session_id = ?
  AND (payload_json IS NULL OR NOT json_valid(payload_json) OR json_extract(payload_json, '$.state') IS NULL OR json_extract(payload_json, '$.state') = 'open') LIMIT 1`;
const PAIRABLE = `SELECT agent_name AS agent FROM sessions WHERE id = ? AND is_primary_lead = 0 AND dispatch_id IS NULL`;
// The work link follows the work: from the chat (which may be deleted) onto the slice it handed off.
const MOVE_LINK = 'UPDATE work_links SET session_id = NULL, slice_id = ? WHERE session_id = ? AND ended_at IS NULL RETURNING id, request_id AS requestId';
const LINK_SLICE = 'UPDATE worktree_sessions SET slice_id = ? WHERE session_id = ?';
/** Git's marks of a merge, pick, revert or rebase left unfinished in a checkout. */
const UNFINISHED = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'] as const;

interface SessionRow {
  readonly title: string;
  readonly sliceId: string | null;
  readonly discardedAt: number | null;
  readonly handedOffAt: number | null;
}

const DISCARDED = 'This pairing workspace was discarded, so it cannot be handed off';

interface HandOff {
  readonly sliceId: string;
  /** True when an earlier call had already handed the workspace off. */
  readonly alreadyHandedOff: boolean;
}

/** Why the conversation is not quiet enough to hand off (a reply running or waiting, a question open), or undefined when it is. */
export function handOffBlocker(conn: Pick<SqlConnection, 'prepare'>, sessionId: string): string | undefined {
  if (conn.prepare(REPLYING).get(sessionId)) return 'A reply is running or waiting in this conversation: let it finish or stop it first';
  if (conn.prepare(OPEN_QUESTION).get(sessionId)) return 'A question in this conversation is still waiting for an answer: answer it first';
  return undefined;
}

export interface PairPreparation {
  readonly insertChatInTx?: () => void;
  readonly verifyOrigin?: () => Promise<void>;
}

/** The new task a workspace with no planned slice becomes: reviewed before it merges unless `mode` is `quick`. */
function standaloneTask(title: string, intent: string, mode: 'review' | 'quick' = 'review') {
  return { title, intent: quickIntent(intent), workflow: mode === 'quick' ? 'quick' : 'feature' };
}

export class WorktreeSessionService {
  constructor(
    private readonly conn: SqlConnection,
    private readonly worktrees: Worktrees,
    private readonly pipeline: Pick<PipelineCoordinator, 'queueHandOff'>,
    private readonly controlPreview: (command: { action: 'stop'; sessionId: string }) => Promise<void> = () => Promise.resolve(),
  ) {}

  /**
   * Opens the pairing workspace of conversation `sessionId`, on its own branch from `main` (or from `baseCommit`, a pull
   * request's head when fixing it). `inTx` (reserving a work link)
   * runs with the registration, before git. A repeat finishes or returns the same workspace; a handed-off one is refused,
   * and so is a new reservation on a workspace already open (it would be skipped and leave the item unlinked).
   */
  async start(sessionId: string, link: { readonly milestoneId?: string; readonly sliceId?: string } = {}, inTx?: () => void, baseCommit?: string, preparation?: PairPreparation): Promise<Worktree> {
    const assertPairable = (): void => {
      const chat = this.conn.prepare(PAIRABLE).get(sessionId) as { agent: string } | undefined;
      if (!chat) throw new Error('A Lead chat or a chat a run started cannot pair in a workspace: start one from its own conversation');
      assertOtherAgent(chat.agent);
    };
    if (!preparation?.insertChatInTx) assertPairable();
    const live = this.existingWorkspace(sessionId);
    if (live && inTx) throw new Error('This conversation already has a pairing workspace');
    if (live) return live;
    // Named after registration and `inTx`, so a ticket link written there gives the ticket key.
    const branch = async (): Promise<string> =>
      pickAvailableBranch(this.worktrees.project.repoDir, formatPairBranch({ ...resolveBranchContext(this.conn, { ...link, sessionId }), sessionId }));
    const base = baseCommit ?? await freshTargetBase(this.worktrees, runCommand);
    if (preparation?.verifyOrigin) await preparation.verifyOrigin();
    return this.worktrees.createPair(sessionId, link, base, () => {
      // The target fetch may have yielded since the preflight. Roll back registration if identity changed.
      assertPairable();
      inTx?.();
    }, branch, preparation?.insertChatInTx);
  }

  /**
   * Hands the workspace to review and merge: refuses with the reason unless everything is quiet and safe, commits what
   * the owner changed, and queues the slice: reviewed before it merges unless `mode` is `quick`, while a workspace
   * started from a planned slice keeps that slice's workflow. Safe to call again after a crash or a lost answer.
   */
  async handOff(sessionId: string, input: { readonly title?: string; readonly intent?: string; readonly mode?: 'review' | 'quick' } = {}): Promise<HandOff> {
    const row = this.session(sessionId);
    if (row.handedOffAt !== null) return this.handedOff(row);
    if (row.discardedAt !== null) throw new Error(DISCARDED);
    this.assertQuiet(sessionId);
    const worktree = this.liveWorkspace(sessionId);
    const changed = await this.worktrees.changedFiles(worktree);
    await this.assertSafe(worktree, sessionId, changed);
    if (changed.length === 0) throw new Error('Nothing has changed in this workspace, so there is nothing to hand off');
    const intent = input.intent ?? row.title;
    const title = quickTitle(intent, input.title ?? row.title);
    const sliceId = row.sliceId ?? quickTaskId(`pairing:${sessionId}`);
    await this.worktrees.commitPending(worktree, sliceCommitMessage(title, sliceId));
    try {
      this.pipeline.queueHandOff(sliceId, () => this.lockAndLink(sessionId, sliceId), row.sliceId === null ? standaloneTask(title, intent, input.mode) : undefined);
    } catch (error) {
      // A concurrent first hand-off of the same conversation finished first (its slice id is the same): answer it.
      const after = this.session(sessionId);
      if (after.handedOffAt !== null && after.sliceId !== null) return { sliceId: after.sliceId, alreadyHandedOff: true };
      throw error;
    }
    await this.stopPreview(sessionId);
    return { sliceId, alreadyHandedOff: false };
  }

  /** Throws the workspace away. Refused while a reply is running or once handed off; a repeat does nothing more. */
  async discard(sessionId: string): Promise<void> {
    const row = this.session(sessionId);
    if (row.handedOffAt !== null) throw new Error('This workspace was handed off to review and merge, so it can no longer be discarded here');
    if (this.conn.prepare(REPLYING).get(sessionId)) throw new Error('A reply is still running or waiting in this conversation: stop it before discarding the workspace');
    if (row.discardedAt === null) await this.stopPreview(sessionId);
    await this.worktrees.discardPair(sessionId);
  }

  /** A preview that cannot be stopped must not undo a hand-off or block a discard: it is reported and the idle sweep stops it later. */
  private async stopPreview(sessionId: string): Promise<void> {
    try {
      await this.controlPreview({ action: 'stop', sessionId });
    } catch (error) {
      console.error(`relay-engine: the preview of workspace ${sessionId} could not be stopped:`, error);
    }
  }

  private session(sessionId: string): SessionRow {
    const row = this.conn.prepare(SESSION).get(sessionId) as SessionRow | undefined;
    if (!row) throw new Error('This conversation has no pairing workspace');
    return row;
  }

  /**
   * Inside the hand-off transaction: a reply queued, a discard or another hand-off that landed while git ran wins.
   * Announces the row too, since the queue move's trigger stamps `handed_off_at` without telling the view.
   */
  private lockAndLink(sessionId: string, sliceId: string): void {
    const current = this.session(sessionId);
    if (current.handedOffAt !== null) throw new Error('This workspace was handed off meanwhile');
    if (current.discardedAt !== null) throw new Error(DISCARDED);
    this.assertQuiet(sessionId);
    this.conn.prepare(LINK_SLICE).run(sliceId, sessionId);
    const moved = this.conn.prepare(MOVE_LINK).get(sliceId, sessionId) as { id: string; requestId: string } | undefined;
    if (moved) {
      this.conn.changed('work_links', moved.id);
      this.moveExternalLink(moved.requestId, sliceId);
    }
    this.conn.changed('worktree_sessions', sessionId);
  }

  /** The GitHub link started with the same request follows onto the slice, with its saved evidence attached for the builder. */
  private moveExternalLink(requestId: string, sliceId: string): void {
    const now = Date.now;
    const recordPath = new ExternalLinksStore(this.conn, now).moveToSliceInTx(externalLinkId(requestId), sliceId);
    if (!recordPath) return;
    const { revision } = this.conn.prepare('SELECT revision FROM slices WHERE id = ?').get(sliceId) as { revision: number };
    new RoadmapStore(this.conn, now).attachRecordInTx('slices', sliceId, revision, recordPath, 'Saved from GitHub');
  }

  /** The answer for a workspace already handed off; its slice may since have been deleted, but the lock stays. */
  private handedOff(row: SessionRow): HandOff {
    if (row.sliceId === null) throw new Error('This workspace was already handed off and its slice has since been deleted, so it cannot be handed off again');
    return { sliceId: row.sliceId, alreadyHandedOff: true };
  }

  private assertQuiet(sessionId: string): void {
    const busy = handOffBlocker(this.conn, sessionId);
    if (busy) throw new Error(busy);
  }

  /** The folder of a workspace still on disk; refused with the reason when it is missing. */
  liveWorkspace(sessionId: string): Worktree {
    const found = this.findLive(sessionId);
    if (!found) throw new Error('The pairing workspace is missing: it was discarded, handed off or lost');
    return found;
  }

  private existingWorkspace(sessionId: string): Worktree | undefined {
    const existing = this.conn.prepare(SESSION).get(sessionId) as SessionRow | undefined;
    if (existing?.handedOffAt != null) throw new Error('This workspace was already handed off, so it cannot be started again');
    return existing?.discardedAt === null ? this.findLive(sessionId) : undefined;
  }

  private findLive(sessionId: string): Worktree | undefined {
    const id = `pair-${sessionId}`;
    return [...this.worktrees.live('build', 'ready'), ...this.worktrees.live('build', 'busy')].find((each) => each.id === id);
  }

  /** The branch is the workspace's own, nothing is half merged, and no copied setup file (a `.env`) would be committed. */
  private async assertSafe(worktree: Worktree, sessionId: string, changed: readonly string[]): Promise<void> {
    const branch = await currentBranch(worktree.path);
    const own = worktree.branch ?? `pair/${sessionId}`;
    if (branch !== `refs/heads/${own}`) {
      throw new Error(`The workspace is ${branch === null ? 'on no branch (detached)' : `on branch ${branch.replace('refs/heads/', '')}`}, not its own branch ${own}: switch back before handing off`);
    }
    for (const mark of UNFINISHED) {
      if (await gitTest(worktree.path, ['rev-parse', '-q', '--verify', mark])) throw new Error(`The workspace has an unfinished merge or rebase (${mark}): finish or abort it first`);
    }
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const where = (await runGit(worktree.path, ['rev-parse', '--git-path', dir])).trim();
      if (existsSync(resolve(worktree.path, where))) throw new Error('The workspace has an unfinished rebase: finish or abort it first');
    }
    // `changed` is every change since the base, committed, staged or loose: the agent may have run `git add -A` or committed.
    for (const path of readSetup(this.conn).localFiles) {
      const prefix = `${path.replace(/\/+$/, '')}/`;
      if (changed.some((file) => file === path || file.startsWith(prefix))) {
        throw new Error(`${path} was copied in for setup and is among this workspace's changes, so handing off would commit it: unstage or remove it from the branch and add it to .gitignore first`);
      }
    }
  }
}
