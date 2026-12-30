// Starting work from a backlog item: a Quick task or a Build Plan (a milestone with its slices), and the work link that says
// which item it came from, written in the same transaction so the work and its link stand or fall together. One request id is
// one start: a repeat press answers the work already made, and the same id with different text is refused. The link's own
// `request_id` is the record that the request was served, so no separate receipts exist.
import { createHash } from 'node:crypto';
import { insertWorkLink, linkForOwner, linkForRequest, RoadmapStore, type SqlConnection, type WorkItemKey, type WorkLink, type WorkLinkOwner } from '@relay-v3/storage';
import type { WorktreeSessionService } from '../worktree-sessions/service';
import type { PipelineCoordinator } from '../pipeline/coordinator';
import { derivedUuid, quickTaskId } from '../pipeline/quick-task';
import { saveSliceBatch } from '../tools/slice-batch';
import type { workflowSlugOf } from '../tools/pipeline-tools';

interface Common {
  readonly key: WorkItemKey;
  readonly requestId: string;
  /** The digest of the text the owner was shown (`startDigest` of it); a start whose text no longer matches is refused. */
  readonly previewDigest?: string;
  /** Written in the same transaction as the work and its link, so whatever belongs with them stands or falls with them. */
  readonly alsoInTx?: (owner: WorkLinkOwner) => void;
}

export type StartRequest = Common & (
  | { readonly how: 'quick'; readonly intent: string; readonly title?: string; readonly fileHints?: readonly string[]; readonly workflow?: 'bugfix' }
  | { readonly how: 'plan'; readonly milestoneTitle: string; readonly goal?: string; readonly slices: readonly unknown[] }
);

/** A backlog item started as an interactive pairing chat in its own Git workspace. */
export interface PairRequest extends Common {
  readonly sessionId: string;
  /** The commit the workspace starts from (a pull request's head), instead of the target branch. */
  readonly baseCommit?: string;
}

export interface Started {
  readonly link: WorkLink;
  /** True when this request had already been served and nothing was written. */
  readonly repeated: boolean;
}

/** What identifies a start's text: the item, the kind of start and everything the work is made from. */
export function startDigest(request: StartRequest): string {
  const { key, how } = request;
  const content = request.how === 'quick'
    ? [request.intent, request.title ?? '', request.fileHints ?? []]
    : [request.milestoneTitle, request.goal ?? '', request.slices];
  return createHash('sha256').update(JSON.stringify([key.source, key.namespace, key.remoteId, how, content])).digest('hex');
}

/** Refuses a start whose text is no longer what the owner was shown. */
function refuseStale(request: Common, digest: string): void {
  if (request.previewDigest !== undefined && request.previewDigest !== digest) {
    throw new Error('The text changed since you previewed it. Review it again before starting.');
  }
}

export class WorkStarter {
  constructor(
    private readonly conn: SqlConnection,
    private readonly coordinator: Pick<PipelineCoordinator, 'startQuick'>,
    private readonly workflows: () => Parameters<typeof workflowSlugOf>[1],
    private readonly now: () => number = Date.now,
    private readonly pairing?: Pick<WorktreeSessionService, 'start'>,
  ) {}

  /**
   * The link is reserved with the pairing row before Git makes the workspace. A repeat of the request finishes a workspace a
   * crash cut short and never writes a second link; once handed off, the link sits on the slice and a restart is refused.
   */
  async startPair(request: PairRequest): Promise<Started> {
    if (!this.pairing) throw new Error('Pairing sessions are not available here');
    const digest = createHash('sha256').update(JSON.stringify([request.key.source, request.key.namespace, request.key.remoteId, 'pair', request.sessionId])).digest('hex');
    refuseStale(request, digest);
    const served = linkForRequest(this.conn, request.requestId);
    if (served && served.requestDigest !== digest) throw new Error('This start request was already used for different work.');
    const id = derivedUuid(`work-link:${request.requestId}`);
    const link = { ...request.key, id, requestId: request.requestId, requestDigest: digest };
    const owner = { sessionId: request.sessionId };
    await this.pairing.start(request.sessionId, {}, served ? undefined : () => {
      // Checked inside the registration's transaction: a chat carries one item, whatever request linked it first.
      if (linkForOwner(this.conn, owner)) throw new Error('This conversation is already linked to a backlog item');
      insertWorkLink(this.conn, { ...link, kind: 'pair', owner }, this.now());
      request.alsoInTx?.(owner);
    }, request.baseCommit);
    return { link: linkForRequest(this.conn, request.requestId) as WorkLink, repeated: served !== undefined };
  }

  start(request: StartRequest): Started {
    const digest = startDigest(request);
    refuseStale(request, digest);
    const served = linkForRequest(this.conn, request.requestId);
    if (served) {
      if (served.requestDigest !== digest) throw new Error('This start request was already used for different work.');
      return { link: served, repeated: true };
    }
    const id = derivedUuid(`work-link:${request.requestId}`);
    const link = { ...request.key, id, requestId: request.requestId, requestDigest: digest };
    if (request.how === 'quick') {
      const sliceId = quickTaskId(`work:${request.requestId}`);
      const { intent, title, fileHints, workflow } = request;
      this.coordinator.startQuick(
        { target: 'quick', intent, requestKey: `work:${request.requestId}`, ...(title === undefined ? {} : { title }), ...(fileHints === undefined ? {} : { fileHints: [...fileHints] }) },
        () => {
          insertWorkLink(this.conn, { ...link, kind: 'quick', owner: { sliceId } }, this.now());
          request.alsoInTx?.({ sliceId });
        },
        workflow,
      );
    } else this.startPlan(request, link);
    return { link: linkForRequest(this.conn, request.requestId) as WorkLink, repeated: false };
  }

  /** Plan ids come from the request, so a crash-and-retry cannot make a second milestone. */
  private startPlan(request: Common & { how: 'plan'; milestoneTitle: string; goal?: string; slices: readonly unknown[] }, link: { id: string; requestId: string; requestDigest: string } & WorkItemKey): void {
    const milestoneId = derivedUuid(`plan:${request.requestId}`);
    const ids = request.slices.map((_, at) => derivedUuid(`plan:${request.requestId}:${at}`));
    const roadmap = new RoadmapStore(this.conn, this.now);
    const milestone = { id: milestoneId, title: request.milestoneTitle, ...(request.goal === undefined ? {} : { goal: request.goal }), ...roadmap.nextMilestone() };
    saveSliceBatch(this.conn, { milestoneId, slices: request.slices }, this.workflows(), this.now(), {
      ids, milestone,
      inTx: () => insertWorkLink(this.conn, { ...link, kind: 'plan', owner: { milestoneId } }, this.now()),
    });
  }
}
