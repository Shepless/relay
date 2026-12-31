// Keeps the chats' approval cards true to what they are about: a card still open whose target was settled elsewhere
// (another screen, another chat, a restart while cold) is settled with what became of it, and a chat left with no card
// open stops waiting on the owner. Every open card is found through `items_open_questions` (project.db 018), so a
// reconcile costs O(open cards) however many items the chats hold; nothing is kept in memory but what to look at next.
import { CARD_BINDING_KINDS, type CardBinding, type ReleaseOutcome } from '@relay-v3/contract';
import { ItemPayloads, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { currentDecision } from '../pipeline/runner';
import { parkedGate, type ParkedGate } from '../pipeline/parked-gate';
import { projectFileLocation } from '../tools/records';
import { OPEN_QUESTION } from './chat-queue';

type CardBindingKind = CardBinding['kind'];

type Change = { readonly table: string; readonly entityId: string | number };

/** What the host last pushed that cards are checked against: null until it has sent each. */
interface HostTargets {
  readonly workflows: readonly { readonly id: string; readonly slug: string }[] | null;
}

interface CardReconcilerOptions {
  readonly conn: SqlConnection;
  readonly bus: { onChange(listener: (change: Change) => void): () => void };
  readonly blobs: BlobStore;
  readonly targets: () => HostTargets;
  /** The project's `records/`, where a file card's files are looked for; without it no file card is ever settled. */
  readonly recordsDir?: string;
  readonly now: () => number;
}

// The inline summary of a blob-backed approval retains gate.revision. Keep the whole
// wait identity there so Inbox can match even a card with a long feedback note.
export interface WaitGate {
  readonly revision: {
    readonly generation: number;
    readonly hold?: { runId: string | null; code: string; since: number };
    readonly playbook?: ParkedGate;
  };
}

const HOLD = `SELECT s.wait_generation AS generation, p.run_id AS runId, s.hold_code AS code, s.hold_since AS since
  FROM slices AS s LEFT JOIN pipeline_runtime AS p ON p.slice_id = s.id WHERE s.id = ? AND s.hold_code IS NOT NULL`;

export function holdGate(conn: SqlConnection, id: string): WaitGate | undefined {
  const row = conn.prepare(HOLD).get(id) as { generation: number; runId: string | null; code: string; since: number } | undefined;
  if (!row) return undefined;
  const { generation, ...hold } = row;
  return { revision: { generation, hold } };
}

export function playbookGate(conn: SqlConnection, id: string, generation: number): WaitGate | undefined {
  const parked = parkedGate(conn, id);
  if (!parked) return undefined;
  const { gateStep, revision } = parked;
  return { revision: { generation, playbook: { gateStep, revision } } };
}

export function sameWait(expected: WaitGate | undefined, live: WaitGate | undefined): boolean {
  return live !== undefined && isDeepStrictEqual(expected, live);
}

/** What an approval card keeps beside its question (`PendingApproval` in `approval-tools.ts`), as far as reconciling reads it. */
interface Approval {
  readonly tool?: unknown;
  readonly action?: unknown;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly settledAt?: unknown;
  readonly bindings?: unknown;
  readonly releaseId?: unknown;
  readonly targetWorkflowId?: unknown;
  readonly gate?: WaitGate;
  readonly retries?: MilestoneRetries;
}

/** An open approval card bound to targets of one kind, as its reconciler is given it. */
interface OpenCard {
  readonly id: number;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly approval: Approval;
  readonly key: string;
  readonly kind: CardBindingKind;
  readonly ids: readonly string[];
  readonly payload: Payload;
}

/** What became of a card's target: the settled card's answer, with the code a release card is read by. */
type Settlement = string | { readonly answer: string; readonly releaseOutcome: ReleaseOutcome };

/** Whether a card's target still stands (null), or what became of it. */
type ReconcileFn = (card: OpenCard, places: Places) => Settlement | null;
type Places = Pick<CardReconcilerOptions, 'conn' | 'targets' | 'recordsDir'>;

/** Every open question, inline or held in `blobs/`: spelled as migration 018's predicate so it seeks `items_open_questions`. */
const OPEN = `SELECT i.id, i.session_id AS sessionId, i.created_at AS createdAt, i.payload_json AS payload, b.hash AS hash
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE ${OPEN_QUESTION}`;
const OPEN_IN = `${OPEN} AND i.session_id = ?`;
const TO_IDLE = "UPDATE sessions SET state = 'idle', updated_at = ? WHERE id = ? AND state = 'needs_user'";
const MILESTONE = 'SELECT 1 AS yes FROM milestones WHERE id = ?';
const RELEASE_COLUMNS = 'SELECT id, state, wait_generation AS generation, version, released_at AS releasedAt, CASE WHEN json_valid(data_json) THEN data_json END AS data FROM releases';
const RELEASES = `${RELEASE_COLUMNS} WHERE milestone_id = ? ORDER BY created_at DESC`;
const RELEASE = `${RELEASE_COLUMNS} WHERE id = ?`;
const SLICE = 'SELECT state, hold_code AS code, EXISTS (SELECT 1 FROM runs WHERE slice_id = s.id) AS hasRun FROM slices AS s WHERE id = ?';
const HELD_SLICES = `SELECT id, wait_generation AS generation FROM slices
  WHERE milestone_id = ? AND hold_code IS NOT NULL AND hold_code <> 'waiting_owner' ORDER BY id`;
const HELD_RELEASE = `SELECT id, wait_generation AS generation FROM releases
  WHERE milestone_id = ? AND released_at IS NULL AND state = 'held'`;

type RetryTarget = { id: string; generation: number };
export interface MilestoneRetries {
  readonly slices: readonly RetryTarget[];
  readonly release: RetryTarget | null;
}

export function retryableSlices(conn: SqlConnection, id: string): RetryTarget[] {
  return (conn.prepare(HELD_SLICES).all(id) as RetryTarget[]).map(({ id, generation }) => ({ id, generation }));
}

/** The exact failures a milestone retry answers; none held yet is a snapshot too, so a later failure still makes its card stale. */
export function milestoneRetries(conn: SqlConnection, id: string): MilestoneRetries {
  const release = conn.prepare(HELD_RELEASE).get(id) as RetryTarget | undefined;
  return { slices: retryableSlices(conn, id), release: release ? { ...release } : null };
}

const CHATS = 'SELECT count(*) AS n FROM sessions WHERE id IN (SELECT value FROM json_each(?))';

/** Which tables' changes can settle which cards; any other table (items, turns, dispatches…) is never looked at. */
const TRIGGERS: Readonly<Record<string, (id: string) => readonly (readonly [CardBindingKind, string])[]>> = {
  releases: () => [['release', '*'], ['milestone', '*']],
  slices: (id) => [['slice', id], ['milestone', '*']],
  runs: (id) => [['slice', '*'], ['milestone', '*'], ['playbook', id]],
  milestones: (id) => [['milestone', id], ['release', id]],
  sessions: (id) => [['chat', id]],
};

/** The tools whose approval cards were put up before they were retired, with the answer each is settled with; any still open is settled, never run. */
const RETIRED_TOOLS: Readonly<Record<string, string>> = {
  agent: 'Standalone agents were retired',
  knowledge: 'Knowledge packs were retired',
};

const GATE_DECISIONS = new Set(['approve', 'request_changes']);

interface ReleaseRow {
  readonly generation: number;
  readonly id: string;
  readonly state: string;
  readonly version: string | null;
  readonly releasedAt: number | null;
  readonly data: string | null;
}

/** What became of a card's milestone release still open: still to decide (null) unless it is publishing, failed or put off. */
function openOutcome(open: ReleaseRow, approval: Approval): Settlement | null {
  if (open.id !== approval.releaseId) return DISMISSED;
  const data = JSON.parse(open.data ?? '{}') as { notYet?: unknown; notYetNote?: unknown };
  if (open.state === 'running') return { answer: 'Releasing', releaseOutcome: 'releasing' };
  if (open.state === 'held') return { answer: 'Release failed', releaseOutcome: 'failed' };
  if (open.state !== 'awaiting_gate' || !sameWait(approval.gate, { revision: { generation: open.generation } })) return DISMISSED;
  if (data.notYet !== true) return null;
  const answer = typeof data.notYetNote === 'string' && data.notYetNote !== '' ? `Held back: ${data.notYetNote}` : 'Held back';
  return { answer, releaseOutcome: 'held_back' };
}

const shippedOutcome = (row: ReleaseRow): Settlement => ({ answer: row.version ? `Released ${row.version}` : 'Released', releaseOutcome: 'released' });
const DISMISSED: Settlement = { answer: 'Dismissed', releaseOutcome: 'dismissed' };

/** A card bound to its release by the release's own id: gone once dismissed or aborted. */
function boundRelease(releaseId: string, approval: Approval, { conn }: Places): Settlement | null {
  const row = conn.prepare(RELEASE).get(releaseId) as unknown as ReleaseRow | undefined;
  if (!row) return DISMISSED;
  return row.releasedAt === null ? openOutcome(row, approval) : shippedOutcome(row);
}

/** A release card binds to its release by that release's id; one put up earlier binds by its milestone's id. */
function release(card: OpenCard, places: Places): Settlement | null {
  const [id = ''] = card.ids;
  if (id === card.approval.releaseId) return boundRelease(id, card.approval, places);
  const { conn } = places;
  if (!conn.prepare(MILESTONE).get(id)) return { answer: 'Milestone removed', releaseOutcome: 'milestone_removed' };
  const rows = conn.prepare(RELEASES).all(id) as unknown as ReleaseRow[];
  const open = rows.find((row) => row.releasedAt === null);
  if (open) return openOutcome(open, card.approval);
  const shipped = rows.find((row) => row.releasedAt !== null && (row.releasedAt >= card.createdAt || row.id === card.approval.releaseId));
  // With no release open and none shipped, nothing is left to approve: a card stranded without one is cleared too.
  return shipped ? shippedOutcome(shipped) : DISMISSED;
}

function slice(card: OpenCard, { conn }: Places): string | null {
  const [id = ''] = card.ids;
  const row = conn.prepare(SLICE).get(id) as { state: string; code: string | null; hasRun: number } | undefined;
  const removing = card.key === 'slice.remove';
  if (!row) return removing ? 'Already removed' : 'Slice removed';
  if (removing) return row.state !== 'planned' || row.hasRun === 1 ? 'Slice is no longer removable' : null;
  const decision = card.approval.args?.['decision'];
  const gate = GATE_DECISIONS.has(String(decision));
  if (gate === (row.code === 'waiting_owner') && sameWait(card.approval.gate, holdGate(conn, id))) {
    return pendingSliceDecision(conn, id, decision);
  }
  return gate ? 'Gate already resolved' : 'Failure already settled';
}

function pendingSliceDecision(conn: SqlConnection, id: string, decision: unknown): string | null {
  return decision === 'allow' && currentDecision(conn, id).awaitingSignOff ? 'Open the slice to approve checks' : null;
}

function milestone(card: OpenCard, { conn }: Places): string | null {
  const id = card.ids[0] ?? '';
  const removing = card.key === 'milestone.remove';
  if (!conn.prepare(MILESTONE).get(id)) return removing ? 'Already removed' : 'Milestone removed';
  if (!removing) {
    const live = milestoneRetries(conn, id);
    if (isDeepStrictEqual(card.approval.retries, live)) return null;
    return live.slices.length === 0 && live.release === null ? 'Failures already settled' : 'Milestone failures changed';
  }
  try {
    new RoadmapStore(conn).removableSlices(id); // the one rule a removal is held to
    return null;
  } catch {
    return 'Milestone is no longer removable'; // its slices moved past planned or ran, or it has a release
  }
}

function chat(card: OpenCard, { conn }: Places): string | null {
  return (conn.prepare(CHATS).get(JSON.stringify(card.ids)) as { n: number }).n === 0 ? 'Already deleted' : null;
}

function workflow(card: OpenCard, { targets }: Places): string | null {
  const { workflows } = targets();
  if (workflows === null) return null;
  const target = card.approval.targetWorkflowId;
  const there = typeof target === 'string'
    ? workflows.some((each) => each.id === target)
    : workflows.some((each) => each.slug === card.ids[0]);
  return there ? null : 'Already removed';
}

/** A card asking to delete files stands while any of them is still there. */
function file(card: OpenCard, { recordsDir }: Places): string | null {
  if (recordsDir === undefined) return null;
  const there = card.ids.some((path) => {
    const location = projectFileLocation(recordsDir, path);
    return location !== undefined && lstatSync(location.file, { throwIfNoEntry: false }) !== undefined;
  });
  return there ? null : 'Already deleted';
}

const PLAYBOOK = 'SELECT state, wait_generation AS generation, ended_at AS endedAt FROM runs WHERE id = ?';

/** A playbook gate card stands only while its run is still parked at the gate (and revision) it was put up for; any other change of the run settled it. */
function playbook({ ids, approval }: OpenCard, { conn }: Places): string | null {
  const runId = ids[0] ?? '';
  const run = conn.prepare(PLAYBOOK).get(runId) as { state: string; generation: number; endedAt: number | null } | undefined;
  if (!run) return 'Playbook removed';
  if (run.endedAt === null) {
    if (run.state !== 'awaiting_gate' || !approval.gate?.revision?.playbook) return 'Gate already resolved';
    return sameWait(approval.gate, playbookGate(conn, runId, run.generation)) ? null : 'Gate already resolved';
  }
  return run.state === 'stopped' ? 'Playbook stopped' : 'Playbook ended';
}

/** One check per kind of target a card binds to: adding a kind is adding its check here. */
const RECONCILERS: Readonly<Record<CardBindingKind, ReconcileFn>> = {
  release, slice, milestone, chat, workflow, playbook, file,
};

const strings = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).filter((each): each is string => typeof each === 'string' && each !== '');

/** How a card put up before its targets were kept on it (M51) binds, from what it would run: `tool.action` → kind and the argument naming the targets. */
const LEGACY: Readonly<Record<string, readonly [CardBindingKind, string]>> = {
  'milestone.release': ['release', 'milestoneId'],
  'slice.remove': ['slice', 'sliceId'],
  'milestone.remove': ['milestone', 'milestoneId'],
  'chat.delete': ['chat', 'chatIds'],
  'workflow.remove': ['workflow', 'slug'],
};

/** The targets card `approval` binds to: those kept on it, else those its arguments name; none for a card about none. */
function bindingsOf(key: string, approval: Approval): CardBinding[] {
  if (Array.isArray(approval.bindings)) {
    return (approval.bindings as unknown[]).filter((each): each is CardBinding => {
      const binding = each as Partial<CardBinding> | null;
      return typeof binding?.id === 'string' && (CARD_BINDING_KINDS as readonly unknown[]).includes(binding.kind);
    });
  }
  const args = approval.args ?? {};
  if (key === 'slice_run.settle') {
    return args['milestoneId'] !== undefined
      ? strings(args['milestoneId']).map((id) => ({ kind: 'milestone', id }))
      : strings(args['sliceId']).map((id) => ({ kind: 'slice', id }));
  }
  const legacy = LEGACY[key];
  return legacy ? strings(args[legacy[1]]).map((id) => ({ kind: legacy[0], id })) : [];
}

/** Targets to look at next: by kind, every id (`'*'`) or those named. */
type Dirty = Map<CardBindingKind, Set<string>>;

/** Whether `dirty` asks for a look at any of `bindings` (all of `kind`). */
function touched(dirty: Dirty, kind: CardBindingKind, bindings: readonly CardBinding[]): boolean {
  const looked = dirty.get(kind);
  return looked !== undefined && (looked.has('*') || bindings.some((binding) => looked.has(binding.id)));
}

export class CardReconciler {
  private dirty: Dirty = new Map();
  private booked = false;
  private closed = false;
  private readonly payloads: ItemPayloads;
  private readonly stop: () => void;

  constructor(private readonly options: CardReconcilerOptions) {
    this.payloads = new ItemPayloads(options.conn, options.blobs, options.now);
    this.stop = options.bus.onChange(({ table, entityId }) => {
      for (const [kind, id] of TRIGGERS[table]?.(String(entityId)) ?? []) this.note(kind, id);
    });
  }

  /** Books a look at cards bound to `kind` target `id` (every one for `'*'`), with whatever else this tick noted. */
  note(kind: CardBindingKind, id: string): void {
    if (this.closed) return;
    const ids = this.dirty.get(kind) ?? new Set<string>();
    ids.add(id);
    this.dirty.set(kind, ids);
    if (this.booked) return;
    this.booked = true;
    queueMicrotask(() => this.flush());
  }

  /** Books a look at every open card: what changed while the engine was cold. */
  reconcileAll(): void {
    for (const kind of CARD_BINDING_KINDS) this.note(kind, '*');
  }

  /** Stops listening; a look already booked does nothing. */
  close(): void {
    this.closed = true;
    this.stop();
    this.dirty.clear();
  }

  private flush(): void {
    const dirty = this.dirty;
    this.dirty = new Map();
    this.booked = false;
    if (this.closed || !this.options.conn.db.isOpen) return;
    try {
      this.settleStale(dirty);
    } catch (error) {
      console.error('relay-engine: reconciling chat cards:', error); // a failed look costs only this tick: the next change looks again
    }
  }

  /** Settles every open card `dirty` touches whose target no longer stands, then stops each of their chats waiting when none is left open. */
  private settleStale(dirty: Dirty): void {
    const { conn } = this.options;
    const chats = new Set<string>();
    for (const row of conn.prepare(OPEN).all() as unknown as OpenRow[]) {
      const open = this.openApproval(row);
      if (!open) continue;
      const tool = String(open.approval.tool);
      const retired = Object.hasOwn(RETIRED_TOOLS, tool) ? RETIRED_TOOLS[tool] : undefined;
      if (retired !== undefined) {
        this.settle({ id: row.id, ...open }, retired);
        chats.add(row.sessionId);
        continue;
      }
      const card = this.cardOf(row, open, dirty);
      if (!card) continue;
      const outcome = RECONCILERS[card.kind](card, this.options);
      if (outcome === null) continue;
      this.settle(card, outcome);
      chats.add(card.sessionId);
    }
    for (const sessionId of chats) this.stopWaiting(sessionId);
  }

  /** Row `row`'s payload and approval when it is an open approval card not yet claimed; null for a plain question or a settled card. */
  private openApproval(row: OpenRow): { payload: Payload; approval: Approval } | null {
    const payload = this.payloadOf(row);
    const approval = payload?.approval;
    if (!payload || (payload.state ?? 'open') !== 'open' || !approval || approval.settledAt !== undefined) return null;
    return { payload, approval };
  }

  /** Row `row`, an open approval card, as one `dirty` touches; null when it is bound to nothing or not looked at now. */
  private cardOf(row: OpenRow, { payload, approval }: { payload: Payload; approval: Approval }, dirty: Dirty): OpenCard | null {
    const key = typeof approval.action === 'string' ? `${String(approval.tool)}.${approval.action}` : String(approval.tool);
    const bindings = bindingsOf(key, approval);
    const kind = bindings[0]?.kind;
    if (kind === undefined || !touched(dirty, kind, bindings)) return null; // bound to nothing (a command, a restore), or not looked at now
    const ids = bindings.filter((binding) => binding.kind === kind).map((binding) => binding.id);
    return { id: row.id, sessionId: row.sessionId, createdAt: row.createdAt, approval, key, kind, ids, payload };
  }

  private payloadOf(row: OpenRow): Payload | null {
    const raw = row.hash === null ? row.payload : this.options.blobs.read(row.hash);
    try {
      const parsed: unknown = JSON.parse(raw ?? 'null');
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Payload : null;
    } catch {
      return null; // not JSON: no card to settle
    }
  }

  /**
   * Settles `card` with `outcome`, claimed at once so its approval never runs (`executeApproval` skips a claimed card).
   * Read and written with nothing between, so an answer cannot land in the gap.
   */
  private settle({ id, payload, approval }: Pick<OpenCard, 'id' | 'payload' | 'approval'>, outcome: Settlement): void {
    const became = typeof outcome === 'string' ? { answer: outcome } : outcome;
    this.payloads.write(id, JSON.stringify({ ...payload, state: 'settled', ...became, approval: { ...approval, settledAt: this.options.now() } }));
  }

  /** Chat `sessionId` stops waiting on the owner once it has no card open; a chat running a turn is left to end it. */
  private stopWaiting(sessionId: string): void {
    const { conn } = this.options;
    const stillOpen = (conn.prepare(OPEN_IN).all(sessionId) as unknown as OpenRow[])
      .some((row) => ((this.payloadOf(row) ?? {}).state ?? 'open') === 'open');
    if (stillOpen) return;
    conn.transaction(() => {
      if (Number(conn.prepare(TO_IDLE).run(this.options.now(), sessionId).changes) > 0) conn.changed('sessions', sessionId);
    });
  }
}

interface OpenRow {
  readonly id: number;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly payload: string | null;
  readonly hash: string | null;
}

type Payload = { readonly state?: unknown; readonly approval?: Approval } & Readonly<Record<string, unknown>>;
