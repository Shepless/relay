// Starting work from a backlog item: a Quick task or a Build Plan (a milestone with its slices), and the work link that says
// which item it came from, written in the same transaction so the work and its link stand or fall together. One request id is
// one start: a repeat press answers the work already made, and the same id with different text is refused. The link's own
// `request_id` is the record that the request was served, so no separate receipts exist.
import { createHash } from 'node:crypto';
import { integrationByKey } from '@relay-v3/contract';
import { externalLinkId } from '../external/link-id';
import { ProjectIntegrationsStore } from '../integrations/registry';
import { insertWorkLink, linkForOwner, linkForRequest, RoadmapStore, type SqlConnection, type WorkItemKey, type WorkLink, type WorkLinkOwner } from '@relay-v3/storage';
import type { PairPreparation, WorktreeSessionService } from '../worktree-sessions/service';
import type { PipelineCoordinator } from '../pipeline/coordinator';
import { derivedUuid, quickTaskId } from '../pipeline/quick-task';
import { saveSliceBatch } from '../tools/slice-batch';
import type { workflowSlugOf } from '../tools/pipeline-tools';

interface Common {
  readonly key: WorkItemKey;
  readonly requestId: string;
  /** The digest of the text the owner was shown (`startDigest` of it); a start whose text no longer matches is refused. */
  readonly previewDigest?: string;
  /** Protected imports identify the owner's selection independently of generated text or chat IDs. */
  readonly importDigest?: string;
  readonly fromWork?: boolean;
  /** Written in the same transaction as the work and its link, so whatever belongs with them stands or falls with them. */
  readonly alsoInTx?: (owner: WorkLinkOwner) => void;
}

export type StartRequest = Common & (
  | { readonly how: 'quick'; readonly intent: string; readonly title?: string; readonly fileHints?: readonly string[]; readonly workflow?: 'bugfix' }
  | { readonly how: 'plan'; readonly milestoneTitle: string; readonly goal?: string; readonly slices: readonly unknown[] }
);

/** A backlog item started as an interactive pairing chat in its own Git workspace. */
export interface PairRequest extends Common, PairPreparation {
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
    ? [request.intent, request.title ?? '', request.fileHints ?? [], ...(request.workflow ? [request.workflow] : [])]
    : [request.milestoneTitle, request.goal ?? '', request.slices];
  return createHash('sha256').update(JSON.stringify([key.source, key.namespace, key.remoteId, how, content])).digest('hex');
}

/** Refuses a start whose text is no longer what the owner was shown. */
function refuseStale(request: Common, digest: string): void {
  if (request.previewDigest !== undefined && request.previewDigest !== digest) {
    throw new Error('The text changed since you previewed it. Review it again before starting.');
  }
}

export function sameWorkItem(served: WorkItemKey, key: WorkItemKey): boolean {
  return served.source === key.source && served.namespace === key.namespace && served.remoteId === key.remoteId;
}

/** Called by the transaction that creates the owner. Direct imports are independent of the selected backlog. */
export function reserveWorkInTx(
  conn: SqlConnection, request: Common, digest: string, kind: 'pair' | 'quick' | 'plan', owner: WorkLinkOwner, at: number,
): void {
  const { key, requestId } = request;
  if (request.fromWork !== false && integrationByKey(key.source)) {
    const binding = new ProjectIntegrationsStore(conn).areaBinding('work');
    if (binding.problem || binding.integrationKey !== key.source) throw new Error('The work source changed. Review the item again.');
  }
  // An Ask Lead reservation can arrive while a pairing workspace fetches its base.
  if (conn.prepare('SELECT 1 FROM external_links WHERE id = ?').get(externalLinkId(requestId))) {
    throw new Error('This start request was already used for different work.');
  }
  insertWorkLink(conn, { ...key, id: derivedUuid(`work-link:${requestId}`), requestId, requestDigest: digest, kind, owner }, at);
  request.alsoInTx?.(owner);
}

export class WorkStarter {
  constructor(
    private readonly conn: SqlConnection,
    private readonly coordinator: Pick<PipelineCoordinator, 'startQuick'>,
    private readonly workflows: () => Parameters<typeof workflowSlugOf>[1],
    private readonly now: () => number = Date.now,
    private readonly pairing?: Pick<WorktreeSessionService, 'start'>,
  ) {}

  private replay(request: Common, digest: string): WorkLink | undefined {
    refuseStale(request, digest);
    const served = linkForRequest(this.conn, request.requestId);
    if (served && (served.requestDigest !== digest || !sameWorkItem(served, request.key))) throw new Error('This start request was already used for different work.');
    return served;
  }

  /**
   * The link is reserved with the pairing row before Git makes the workspace. A repeat of the request finishes a workspace a
   * crash cut short and never writes a second link; once handed off, the link sits on the slice and a restart is refused.
   */
  async startPair(input: PairRequest): Promise<Started> {
    if (!this.pairing) throw new Error('Pairing sessions are not available here');
    const request = { ...input, key: { ...input.key } };
    const digest = request.importDigest ?? createHash('sha256').update(JSON.stringify([request.key.source, request.key.namespace, request.key.remoteId, 'pair', request.sessionId, ...(request.baseCommit ? [request.baseCommit] : [])])).digest('hex');
    const served = this.replay(request, digest);
    const owner = { sessionId: request.sessionId };
    await this.pairing.start(request.sessionId, {}, served ? undefined : () => {
      // Checked inside the registration's transaction: a chat carries one item, whatever request linked it first.
      if (linkForOwner(this.conn, owner)) throw new Error('This conversation is already linked to a backlog item');
      reserveWorkInTx(this.conn, request, digest, 'pair', owner, this.now());
    }, request.baseCommit, request);
    return { link: linkForRequest(this.conn, request.requestId) as WorkLink, repeated: served !== undefined };
  }

  start(request: StartRequest): Started {
    const digest = request.importDigest ?? startDigest(request);
    const served = this.replay(request, digest);
    if (served) return { link: served, repeated: true };
    if (request.how === 'quick') {
      const sliceId = quickTaskId(`work:${request.requestId}`);
      const { intent, title, fileHints, workflow } = request;
      this.coordinator.startQuick(
        { target: 'quick', intent, requestKey: `work:${request.requestId}`, ...(title === undefined ? {} : { title }), ...(fileHints === undefined ? {} : { fileHints: [...fileHints] }) },
        () => reserveWorkInTx(this.conn, request, digest, 'quick', { sliceId }, this.now()),
        workflow,
      );
    } else this.startPlan(request, digest);
    return { link: linkForRequest(this.conn, request.requestId) as WorkLink, repeated: false };
  }

  /** Plan ids come from the request, so a crash-and-retry cannot make a second milestone. */
  private startPlan(request: Common & { how: 'plan'; milestoneTitle: string; goal?: string; slices: readonly unknown[] }, digest: string): void {
    const milestoneId = derivedUuid(`plan:${request.requestId}`);
    const ids = request.slices.map((_, at) => derivedUuid(`plan:${request.requestId}:${at}`));
    const roadmap = new RoadmapStore(this.conn, this.now);
    const milestone = { id: milestoneId, title: request.milestoneTitle, ...(request.goal === undefined ? {} : { goal: request.goal }), ...roadmap.nextMilestone() };
    saveSliceBatch(this.conn, { milestoneId, slices: request.slices }, this.workflows(), this.now(), {
      ids, milestone,
      inTx: () => reserveWorkInTx(this.conn, request, digest, 'plan', { milestoneId }, this.now()),
    });
  }
}
