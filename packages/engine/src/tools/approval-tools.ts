// Lead's tools that only ever ask: each checks its target is there, then puts one approval card to the owner in the
// chat (`questionKind: 'approval'`: the approve label and Cancel, nothing else); the chat waits on them once the turn ends.
// The action runs later, at most once, and only when the owner's answer is exactly the approve label: the card is
// claimed in `project.db` before it runs, so neither a second settle nor an engine restart runs it again.
import { isId, RPC_CATALOG, type CardBinding, type MilestoneId, type QuestionDetailBlock, type RpcHandlerMap, type RunId, type SessionId, type SliceId, type SubsystemOwner } from '@relay-v3/contract';
import { ItemPayloads, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inviteOwners } from '../acp/invitation';
import { hasCheckAlert } from '../efficiency/check-health';
import { checkedBuckets, type CleanupBucket } from '../files/cleanup';
import { checkedPaths } from '../files/store';
import { GATE_NOTE_MAX_CHARS } from '../pipeline/playbook-runner';
import { holdGate, milestoneRetries, playbookGate, sameWait, type MilestoneRetries, type WaitGate } from '../views/card-reconciler';
import { OPEN_WAIT_CARDS } from '../views/inbox-waits';
import { ProcessGroup } from '../pipeline/run-command';
import { acceptancePlan, currentDecision, type ExpectedHold } from '../pipeline/runner';
import { RuntimeStore } from '../pipeline/runtime';
import { ReleaseStore } from '../release/store';
import { OPEN_QUESTION } from '../views/chat-queue';
import { assertDeletableChats } from '../views/chat-writes';
import { settingsHandlers } from '../views/settings-handlers';
import { projectHandlers } from '../views/project-handlers';
import type { Snapshots } from '../views/session';
import { scopeOf } from './host-tools';
import type { HostBridge, HostInput } from './preview';
import { projectFileLocation } from './records';
import type { ImageOverrides } from '../release/publish-plan';
import type { ToolParts } from './actions';
import { handOffBlocker } from '../worktree-sessions/service';
import { workingWorkspaceTitle } from './workspace-tools';
import { idOf, optionalText } from './pipeline-tools';
import type { ToolCaller, ToolHandler } from './server';

type Args = Readonly<Record<string, unknown>>;
type PipelineHandlers = Pick<RpcHandlerMap, 'pipeline.resolve' | 'pipeline.retry' | 'release.decide' | 'chat.end' | 'chat.inbox' | 'files.delete' | 'files.cleanup' | 'git.workspace' | 'architecture.act'>;

interface ApprovalPlaces {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly bridge: HostBridge;
  /** The project this engine serves. */
  readonly projectId: string;
  /** The project's repository: a command runs inside it. */
  readonly repoDir: string;
  /** The project's `records/`: the files a deletion card names are looked for there (uploads beside it). */
  readonly recordsDir: string;
  /** The live pipeline's and chats' procedures, as the engine session answers them. */
  readonly pipeline: PipelineHandlers;
  /** Writes `update` into chat `sessionId`'s turn in flight; false when it has none. */
  readonly post: (sessionId: string, update: Readonly<Record<string, unknown>> & { readonly sessionUpdate: string }) => boolean;
  /** The host's latest pushes: the subscriptions a removal card names. */
  readonly snapshots: () => Readonly<Snapshots>;
  /** How long an approved command may run (tests shorten it). */
  readonly commandLimitMs?: number;
  readonly now?: () => number;
}

/**
 * What an approval card keeps beside its question, never shown to the owner: what runs (the tool, its action when it
 * has several, and the arguments that action was given), and on which click.
 */
interface PendingApproval {
  readonly tool: string;
  readonly action?: string;
  readonly args: Args;
  readonly approveLabel: string;
  /** When the card was claimed to run (or set aside, unapproved); a claimed card is never claimed again. */
  readonly settledAt?: number;
  /** Every domain target the card is about (one for most; several for deleting chats); absent on a card about none. */
  readonly bindings?: readonly CardBinding[];
  /** The exact release, including when the caller supplied a milestone id. */
  readonly releaseId?: string | null;
  /** `milestone` `remove`: the milestone's revision when the card went up; an approval removes only that revision. */
  readonly revision?: number;
  /** `workflow` `remove`: the id of the exact workflow row (global or this project's override) the card was put up for. */
  readonly targetWorkflowId?: string;
  readonly expectedHold?: ExpectedHold;
  readonly gate?: WaitGate;
  readonly retries?: MilestoneRetries;
}

type CardTarget = Pick<PendingApproval, 'expectedHold' | 'gate' | 'retries' | 'releaseId' | 'revision'>;

/** What an approval action words its card with, and the domain targets it binds the card to. */
interface CardSpec extends Pick<PendingApproval, 'expectedHold' | 'bindings' | 'releaseId' | 'revision' | 'targetWorkflowId' | 'gate' | 'retries'> {
  /** Keep the validated snapshot shown by an asynchronous card even if the caller changes its input. */
  readonly args?: Args;
  readonly title: string;
  readonly detail?: readonly QuestionDetailBlock[];
  readonly approveLabel: string;
}

interface PendingSignOff {
  readonly awaitingOwner: true;
  readonly sliceId: SliceId;
  readonly decision: 'checks_sign_off';
  readonly expectedHold: ExpectedHold;
  readonly next: string;
}

/** One approval tool: its card, once its target is checked, and what an approval runs. */
interface ApprovalAction {
  /** Checks the target is there and words the card; throws to refuse before the owner is asked. */
  card(args: Args, caller: ToolCaller): Promise<CardSpec> | CardSpec | PendingSignOff;
  /** Runs the approved action for chat `sessionId`; answers a short summary of what it did. `at` is where its target stood when the card went up, when kept. */
  run(args: Args, sessionId: string, at?: CardTarget): Promise<string>;
  /** Whether this call is one the owner need not approve, so it runs at once instead of putting a card up. */
  runsAtOnce?(args: Args): boolean;
}

const CANCEL = 'Cancel';
/** Chat `?`'s settled questions not yet claimed (or held in `blobs/`, read to tell), through its `question:` item keys. */
const UNCLAIMED = `SELECT id FROM items WHERE session_id = ? AND item_key >= 'question:' AND item_key < 'question;'
  AND (payload_json IS NULL OR (json_extract(payload_json, '$.approval') IS NOT NULL
    AND json_extract(payload_json, '$.approval.settledAt') IS NULL AND json_extract(payload_json, '$.state') IN ('answered', 'skipped')))
  ORDER BY ordinal`;
interface ApprovalSlice {
  title: string;
  code: string | null;
  reason: string;
  summary: string | null;
}

// hold_message already carries the pipeline's step, attempt count or custom stop reason.
const SLICE = `SELECT title, hold_code AS code, hold_message AS reason,
  CASE WHEN json_extract(hold_detail_json, '$.code') = hold_code THEN
    coalesce(json_extract(hold_detail_json, '$.lastError'), json_extract(hold_detail_json, '$.summary'))
  END AS summary FROM slices WHERE id = ?`;
function firstLine(value: string): string {
  const line = value.trim().split(/[\r\n]/, 1)[0] ?? '';
  return line.length > 160 ? line.slice(0, 159) + '…' : line;
}

function note(text: string): readonly QuestionDetailBlock[] {
  return [{ kind: 'note', text }];
}

function holdReason(slice: ApprovalSlice): string {
  const reason = firstLine(slice.reason);
  const summary = typeof slice.summary === 'string' ? firstLine(slice.summary) : '';
  return `${reason}${summary && !reason.includes(summary) ? ' · ' + summary : ''}`;
}
/** A slice the owner may be asked to remove: `removable` only while planned and never run (runs.slice_id is ON DELETE RESTRICT). */
const REMOVABLE = "SELECT title, state, state = 'planned' AND NOT EXISTS (SELECT 1 FROM runs WHERE slice_id = s.id) AS removable FROM slices AS s WHERE id = ?";
/** A playbook run still open and parked at its gate: its workflow's title. */
const WAITING_PLAYBOOK = `SELECT json_extract(pipeline_json, '$.title') AS title, wait_generation AS generation, lead_session_id AS sessionId FROM runs
  WHERE id = ? AND ended_at IS NULL AND state = 'awaiting_gate' AND slice_id IS NULL AND workflow_kind = 'thinking'`;
const MILESTONE = 'SELECT title FROM milestones WHERE id = ?';
const OPEN_RELEASE = 'SELECT id, title, wait_generation AS generation, state FROM releases WHERE id = ?';
const MILESTONE_CODE = 'SELECT code, title FROM milestones WHERE id = ?';
const MILESTONE_REVISION = 'SELECT title, revision FROM milestones WHERE id = ?';
/** Chats `?`'s titles as the chat list shows them, by primary key. */
/** How many milestone and slice attachments the files `?` (a JSON list of paths) hold, through `record_attachments_path`. */
const ATTACHMENTS = 'SELECT count(*) AS n FROM record_attachments WHERE path IN (SELECT value FROM json_each(?))';
const CHAT_TITLES = "SELECT id, coalesce(nullif(title, ''), agent_name) AS title FROM sessions WHERE id IN (SELECT value FROM json_each(?))";
/** The turn chat `?1` is taking as an approval runs: what the approval changed is shown in it. */
const TAKING = "SELECT id FROM turns WHERE session_id = ? AND state = 'running' ORDER BY id DESC LIMIT 1";
/** A card in the chat's timeline, keyed apart from the turn stream's own; its payload is written next. */
const ADD_CHAT_ITEM = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, created_at, updated_at)
  VALUES (?1, ?2, ?3, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), ?5, ?4, ?4) RETURNING id`;
const LINKED_SLICE = 'SELECT 1 FROM worktree_sessions WHERE session_id = ? AND slice_id IS NOT NULL';
const BUSY = "SELECT count(*) AS n FROM slices WHERE state IN ('queued', 'active')";
/** How much of a command's output is kept, from its end, and how long it may run. */
const OUTPUT_TAIL = 8000;
const COMMAND_LIMIT_MS = 10 * 60_000;
/** How long output is still read once a command has exited or timed out, while a process it left holds the pipes open. */
const DRAIN_GRACE_MS = 500;

function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`);
  return value;
}

/** `workspace` `hand_off`'s optional `mode`; anything else is refused before the owner is asked. */
function handOffMode({ mode }: Args): 'review' | 'quick' | undefined {
  if (mode === undefined || mode === 'review' || mode === 'quick') return mode;
  throw new Error('mode must be review or quick');
}

/** The host-access fields `project` `set_host_access` may send: the change it asks for, never a token or a cert test. */
const ACCESS_FIELDS = ['port', 'previewDomain'] as const;

/** `set_host_access`'s given fields as the procedure's `set`; refuses a call that changes nothing. */
function accessChange(args: Args): Extract<HostInput<'global.host.access'>, { op: 'set' }> {
  if (args.authMode !== undefined || args.listenMode !== undefined || args.cloudflare !== undefined || args.publicUrl !== undefined) {
    throw new Error('Changing who is let in, how the host signs people in, where it listens or its public URL may only be done by the owner in System Settings → Server & Updates');
  }
  const given = ACCESS_FIELDS.filter((field) => args[field] !== undefined);
  if (given.length === 0) throw new Error(`say what changes: ${ACCESS_FIELDS.join(', ')}`);
  return { op: 'set', ...Object.fromEntries(given.map((field) => [field, args[field]])) };
}

/** `remote_workers` `pair`'s arguments as the procedure takes them; refused before the owner is asked. */
function pairingInput({ name, serverUrl }: Args): Extract<HostInput<'global.workers'>, { op: 'pair' }> {
  return RPC_CATALOG['global.workers'].input.parse({ op: 'pair', ...(name === undefined ? {} : { name }), ...(serverUrl === undefined ? {} : { serverUrl }) }) as Extract<HostInput<'global.workers'>, { op: 'pair' }>;
}

/** `remote_workers` `setup_over_ssh`'s arguments as the procedure takes them; refused before the owner is asked. */
function sshSetupInput({ host, name, serverUrl }: Args): Extract<HostInput<'global.workers'>, { op: 'sshSetup' }> {
  return RPC_CATALOG['global.workers'].input.parse({ op: 'sshSetup', host, serverUrl, ...(name === undefined ? {} : { name }) }) as Extract<HostInput<'global.workers'>, { op: 'sshSetup' }>;
}

/** `args[key]` as a slice id, or as a milestone id. */
function sliceIdOf(args: Args, key = 'sliceId'): SliceId {
  const value = text(args, key);
  if (!isId('slice', value)) throw new Error(`${key} must be a slice id`);
  return value;
}

function milestoneIdOf(args: Args, key = 'milestoneId'): MilestoneId {
  const value = text(args, key);
  if (!isId('milestone', value)) throw new Error(`${key} must be a milestone id`);
  return value;
}

/** `args.chatIds` as chat session ids, each once. */
function chatIdsOf(args: Args): SessionId[] {
  return names(args, 'chatIds').map((value) => {
    if (!isId('session', value)) throw new Error(`${value} is not a chat id`);
    return value;
  });
}

/** What each clean-up bucket is called to the owner. */
const BUCKET_NAMES: Readonly<Record<CleanupBucket, string>> = {
  unlinkedScreenshots: 'unlinked screenshots', unlinkedUploads14d: 'unlinked uploads over 14 days old',
  unlinkedReportsDesigns: 'unlinked reports and designs', archivedMilestoneFiles: 'files of archived milestones',
};
const megabytes = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`;

function names(args: Args, key: string): string[] {
  const value = args[key];
  if (!Array.isArray(value) || value.length === 0 || !value.every((each) => typeof each === 'string' && each.trim() !== '')) {
    throw new Error(`${key} must list one or more names`);
  }
  return [...new Set(value as string[])];
}

/** Compare what the owner authorizes, independent of how Lead named the target. */
function waitDecision(approval: PendingApproval) {
  const { args, releaseId, gate, retries } = approval;
  switch (keyOf(approval)) {
    case 'milestone.release':
    case 'release.decide':
      return { gate, releaseId, decision: args.decision ?? 'go', imageOverrides: approval.tool === 'release' ? args.imageOverrides ?? {} : {} };
    case 'slice_run.settle':
      return { gate, retries, expectedHold: approval.expectedHold, decision: args.decision, note: args.note };
    case 'workflow.settle_gate':
      return { gate, approve: args.approve, revise: args.revise === true, note: args.note };
    default:
      return undefined;
  }
}

function existingWaitTitle({ conn, blobs }: Pick<ApprovalPlaces, 'conn' | 'blobs'>, binding: CardBinding, approval: PendingApproval): string | undefined {
  if (!approval.gate && !approval.retries) return undefined;
  const decision = waitDecision(approval);
  if (!decision) return undefined;
  const rows = conn.prepare(OPEN_WAIT_CARDS).iterate(binding.id, binding.kind, approval.gate?.revision.generation ?? null);
  for (const row of rows) {
    const raw = row.hash === null ? row.payload : blobs.read(String(row.hash));
    const existing = JSON.parse(String(raw)) as { title: string; approval: PendingApproval };
    if (isDeepStrictEqual(waitDecision(existing.approval), decision)) return existing.title;
  }
  return undefined;
}

/** The first proposal and the automatic invitation share one project receipt. The stream's
 * normal post opens its own transactions, so use the same timeline insert as approval results. */
export function offerOwners(
  { conn, blobs, now = Date.now }: Pick<ApprovalPlaces, 'conn' | 'blobs' | 'now'>,
  sessionId: string, turnId: number, proposal?: Readonly<Record<string, unknown>>,
): boolean {
  return inviteOwners(conn, sessionId, turnId, (question) => {
    const id = Number(conn.prepare(ADD_CHAT_ITEM).get(sessionId, turnId, `question:${turnId}:owners`, now(), 'question')!['id']);
    new ItemPayloads(conn, blobs, now).writeWithin(id, JSON.stringify(proposal ?? question));
    return id;
  }, proposal !== undefined);
}

// The receipt may point to an answered invitation. Only the full proposal carries
// its tool and action when the inline payload is a blob summary.
function pendingOwnerCard({ conn, blobs }: Pick<ApprovalPlaces, 'conn' | 'blobs'>, sessionId: string, proposing: boolean) {
  const cards = conn.prepare(`SELECT i.payload_json AS payload, b.hash,
      i.id = json_extract(p.onboarding_state_json, '$.ownersInvitedItemId') AS invited
    FROM project_settings p JOIN items i INDEXED BY items_open_questions ON i.session_id = ?
    LEFT JOIN item_blobs b ON b.item_id = i.id
    WHERE p.id = 1 AND i.hidden = 0 AND ${OPEN_QUESTION}
      AND (invited OR (p.owners_configured = 0 AND (? OR json_extract(i.payload_json, '$.approval') IS NOT NULL)))
    ORDER BY i.ordinal`).iterate(sessionId, Number(proposing));
  for (const row of cards) {
    const raw = row.hash === null ? row.payload : blobs.read(String(row.hash));
    const card = JSON.parse(String(raw)) as { title: string; approval?: ApprovalKey };
    if (proposing || row.invited || (card.approval && keyOf(card.approval) === 'project.save_owners')) return card.title;
  }
  return undefined;
}

/**
 * Puts `card` to the owner as an approval question in the caller's chat turn, as `ask_user` does: the chat waits on them once the
 * turn ends, not while Lead is still replying. What runs on approval is kept on the card (`approval`), which the chat never shows.
 */
function approvalCard(
  places: Pick<ApprovalPlaces, 'post' | 'conn' | 'blobs' | 'now'>,
  caller: ToolCaller,
  card: CardSpec & { readonly key: ApprovalKey; readonly args: Args },
): { awaitingOwner: true; card: string; next: string } {
  const { title: heading, detail, approveLabel, key, args, ...target } = card;
  const title = heading.trim().replace(/[\r\n]+/g, ' ');
  const approval: PendingApproval = { ...key, args, approveLabel, ...target };
  // The chat shows one target as the card's `binding`; several are kept on `approval` alone, as no one id stands for them.
  const binding = approval.bindings?.length === 1 ? approval.bindings[0] : undefined;
  const waiting = (question: string) => ({ awaitingOwner: true as const, card: question, next: 'End your turn now: the action runs only if the owner clicks to approve it.' });
  const existing = binding && existingWaitTitle(places, binding, approval);
  if (existing !== undefined) return waiting(existing);
  // A tool can ask later in the same reply that opened the invitation. Do not mark
  // its action as posted or approved, or let an answer to setup authorize it.
  const proposing = keyOf(key) === 'project.save_owners';
  const pending = pendingOwnerCard(places, caller.sessionId, proposing);
  if (pending !== undefined) return {
    awaitingOwner: true, card: pending,
    next: 'Another card is still open. No new approval was requested. End this turn and ask for approval after the owner replies.',
  };
  const update = {
    sessionUpdate: 'question', title, questionKind: 'approval', state: 'open', answer: null,
    options: [{ id: '1', label: approveLabel }, { id: '2', label: CANCEL }],
    ...(detail ? { detail } : {}), ...(binding ? { binding } : {}), approval,
  };
  if (proposing) {
    const turn = places.conn.prepare(TAKING).get(caller.sessionId);
    if (turn && offerOwners(places, caller.sessionId, Number(turn['id']), update)) return waiting(title);
  }
  if (!places.post(caller.sessionId, update)) throw new Error(`${labelOf(card.key)} is only for a chat turn under way`);
  return waiting(title);
}

interface OpenRelease {
  readonly id: string;
  readonly title: string;
  readonly generation: number;
  readonly state: string;
}

/**
 * The one rule of a release approval card, for a milestone's release or a train's: `ref` (the release's id, or its
 * milestone's) names an open release, a "go" is asked only of one waiting at its gate, and the card binds to that release.
 */
function waitingRelease(conn: SqlConnection, ref: string): OpenRelease {
  const id = new ReleaseStore(conn).openFor(ref);
  const open = id === null ? undefined : conn.prepare(OPEN_RELEASE).get(id) as OpenRelease | undefined;
  if (!open) throw new Error(`No open release ${ref}: cut a release first`);
  if (open.state !== 'awaiting_gate') {
    throw new Error(`Release "${open.title}" is not waiting at its approval gate (it is ${open.state})`);
  }
  return open;
}

function releaseApproval(conn: SqlConnection, ref: string, title: (open: OpenRelease) => string): CardSpec {
  const open = waitingRelease(conn, ref);
  return {
    title: title(open), approveLabel: 'Release', bindings: [{ kind: 'release', id: open.id }],
    releaseId: open.id, gate: { revision: { generation: open.generation } },
  };
}

function assertRelease(conn: SqlConnection, ref: string, at: CardTarget | undefined): void {
  const live = waitingRelease(conn, ref);
  if (at?.releaseId !== live.id || !sameWait(at.gate, { revision: { generation: live.generation } })) {
    throw new Error('Release has moved on since this card was put up');
  }
}

type SettleAction = 'switch' | 'allow' | 'approve' | 'request_changes';
const GATE_ANSWERS: ReadonlySet<SettleAction> = new Set(['approve', 'request_changes']);

/** `slice_run` `settle` targets one slice or one milestone; both would silently widen to the whole milestone. */
function settlesMilestone(args: Args): boolean {
  if (args.sliceId !== undefined && args.milestoneId !== undefined) throw new Error('give either sliceId or milestoneId, not both');
  return args.milestoneId !== undefined;
}

function milestoneRetryCard(conn: SqlConnection, args: Args, action: SettleAction): CardSpec {
  const milestoneId = milestoneIdOf(args);
  if (action !== 'switch') throw new Error(`${action} settles one slice: give its sliceId`);
  if (args.note !== undefined) throw new Error('a note settles one slice: give its sliceId');
  const milestone = conn.prepare(MILESTONE).get(milestoneId) as { title: string } | undefined;
  if (!milestone) throw new Error(`No milestone ${milestoneId}`);
  return {
    retries: milestoneRetries(conn, milestoneId), title: `Retry paused work in "${milestone.title}"?`,
    detail: note('Relay retries held steps and any held release. Slices waiting at approval gates stay paused.'),
    approveLabel: 'Retry milestone', bindings: [{ kind: 'milestone', id: milestoneId }],
  };
}

async function retryMilestone({ conn, pipeline }: ApprovalPlaces, milestoneId: MilestoneId, retries: MilestoneRetries | undefined): Promise<string> {
  if (!retries || !isDeepStrictEqual(retries, milestoneRetries(conn, milestoneId))) {
    throw new Error('Milestone has moved on since this card was put up');
  }
  await pipeline['pipeline.retry']({ target: 'milestone', milestoneId });
  return 'trying again';
}

async function settleGate(pipeline: PipelineHandlers, sliceId: SliceId, approve: boolean, note: { note?: string }): Promise<string> {
  await pipeline['pipeline.resolve']({
    of: 'gate', sliceId, approve, ...(approve ? {} : { revise: true }), ...note,
  });
  return approve ? 'approved' : 'changes requested';
}

function checkToken(conn: SqlConnection, sliceId: SliceId, slice: ApprovalSlice): ExpectedHold {
  const { holdDetail } = slice.code === 'owner_requested' ? currentDecision(conn, sliceId) : { holdDetail: null };
  return holdDetail?.code === 'owner_requested' ? holdDetail.expectedHold : undefined;
}

function checkedCardToken(conn: SqlConnection, sliceId: SliceId, allow: boolean, at?: CardTarget): ExpectedHold {
  const expectedHold = at?.expectedHold;
  if (at?.gate?.revision.hold?.code === 'owner_requested') {
    const { awaitingSignOff, holdDetail } = currentDecision(conn, sliceId);
    if (allow && awaitingSignOff) throw new Error('Open the slice to approve checks.');
    if (!expectedHold && holdDetail?.code === 'owner_requested') throw new Error('Ask again to retry the current checks.');
  }
  return expectedHold;
}

/** A `slice_run` `settle` card answering the gate slice `sliceId` waits at. */
function gateCard(sliceId: SliceId, slice: ApprovalSlice, action: SettleAction): CardSpec {
  const bindings = [{ kind: 'slice', id: sliceId }] as const;
  return action === 'approve'
    ? { title: `Approve the gate for "${slice.title}" and continue?`,
        detail: note(holdReason(slice)),
        approveLabel: 'Approve & continue', bindings }
    : { title: `Send "${slice.title}" back for revision?`,
        detail: note(`${holdReason(slice)}\nRelay will send your feedback with the revision request.`),
        approveLabel: 'Request changes', bindings };
}

/** A `workflow` `settle_gate` card answering the gate playbook run `runId` is parked at. */
function playbookGateCard(conn: SqlConnection, args: Args, caller: ToolCaller): CardSpec {
  const runId = text(args, 'runId');
  if (!isId('run', runId)) throw new Error('runId must be a run id');
  if (typeof args.approve !== 'boolean') throw new Error('approve must be true or false');
  if (typeof args.note === 'string' && args.note.length > GATE_NOTE_MAX_CHARS) throw new Error(`note must be at most ${GATE_NOTE_MAX_CHARS} characters`);
  const { run, gate } = waitingPlaybook(conn, runId);
  if (caller.role !== 'lead' && run.sessionId !== caller.sessionId) throw new Error('This playbook run was not started by this chat, so only its own chat or Lead can settle its gate');
  const bindings = [{ kind: 'playbook', id: runId }] as const;
  if (args.revise === true) {
    if (args.approve) throw new Error('revise sends the step back: give approve false');
    if (typeof args.note !== 'string' || !args.note.trim()) throw new Error('revise needs a note saying what to change');
    return { title: `Send playbook "${run.title}" back to redo the step before its gate, with your feedback?`, approveLabel: 'Redo step', bindings, gate };
  }
  return args.approve
    ? { title: `Approve playbook "${run.title}" at its gate, and carry on?`, approveLabel: 'Approve & continue', bindings, gate }
    : { title: `Stop playbook "${run.title}" at its gate?`, approveLabel: 'Stop playbook', bindings, gate };
}

function waitingPlaybook(conn: SqlConnection, runId: string) {
  const run = conn.prepare(WAITING_PLAYBOOK).get(runId) as { title: string; generation: number; sessionId: string | null } | undefined;
  const gate = run && playbookGate(conn, runId, run.generation);
  if (!run || !gate) throw new Error(`Run ${runId} is not a playbook waiting at a gate`);
  return { run, gate };
}

/** A settle's note goes with a gate's answer or a switch, and `request_changes` needs one saying what to change. */
function assertSettleNote(action: SettleAction, note: unknown): void {
  if (note !== undefined && !GATE_ANSWERS.has(action) && action !== 'switch') throw new Error('a note goes with a gate\'s answer (approve or request_changes) or a switch');
  if (action === 'request_changes' && (typeof note !== 'string' || !note.trim())) throw new Error('request_changes needs a note saying what to change');
}

/** A `slice_run` `settle` card: one slice held on a failure or waiting at a gate, or a milestone to try again. */
function failureCard(conn: SqlConnection, args: Args): CardSpec | PendingSignOff {
  const action = args.decision as SettleAction;
  const gate = GATE_ANSWERS.has(action);
  assertSettleNote(action, args.note);
  if (settlesMilestone(args)) return milestoneRetryCard(conn, args, action);
  const sliceId = sliceIdOf(args);
  const slice = conn.prepare(SLICE).get(sliceId) as ApprovalSlice | undefined;
  if (!slice) throw new Error(`No slice ${sliceId}`);
  const hold = holdGate(conn, sliceId);
  if (gate && slice.code !== 'waiting_owner') throw new Error(`Slice ${sliceId} is not waiting at a gate`);
  if (!hold || (!gate && slice.code === 'waiting_owner')) throw new Error(`Slice ${sliceId} is not held, so there is no failure to settle`);
  if (gate) return { ...gateCard(sliceId, slice, action), gate: hold };
  const bindings = [{ kind: 'slice', id: sliceId }] as const;
  const expectedHold = checkToken(conn, sliceId, slice);
  if (action === 'allow') {
    if (acceptancePlan(new RuntimeStore(conn), sliceId).signOff) {
      return { awaitingOwner: true, sliceId, decision: 'checks_sign_off', expectedHold, next: 'Open the slice to review and approve the pending checks.' };
    }
    return {
      title: `Skip the failed step in "${slice.title}"?`,
      detail: note(`${holdReason(slice)}\nWork will continue without fixing the issue.`),
      approveLabel: 'Allow & continue', bindings, gate: hold,
    };
  }
  return {
    title: `Retry the failed step in "${slice.title}"?`,
    detail: note(`${holdReason(slice)}\nRelay will use the saved workflow models to repair the work or rebuild if there is no committed work.`),
    approveLabel: 'Retry step', bindings, gate: hold, expectedHold,
  };
}

/**
 * Removes milestone `id` with its planned slices, only while it is still at `revision` (the one its card was put up at,
 * so a slice added since is never taken unseen), then shows what went as a roadmap card in the turn chat `sessionId` is
 * taking: an approval runs before that turn's stream opens, so the card is written as its own item. What it names is
 * read before the removal, which takes it.
 */
async function removeMilestone(places: ApprovalPlaces, project: ReturnType<typeof projectHandlers>, id: MilestoneId, revision: number | undefined, sessionId: string): Promise<string> {
  const { conn } = places;
  const now = places.now ?? Date.now;
  const milestone = conn.prepare(MILESTONE_CODE).get(id) as { code: string | null; title: string } | undefined;
  if (!milestone) throw new Error(`No milestone ${id}`);
  if (revision === undefined) throw new Error('This card does not say what it was put up for: ask again to remove the milestone');
  const slices = new RoadmapStore(conn, now).removableSlices(id);
  await project['roadmap.remove']({ target: 'milestone', milestoneId: id }, revision);
  const itemId = conn.transaction(() => {
    const turn = conn.prepare(TAKING).get(sessionId) as { id: number } | undefined;
    return (conn.prepare(ADD_CHAT_ITEM).get(sessionId, turn?.id ?? null, `roadmap_changes:approval:${id}`, now(), 'roadmap_changes') as { id: number }).id;
  });
  const payload = {
    sessionUpdate: 'roadmap_changes',
    milestones: [{ milestoneId: id, op: 'removed', code: milestone.code, title: milestone.title }],
    slices: slices.map((slice) => ({ sliceId: slice.id, milestoneId: id, op: 'removed', title: slice.title })),
  };
  new ItemPayloads(conn, places.blobs, now).write(itemId, JSON.stringify(payload));
  return slices.length === 0 ? 'removed' : `removed with ${slices.length} planned slices`;
}

type ReleaseDecision = 'go' | 'notYet' | 'dismiss' | 'abort' | 'retry' | 'set_images' | 'reprobe';
const RELEASE_OUTCOME: Readonly<Record<ReleaseDecision, string>> = {
  go: 'releasing', notYet: 'put off', dismiss: 'dismissed', abort: 'aborted', retry: 'trying again', set_images: 'images chosen', reprobe: 'registry checked again',
};

/** A `milestone` `release` decision, "go" when none is given; only "notYet" carries a note. */
function releaseDecision(args: Args): ReleaseDecision {
  const decision = (args.decision ?? 'go') as ReleaseDecision;
  if (args.note !== undefined && decision !== 'notYet') throw new Error('a note goes with notYet');
  return decision;
}

/** A `release` `decide`'s `imageOverrides` (companion id to include or not), which only "go" and "set_images" carry; undefined when none are given. */
function imageOverridesOf(args: Args, decision: ReleaseDecision): ImageOverrides | undefined {
  const value = args.imageOverrides;
  if (value === undefined) return undefined;
  if (decision !== 'go' && decision !== 'set_images') throw new Error('imageOverrides go with "go" or "set_images"');
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.values(value).every((include) => typeof include === 'boolean')) {
    throw new Error('imageOverrides must map companion ids to true or false');
  }
  return value as ImageOverrides;
}

/** The owner's image choices in a few words for a card, e.g. ` (without updater, with signer)`; nothing when there are none. */
function overridesWords(overrides: ImageOverrides | undefined): string {
  const words = Object.entries(overrides ?? {}).map(([id, include]) => `${include ? 'with' : 'without'} ${id}`);
  return words.length === 0 ? '' : ` (${words.join(', ')})`;
}

/** The folder `cwd` names inside `repoDir` (the repository itself when absent), wherever its links lead. */
function insideRepo(repoDir: string, cwd: string | undefined): string {
  const root = realpathSync(repoDir);
  const path = resolve(root, cwd ?? '.');
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error(`The repository has no folder ${cwd}`);
  const inside = relative(root, realpathSync(path));
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`${cwd} is not inside the repository`);
  return realpathSync(path);
}

/** What a command run left: its exit code and the end of each of its two outputs, kept apart. */
interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `command` in a shell in `cwd`, in a process group of its own, keeping the end of each output. Past `limitMs` the
 * whole group is killed. A process that outlives the command (one it backgrounded, or one that left the group) is not
 * waited for: its pipes are dropped after DRAIN_GRACE_MS.
 */
function runCommandLine(command: string, cwd: string, limitMs: number): Promise<CommandResult> {
  return new Promise((done, fail) => {
    // The server container runs with NODE_ENV=production, which would make `npm ci` skip devDependencies.
    const env = { ...process.env };
    delete env.NODE_ENV;
    const child = spawn('sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const group = new ProcessGroup(child.pid);
    const kept = { stdout: '', stderr: '' };
    let drain: NodeJS.Timeout | undefined;
    let timedOut = false;
    const release = (): void => {
      clearTimeout(wall);
      clearTimeout(drain);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const finish = (): void => {
      release();
      const stopped = timedOut ? `\nTimed out after ${limitMs / 1000} s: the command was stopped` : '';
      done({ exitCode: timedOut ? 1 : child.exitCode ?? 1, stdout: kept.stdout, stderr: kept.stderr + stopped });
    };
    const broken = (error: Error): void => {
      release();
      group.end();
      fail(error);
    };
    const drainThenFinish = (): void => void (drain ??= setTimeout(finish, DRAIN_GRACE_MS));
    const wall = setTimeout(() => {
      timedOut = true;
      group.end();
      drainThenFinish();
    }, limitMs);
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].on('data', (chunk: Buffer) => void (kept[stream] = (kept[stream] + chunk.toString()).slice(-OUTPUT_TAIL)));
      child[stream].on('error', broken);
    }
    child.on('error', broken);
    child.once('exit', drainThenFinish);
    child.once('close', finish);
  });
}

/** What Lead is told a command did: the command, its exit code, then its output, each stream named when both wrote. */
function commandOutcome(command: string, { exitCode, stdout, stderr }: CommandResult): string {
  const out = stdout.trim();
  const err = stderr.trim();
  const both = out !== '' && err !== '';
  const streams = ([['stdout', out], ['stderr', err]] as const).filter(([, text]) => text !== '').map(([name, text]) => (both ? `${name}:\n${text}` : text));
  return `\`${command}\` exited ${exitCode}${streams.length === 0 ? '' : `:\n${streams.join('\n')}`}`;
}

function ownerProposal(args: Args) {
  const input = RPC_CATALOG['roadmap.rules'].input.parse({ ...args, op: 'saveOwners' });
  if (input.op !== 'saveOwners') throw new Error('Expected a module proposal');
  return input;
}

function ownerChanges(rev: number, base: string, previous: readonly SubsystemOwner[], rows: readonly SubsystemOwner[]): readonly QuestionDetailBlock[] {
  const remaining = new Map(previous.map((row, i) => [row.id, { row, position: i + 1 }]));
  const items: Extract<QuestionDetailBlock, { kind: 'list' }>['items'][number][] = [];
  const fields = [
    ['paths', 'Paths'], ['protectedPatterns', 'Protected patterns'], ['pureRoots', 'Pure folders'],
  ] as const;
  const values = (entries: SubsystemOwner['paths'] | SubsystemOwner['pureRoots']) =>
    entries.map((entry) => typeof entry === 'string' ? entry : `${entry.path} — forbids ${entry.forbiddenPatterns.join(', ')}`).join(', ') || 'None';
  function add(row: SubsystemOwner, position?: number) {
    const old = remaining.get(row.id);
    remaining.delete(row.id);
    const lines: string[] = [];
    if (old && old.position !== position) lines.push(`Previously at position ${old.position}`);
    if (old && old.row.job !== row.job) lines.push(`Previously called ${old.row.job}`);
    let changed = lines.length > 0;
    for (const [key, label] of fields) {
      lines.push(`${label}: ${values(row[key])}`);
      if (old && !isDeepStrictEqual(row[key], old.row[key])) {
        lines.push(`Previous ${label.toLowerCase()}: ${values(old.row[key])}`);
        changed = true;
      }
    }
    const tag = !old ? 'added' : position === undefined ? 'removed'
      : changed ? 'updated' : 'unchanged';
    items.push({ label: row.job, tag, lines });
  }
  rows.forEach((row, i) => add(row, i + 1));
  for (const { row } of remaining.values()) add(row);
  return [{ kind: 'note', text: `Revision ${rev} · Base commit ${base}` }, { kind: 'list', items }];
}

/** Every approval and what it runs, keyed `tool.action` (or `tool` alone), over the places that own each target. */
function actions(places: ApprovalPlaces): Readonly<Record<string, ApprovalAction>> {
  const { conn, bridge, projectId, pipeline } = places;
  const project = projectHandlers(conn, places.now ?? Date.now);
  const titleOf = (sql: string, kind: string, id: string): string => {
    const row = conn.prepare(sql).get(id) as { title: string } | undefined;
    if (!row) throw new Error(`No ${kind} ${id}`);
    return row.title;
  };
  /** Slice `id`'s title, when it may still be removed: checked as the card goes up and again as it is approved. */
  const removableSlice = (id: string): string => {
    const slice = conn.prepare(REMOVABLE).get(id) as { title: string; state: string; removable: number } | undefined;
    if (!slice) throw new Error(`No slice ${id}`);
    if (slice.removable !== 1) throw new Error(`Slice ${id} is ${slice.state === 'planned' ? 'planned but has run' : slice.state}: only a planned slice never run can be removed`);
    return slice.title;
  };
  /** Chats `args.chatIds`' titles, when every one is there and may be deleted (`assertDeletableChats`): checked as the card goes up. */
  const deletableChats = (args: Args): string[] => {
    const ids = chatIdsOf(args);
    const titles = new Map((conn.prepare(CHAT_TITLES).all(JSON.stringify(ids)) as { id: string; title: string }[]).map((row) => [row.id, row.title]));
    const missing = ids.filter((id) => !titles.has(id));
    if (missing.length > 0) throw new Error(`No chat ${missing.join(', ')}`);
    assertDeletableChats(conn, ids);
    return ids.map((id) => `"${titles.get(id) ?? id}"`);
  };
  return {
    'milestone.remove': {
      card: (args) => {
        const id = milestoneIdOf(args);
        const milestone = conn.prepare(MILESTONE_REVISION).get(id) as { title: string; revision: number } | undefined;
        if (!milestone) throw new Error(`No milestone ${id}`);
        const { title, revision } = milestone;
        const planned = new RoadmapStore(conn).removableSlices(id).length;
        const slices = planned === 0 ? '' : ` and its ${planned} planned slice${planned === 1 ? '' : 's'}`;
        return { title: `Remove milestone "${title}"${slices}?`, approveLabel: 'Remove milestone', bindings: [{ kind: 'milestone', id }], revision };
      },
      run: (args, sessionId, at) => removeMilestone(places, project, milestoneIdOf(args), at?.revision, sessionId),
    },
    'slice.remove': {
      card: (args) => ({ title: `Remove slice "${removableSlice(sliceIdOf(args))}"?`, approveLabel: 'Remove slice', bindings: [{ kind: 'slice', id: sliceIdOf(args) }] }),
      run: async (args) => (removableSlice(sliceIdOf(args)), await project['roadmap.remove']({ target: 'slice', sliceId: sliceIdOf(args) }), 'removed'),
    },
    'slice_run.settle': {
      card: (args) => failureCard(conn, args),
      run: async (args, _sessionId, at) => {
        const action = args.decision as SettleAction;
        if (settlesMilestone(args)) return retryMilestone(places, milestoneIdOf(args), at?.retries);
        const sliceId = sliceIdOf(args);
        if (!sameWait(at?.gate, holdGate(conn, sliceId))) {
          throw new Error(`Slice ${sliceId} has moved on since this card was put up: ask again to settle where it is now`);
        }
        const allow = action === 'allow';
        const note = typeof args.note === 'string' && !allow ? { note: args.note } : {};
        if (GATE_ANSWERS.has(action)) return settleGate(pipeline, sliceId, action === 'approve', note);
        const expectedHold = checkedCardToken(conn, sliceId, allow, at);
        const result = await pipeline['pipeline.resolve']({ of: 'failure', sliceId, settle: allow ? 'accept' : 'retry', ...note, ...(expectedHold && { expectedHold }) });
        if (!result.ok) throw new Error('The hold changed. Open the slice to review it.');
        return allow ? 'accepted' : 'trying again';
      },
    },
    // only "go" releases; putting it off or dismissing it changes nothing outside Relay, so those run without a card
    'milestone.release': {
      card: (args) => {
        const id = milestoneIdOf(args);
        const title = titleOf(MILESTONE, 'milestone', id);
        return releaseApproval(conn, id, () => `Release milestone "${title}"?`);
      },
      run: async (args, _sessionId, at) => {
        const decision = releaseDecision(args);
        const note = args.note === undefined ? {} : { note: text(args, 'note') };
        if (decision === 'go') assertRelease(conn, milestoneIdOf(args), at);
        await pipeline['release.decide']({ milestoneId: milestoneIdOf(args), decision, ...note });
        return RELEASE_OUTCOME[decision];
      },
      runsAtOnce: (args) => releaseDecision(args) !== 'go',
    },
    // like milestone.release, but for a release named by its own id (a train has no milestone): only "go" needs the owner's click
    'release.decide': {
      card: (args) => {
        const ref = args.releaseId === undefined ? milestoneIdOf(args) : text(args, 'releaseId');
        const overrides = imageOverridesOf(args, 'go');
        return releaseApproval(conn, ref, (open) => `Release "${open.title}"${overridesWords(overrides)}?`);
      },
      run: async (args, _sessionId, at) => {
        const decision = releaseDecision(args);
        const note = args.note === undefined ? {} : { note: text(args, 'note') };
        const target = args.releaseId === undefined ? { milestoneId: milestoneIdOf(args) } : { releaseId: text(args, 'releaseId') };
        const imageOverrides = imageOverridesOf(args, decision);
        if (decision === 'go') assertRelease(conn, target.releaseId ?? target.milestoneId, at);
        await pipeline['release.decide']({ ...target, decision, ...note, ...(imageOverrides ? { imageOverrides } : {}) });
        return RELEASE_OUTCOME[decision];
      },
      runsAtOnce: (args) => releaseDecision(args) !== 'go',
    },
    'project.save_owners': {
      async card(args) {
        const { expectedRev, base, rows } = ownerProposal(args);
        const current = await settingsHandlers(conn, places.repoDir)['roadmap.rules']({ op: 'owners' });
        if (!('configured' in current) || current.rev !== expectedRev || current.base !== base) {
          throw new Error('Modules or target changed. Reload before saving.');
        }
        if (!current.configured && !rows.length) throw new Error('Approve at least one initial module');
        const title = !current.configured ? `Approve Modules (${rows.length} module${rows.length === 1 ? '' : 's'})?`
          : rows.length ? 'Update Modules?' : 'Remove all modules?';
        const detail = ownerChanges(expectedRev, base, current.rows.map(({ counts: _counts, ...row }) => row), rows);
        return { title, detail, approveLabel: 'Approve Modules', args: { expectedRev, base, rows } };
      },
      async run(args) {
        const saved = await settingsHandlers(conn, places.repoDir)['roadmap.rules'](ownerProposal(args));
        if (!('configured' in saved)) throw new Error('Could not confirm that the modules were saved');
        return `Saved Modules at revision ${saved.rev}.`;
      },
    },
    'project.remove': {
      card: ({ work, data }) => {
        const busy = (conn.prepare(BUSY).get() as { n: number }).n;
        if (busy > 0 && work !== 'discard') throw new Error(`${busy} slices are still queued or being built: stop them first, or remove with work: discard`);
        const deleting = data === 'delete';
        const files = deleting ? 'permanently delete its files on disk' : 'keep its files on disk';
        return {
          title: 'Remove this project from Relay?',
          detail: note(`Relay will delete its records and backups and ${files}.`),
          approveLabel: deleting ? 'Remove and delete files' : 'Remove project',
        };
      },
      run: async ({ data }) => (await bridge.host('global.projects.remove', { projectId, deleteFiles: data === 'delete' }), 'removed'),
    },
    'project.set_host_access': {
      card: (args) => {
        const { port, previewDomain } = accessChange(args);
        const fields = [port !== undefined && 'port', previewDomain !== undefined && 'preview domain'].filter(Boolean);
        return { title: `Change this host’s ${fields.join(' and ')}?`, approveLabel: 'Change access' };
      },
      run: async (args) => (await bridge.host('global.host.access', accessChange(args)), 'changed'),
    },
    command_run: {
      card: (args) => {
        const where = insideRepo(places.repoDir, args.cwd as string | undefined);
        const folder = relative(realpathSync(places.repoDir), where) || 'the repository';
        return {
          title: firstLine(text(args, 'summary')), approveLabel: 'Run command',
          detail: [{ kind: 'code', location: `Run in ${folder}`, text: text(args, 'command') }],
        };
      },
      run: async (args) => {
        const command = text(args, 'command');
        const cwd = insideRepo(places.repoDir, args.cwd as string | undefined);
        return commandOutcome(command, await runCommandLine(command, cwd, places.commandLimitMs ?? COMMAND_LIMIT_MS));
      },
    },
    // removed by the owner's click alone, as it takes the sign-in and stored credentials with it
    'subscription.remove': {
      card: (args) => {
        const id = text(args, 'subscriptionId');
        const found = places.snapshots().quota?.subscriptions.find((each) => each.id === id);
        if (!found) throw new Error(`No subscription ${id}`);
        return { title: `Remove the subscription "${found.label}" from this host?`, approveLabel: 'Remove subscription' };
      },
      run: async (args) => (await bridge.host('global.subscriptions.change', { op: 'remove', id: text(args, 'subscriptionId') }), 'removed'),
    },
    'workflow.settle_gate': {
      card: (args, caller) => playbookGateCard(conn, args, caller),
      run: async (args, _sessionId, at) => {
        const runId = text(args, 'runId') as RunId;
        const live = waitingPlaybook(conn, runId);
        const expectedGate = at?.gate?.revision?.playbook;
        if (!expectedGate || !sameWait(at?.gate, live.gate)) throw new Error('Playbook has moved on since this card was put up');
        const approve = args.approve === true;
        const revise = args.revise === true;
        await pipeline['pipeline.resolve']({
          of: 'playbookGate', runId, approve, ...(revise ? { revise } : {}), ...(typeof args.note === 'string' ? { note: args.note } : {}),
          expectedGate,
        });
        return revise ? 'sent back to redo' : approve ? 'approved' : 'stopped';
      },
    },
    'workflow.remove': {
      card: async (args) => {
        const slug = text(args, 'slug');
        const scope = scopeOf(args, projectId);
        const { workflows } = await bridge.host('global.workflows.list', scope);
        const found = workflows.find((each) => each.workflow.slug === slug && (scope.projectId === undefined || each.scope === 'project'));
        if (!found) throw new Error(scope.projectId === undefined ? `No workflow ${slug}` : `This project has no override of workflow ${slug}`);
        if (scope.projectId === undefined && found.workflow.builtIn) throw new Error(`Workflow ${slug} is built in: reset it with workflow reset instead`);
        const what = scope.projectId === undefined ? `workflow "${found.workflow.title}"` : `this project's override of workflow "${found.workflow.title}"`;
        return { title: `Remove ${what}?`, approveLabel: 'Remove workflow', bindings: [{ kind: 'workflow', id: slug }], targetWorkflowId: found.workflow.id };
      },
      run: async (args) => (await bridge.host('global.workflows.change', { op: 'remove', slug: text(args, 'slug'), ...scopeOf(args, projectId) }), 'removed'),
    },
    // a pairing code lets a new machine in, so only the owner's click issues one; the code is in the card's answer
    'remote_workers.pair': {
      card: (args) => {
        const { name } = pairingInput(args);
        return {
          title: `Issue a one-use pairing code${name === undefined ? '' : ` for "${name}"`}?`,
          detail: note('The new machine can join Relay as a worker. It receives project work only after you or Lead allow it.'),
          approveLabel: 'Issue pairing code',
        };
      },
      run: async (args) => {
        const { pairing } = await bridge.host('global.workers', pairingInput(args));
        if (!pairing) throw new Error('No pairing code was issued');
        return `pairing code \`${pairing.code}\` (single use, expires ${new Date(pairing.expiresAt).toISOString()}). On the new machine run \`${pairing.command}\` and enter the code when asked`;
      },
    },
    'remote_workers.setup_over_ssh': {
      card: (args) => {
        const { host, serverUrl } = sshSetupInput(args);
        return {
          title: `Set up ${host} as a Relay worker over SSH?`,
          detail: note(`Relay will install the worker, pair it with ${serverUrl} and start it.`),
          approveLabel: 'Set up worker',
        };
      },
      run: async (args) => (await bridge.host('global.workers', sshSetupInput(args)), 'Setup started; "list" shows its progress under setups'),
    },
    'remote_workers.approve_join': {
      card: async (args) => {
        const requestId = text(args, 'requestId');
        const { requests } = await bridge.host('global.workers', { op: 'list' });
        const request = requests.find((each) => each.requestId === requestId);
        if (!request) throw new Error('No machine is waiting with that request');
        return {
          title: `Let "${request.name}" join Relay as a worker?`,
          detail: note(`Approve only if the machine shows the check code ${request.checkCode}.`),
          approveLabel: 'Approve machine',
        };
      },
      run: async (args) => (await bridge.host('global.workers', { op: 'approveJoin', requestId: text(args, 'requestId') }), 'approved'),
    },
    // The workspace and a quiet chat are checked as the card goes up, so no card is shown whose click must fail; the engine's
    // safety rules (a quiet chat, a safe branch) are applied again when the owner clicks
    'workspace.hand_off': {
      card: async (args) => {
        const title = await workingWorkspaceTitle(pipeline, args);
        const busy = handOffBlocker(conn, idOf(args, 'sessionId', 'session'));
        if (busy) throw new Error(busy);
        // A workspace started from a planned slice keeps that slice's workflow, so `mode` only words a standalone one.
        const quick = handOffMode(args) === 'quick' && !conn.prepare(LINKED_SLICE).get(idOf(args, 'sessionId', 'session'));
        return {
          title: quick ? `Hand off "${title}" to merge without a review?` : `Hand off "${title}" for review and merge?`,
          detail: note(`Relay will commit the changes and queue them as a ${quick ? 'quick task, which no reviewer reads' : 'slice'}. The conversation will become read-only.`),
          approveLabel: 'Hand off', bindings: [{ kind: 'chat', id: text(args, 'sessionId') }],
        };
      },
      run: async (args) => {
        const title = optionalText(args, 'title');
        const intent = optionalText(args, 'intent');
        const mode = handOffMode(args);
        const answer = await pipeline['git.workspace']({
          op: 'handOff', sessionId: idOf(args, 'sessionId', 'session'), ...(title === undefined ? {} : { title }), ...(intent === undefined ? {} : { intent }),
          ...(mode === undefined ? {} : { mode }),
        });
        return answer.op === 'handOff' ? `queued as slice ${answer.sliceId}${answer.alreadyHandedOff ? ' (it was already handed off)' : ''}` : 'handed off';
      },
    },
    'workspace.discard': {
      card: async (args) => {
        const title = await workingWorkspaceTitle(pipeline, args);
        return {
          title: `Discard the workspace "${title}"?`,
          detail: note('You will lose any changes you haven’t handed off.'),
          approveLabel: 'Discard workspace', bindings: [{ kind: 'chat', id: text(args, 'sessionId') }],
        };
      },
      run: async (args) => (await pipeline['git.workspace']({ op: 'discard', sessionId: idOf(args, 'sessionId', 'session') }), 'discarded'),
    },
    // Lead's "Fix it": it starts paid work, so only the owner's click does; the alert is checked again as it runs
    'chat.fix_checks': {
      card: () => {
        if (!hasCheckAlert(conn)) throw new Error('There is no check alert to fix');
        return { title: "Start a reviewed build to speed up this project's checks, without weakening any test or safety guard?", approveLabel: 'Start build' };
      },
      run: async (_args, sessionId) => {
        await pipeline['chat.inbox']({ op: 'fixChecks', ...(isId('session', sessionId) ? { sessionId } : {}) });
        return 'started';
      },
    },
    // chat.end guards the deletion again, inside the transaction that deletes, so a chat busy since the card went up is kept
    'chat.delete': {
      card: (args) => {
        const chats = deletableChats(args);
        const one = chats.length === 1;
        return {
          title: `Permanently delete ${one ? 'chat' : 'chats'} ${chats.join(', ')} and all ${one ? 'it holds' : 'they hold'}?`, approveLabel: one ? 'Delete chat' : 'Delete chats',
          bindings: chatIdsOf(args).map((id) => ({ kind: 'chat', id })),
        };
      },
      run: async (args) => (await pipeline['chat.end']({ how: 'delete', sessionIds: chatIdsOf(args) }), 'deleted'),
    },
    // every file must be there as the card goes up; a file gone by the click is no failure (files.delete detaches what it held)
    'files.delete': {
      card: (args) => {
        const paths = checkedPaths(names(args, 'paths'));
        const missing = paths.filter((path) => {
          const stat = lstatSync(projectFileLocation(places.recordsDir, path)?.file ?? path, { throwIfNoEntry: false });
          return stat === undefined || stat.isDirectory(); // a folder at a file's path cannot be deleted as one
        });
        if (missing.length > 0) throw new Error(`No file at ${missing.join(', ')}`);
        const attached = (conn.prepare(ATTACHMENTS).get(JSON.stringify(paths)) as { n: number }).n;
        const what = paths.length === 1 ? 'this file' : `${paths.length} files`;
        const detaching = attached === 0 ? '' : `\n${attached} milestone or slice attachment${attached === 1 ? '' : 's'} will be detached.`;
        return {
          title: `Permanently delete ${what}?`,
          detail: note(paths.join('\n') + detaching),
          approveLabel: paths.length === 1 ? 'Delete file' : 'Delete files', bindings: paths.map((id) => ({ kind: 'file', id })),
        };
      },
      run: async (args) => {
        const { deleted, detached } = await pipeline['files.delete']({ paths: checkedPaths(names(args, 'paths')) });
        return `deleted ${deleted.length} file${deleted.length === 1 ? '' : 's'}${detached === 0 ? '' : `, detached ${detached} attachment${detached === 1 ? '' : 's'}`}`;
      },
    },
    // the buckets are judged afresh as the card goes up and again when the owner clicks: the card only names how much is in them now
    'files.cleanup': {
      card: async (args) => {
        const buckets = checkedBuckets(names(args, 'buckets'));
        const { buckets: held } = await pipeline['files.cleanup']({ op: 'preview' });
        const files = buckets.reduce((sum, bucket) => sum + held[bucket].count, 0);
        const bytes = buckets.reduce((sum, bucket) => sum + held[bucket].bytes, 0);
        if (files === 0) throw new Error(`Nothing is in ${buckets.join(', ')} now, so there is nothing to clean up`);
        return {
          title: `Permanently delete ${files} file${files === 1 ? '' : 's'} (${megabytes(bytes)})?`,
          detail: note(`Includes ${buckets.map((bucket) => BUCKET_NAMES[bucket]).join(', ')}. Relay will detach any milestone and slice attachments.`),
          approveLabel: files === 1 ? 'Delete file' : 'Delete files',
        };
      },
      run: async (args) => {
        const { deleted, freedBytes } = await pipeline['files.cleanup']({ op: 'run', buckets: checkedBuckets(names(args, 'buckets')) });
        return `deleted ${deleted ?? 0} file${deleted === 1 ? '' : 's'}, freed ${megabytes(freedBytes ?? 0)}`;
      },
    },
    // the host's connection, in global.db: checked over the bridge as the card goes up, and removed by the owner's click
    'integration.remove': {
      card: async (args) => {
        const id = text(args, 'connectionId');
        const { connections } = await bridge.host('integrations.connections', { op: 'list' });
        const found = connections.find((each) => each.id === id);
        if (!found) throw new Error(`No connection ${id}`);
        return { title: `Remove the connection "${found.label}" and its stored access token?`, approveLabel: 'Remove connection' };
      },
      run: async (args) => (await bridge.host('integrations.connections', { op: 'remove', id: text(args, 'connectionId') }), 'removed'),
    },
    'integration.mcp_remove': {
      card: async (args) => {
        const id = text(args, 'serverId');
        const { servers } = await bridge.host('integrations.mcp', { op: 'list' });
        const found = servers.find((each) => each.id === id);
        if (!found) throw new Error(`No MCP server ${id}`);
        return {
          title: `Remove the MCP server "${found.name}"?`,
          detail: note(`Relay will delete its stored credentials. ${found.usedByProjects === 1 ? '1 project uses it' : `${found.usedByProjects} projects use it`}.`),
          approveLabel: 'Remove MCP server',
        };
      },
      run: async (args) => (await bridge.host('integrations.mcp', { op: 'remove', id: text(args, 'serverId') }), 'removed'),
    },
    'architecture.configure': {
      card: (args) => {
        const parsed = RPC_CATALOG['architecture.act'].input.parse({ op: 'configure', ...args });
        const enabled = 'enabled' in parsed ? parsed.enabled : false;
        const afterMilestone = 'afterMilestone' in parsed ? parsed.afterMilestone : false;
        return {
          title: enabled
            ? `Turn on System Architecture${afterMilestone ? ' with milestone reviews' : ''}?`
            : 'Turn off System Architecture for this project?',
          detail: note(`Revision ${args.expectedRev}. Enabled: ${enabled ? 'yes' : 'no'}. Review after milestones: ${afterMilestone ? 'yes' : 'no'}.`),
          approveLabel: enabled ? 'Save settings' : 'Turn off',
        };
      },
      run: async (args) => {
        const out = await pipeline['architecture.act'](RPC_CATALOG['architecture.act'].input.parse({ op: 'configure', ...args }));
        return `saved (revision ${out.op === 'configure' ? out.result.configRev : 'updated'})`;
      },
    },
    'architecture.resume': {
      card: (args) => ({
        title: 'Resume the paused System Architecture review?',
        detail: note(`Run ${String(args.runId)} (revision ${String(args.expectedRev)}). Resuming may use model allowance for remaining areas.`),
        approveLabel: 'Resume review',
      }),
      run: async (args) => {
        const out = await pipeline['architecture.act'](RPC_CATALOG['architecture.act'].input.parse({ op: 'resume', ...args }));
        return out.op === 'resume' ? `resumed (${out.result.state})` : 'resumed';
      },
    },
    'architecture.ignore': {
      card: (args) => {
        const expected = args.expected as { rev: number; snapshot: string; status: string };
        return {
          title: 'Ignore this System Architecture issue?',
          detail: note(`Reason: ${String(args.reason)}\nExpires on: ${String(args.expiresOn)} (UTC)\nIssue revision: ${expected.rev}`),
          approveLabel: 'Ignore issue',
        };
      },
      run: async (args) => {
        const out = await pipeline['architecture.act'](RPC_CATALOG['architecture.act'].input.parse({ op: 'ignore', ...args }));
        return out.op === 'ignore' ? `ignored until ${String(args.expiresOn)}` : 'ignored';
      },
    },
    'architecture.resolve': {
      card: (args) => {
        const expected = args.expected as { rev: number; snapshot: string; status: string };
        return {
          title: 'Mark this System Architecture issue resolved?',
          detail: note(`Reason: ${String(args.reason)}\nFix commit: ${String(args.fixRef)}\nIssue revision: ${expected.rev}`),
          approveLabel: 'Mark resolved',
        };
      },
      run: async (args) => {
        const out = await pipeline['architecture.act'](RPC_CATALOG['architecture.act'].input.parse({ op: 'resolve', ...args }));
        return out.op === 'resolve' ? `resolved at ${String(args.fixRef).slice(0, 7)}` : 'resolved';
      },
    },
    'architecture.reopen': {
      card: (args) => {
        const expected = args.expected as { rev: number; snapshot: string; status: string };
        return {
          title: 'Reopen this System Architecture issue?',
          detail: note(`Current status: ${expected.status}\nIssue revision: ${expected.rev}`),
          approveLabel: 'Reopen issue',
        };
      },
      run: async (args) => {
        const out = await pipeline['architecture.act'](RPC_CATALOG['architecture.act'].input.parse({ op: 'reopen', ...args }));
        return out.op === 'reopen' ? 'reopened' : 'reopened';
      },
    },
  };
}

/** Which approval an action is: its tool, and its action when the tool has several (`command_run` has one). */
interface ApprovalKey {
  readonly tool: string;
  readonly action?: string;
}

const keyOf = ({ tool, action }: ApprovalKey): string => (action === undefined ? tool : `${tool}.${action}`);
const labelOf = ({ tool, action }: ApprovalKey): string => (action === undefined ? tool : `${tool} ${action}`);

/** The tool and action a key of `actions` names. */
const splitKey = (key: string): ApprovalKey => {
  const [tool = key, action] = key.split('.');
  return action === undefined ? { tool } : { tool, action };
};

/**
 * The approval actions: each checks its target, then asks the owner on a card (or runs at once, when it needs no
 * approval), as its tool's handler or one action's.
 */
export function approvalTools(places: ApprovalPlaces): ToolParts {
  const parts: Record<string, ToolHandler | Record<string, ToolHandler>> = {};
  for (const [name, action] of Object.entries(actions(places))) {
    const key = splitKey(name);
    const handler: ToolHandler = async (args, caller) => {
      if (action.runsAtOnce?.(args) === true) return { done: await action.run(args, caller.sessionId) };
      const spec = action.card(args, caller);
      if ('awaitingOwner' in spec) return spec;
      return approvalCard(places, caller, { key, args, ...(spec instanceof Promise ? await spec : spec) });
    };
    if (key.action === undefined) parts[key.tool] = handler;
    else parts[key.tool] = { ...(parts[key.tool] as Record<string, ToolHandler> | undefined), [key.action]: handler };
  }
  return parts;
}

/** Why an approved card is not run: it names a tool Relay no longer has (a card put up before M46/07's tool rename). */
const RETIRED = 'not run: Relay no longer has this action, so ask for it again';

/** What a chat's approved cards did when run: the note Lead is told ('' when nothing ran), and the titles of the cards that ran. */
export interface ApprovalsRun {
  readonly note: string;
  readonly ran: readonly string[];
}

/**
 * Runs what chat `sessionId`'s settled approval cards approved, each at most once: a card whose answer is exactly its
 * approve label runs; one cancelled, skipped or answered otherwise is set aside. Each is claimed in `project.db` before
 * anything runs, so a second call, or one after a restart, finds nothing left to run. Given `only`, just the cards those answer messages (item ids) settled are claimed: those
 * the turn's own answers settled, not another card of the same title, so a card approved while Lead was still replying runs with its answer's turn. Answers a note of what ran, for
 * Lead's next prompt, and the cards that ran, whose answers Lead is then not sent; each card's answer says the outcome too.
 */
export async function executeApproval(places: ApprovalPlaces, sessionId: string, only?: ReadonlySet<number>): Promise<ApprovalsRun> {
  const now = places.now ?? Date.now;
  const payloads = new ItemPayloads(places.conn, places.blobs, now);
  const known = actions(places);
  const notes: string[] = [];
  const ran: string[] = [];
  for (const { id } of places.conn.prepare(UNCLAIMED).all(sessionId) as { id: number }[]) {
    const approved = claim(payloads, id, now(), only);
    if (!approved) continue;
    const action = Object.hasOwn(known, keyOf(approved)) ? known[keyOf(approved)] : undefined;
    const outcome = action ? await runApproved(action, approved, sessionId) : RETIRED;
    const latest = JSON.parse(payloads.read(id) ?? '{}') as Record<string, unknown>;
    payloads.write(id, JSON.stringify({ ...latest, answer: `${approved.approveLabel} — ${outcome}` }));
    notes.push(`${labelOf(approved)}: ${outcome}`);
    ran.push(String(latest.title));
  }
  return { note: notes.length === 0 ? '' : `The owner approved, and Relay ran:\n${notes.map((note) => `- ${note}`).join('\n')}`, ran };
}

/**
 * Claims item `id` when it is a settled approval card not claimed before, answering what it approved (null when the
 * owner's answer was not exactly its approve label). Read and written with nothing between, by the one engine that
 * writes this project.db, so a card is claimed once.
 */
function claim(payloads: ItemPayloads, id: number, at: number, only?: ReadonlySet<number>): PendingApproval | null {
  const card = JSON.parse(payloads.read(id) ?? '{}') as { state?: string; answer?: unknown; answeredBy?: unknown; approval?: PendingApproval };
  const { approval } = card;
  if (!approval || approval.settledAt !== undefined || (card.state !== 'answered' && card.state !== 'skipped')) return null;
  if (only && !(typeof card.answeredBy === 'number' && only.has(card.answeredBy))) return null;
  const approved = card.state === 'answered' && card.answer === approval.approveLabel;
  // A crash before the result is written must never leave a successful-looking save or replay the click.
  const answer = approved ? claimAnswer(approval) : card.answer;
  payloads.write(id, JSON.stringify({ ...card, answer, approval: { ...approval, settledAt: at } }));
  return approved ? approval : null;
}

function claimAnswer(approval: PendingApproval) {
  if (keyOf(approval) === 'project.save_owners') {
    return 'Save unconfirmed. Check the current modules and ask Lead for a fresh proposal if needed.';
  }
  return 'Action unconfirmed. Check the current state before trying again.';
}

/** What running an approved action did, or why it failed. */
async function runApproved(action: ApprovalAction, approval: PendingApproval, sessionId: string): Promise<string> {
  try {
    return await action.run(approval.args, sessionId, approval);
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
