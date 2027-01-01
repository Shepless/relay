import {
  architectureAuditReadInput, architectureAuditWriteInput, AUDIT_PAGE_LIMITS,
  type ArchitectureAuditReadInput as Read, type ArchitectureAuditReadOutput as Reply,
  type ArchitectureAuditWriteInput, type AuditArea, type AuditCitation, type AuditConcern, type AuditEdge,
  type AuditFact, type AuditHead, type AuditIssueDetail, type AuditIssueRow, type AuditLayout, type AuditModule, type AuditProgress,
  type RpcOutput,
} from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { createHash, createHmac } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';

type Data<K extends Read['op']> = Extract<Reply, { op: K }>['data'];
type Ref = Extract<Read, { op: 'entity' }>['ref'];
type Decision = Extract<ArchitectureAuditWriteInput, { op: 'ignore' | 'resolve' | 'reopen' }>;
type Status = AuditIssueRow['status'];
type Entity = AuditModule | AuditEdge | AuditConcern;
type Participant = { moduleId: string; role: 'owner' | 'implementation' | 'caller' | 'candidate'; siteCount: number };
export type RecordInput =
  | { family: 'module'; value: AuditModule }
  // A drawn arrow names its map scope. An underlying reference has none and lists the arrows that group it.
  | { family: 'edge'; value: AuditEdge; scopeId?: string | null; bundleIds?: readonly string[] }
  | { family: 'concern'; value: AuditConcern }
  | { family: 'fact'; value: AuditFact; refs: Ref[] }
  | { family: 'area'; value: AuditArea }
  | { family: 'citation'; value: AuditCitation; factId: string }
  | { family: 'membership'; ref: Ref; relation: Extract<Read, { op: 'links' }>['relation']; value: string | Participant }
  | { family: 'inventory' | 'symbol' | 'reference' | 'range'; id: string; scope: string; value: object };
/** Mechanical facts of one published map, kept with it so a later run never relabels them. */
export type Published = Pick<AuditHead, 'branch' | 'ownersRev' | 'coverage'> & {
  commitSha: string; scannedAt: number; boundaryBreaks: number | null; uncoveredFolders: number | null;
};
export type Finding = {
  issue: AuditIssueDetail; materialDigest: string; expectedRev: number;
  refs: Ref[]; citations: AuditCitation[]; recurrence?: boolean; chunk?: string; stagedTargetCount?: number; stagedCitationCount?: number;
};
type RangeResult = { marker: Marker; answer?: string } & (
  | { outcome: 'issue' | 'clear' | 'uncertain' }
  | { outcome: 'split'; children: { id: string; rank: number; value: object }[] }
);
export type Marker = { runId: string; areaId: string; rangeId: string; digest: string; sessionId: string; attempt: number; deadline: number; remaining: number };
type Saved = {
  id: string; kind: AuditIssueRow['kind']; responsibility: string; anchor: string; materialDigest: string;
  expectedRev: number; run: string; commitSha: string; reopens: boolean;
};
type Draft = {
  request: string; run: string | null; after: string; ready: boolean;
  targets: number; citations: number; witness: string | null;
  rank: number | null; saved: Saved | null;
};
type Control = {
  current: string | null; previous: string | null; staging: string | null; rev: number;
  overlay: string | null; overlayAt: number;
  marker: Marker | null; progress: AuditProgress | null; areaRev: number;
  /** The last run whose review finished, however many later maps were published. */
  completed?: string;
  /** The paid attempt the owner was told about. Only Resume can agree to repeat it. */
  unconfirmed?: Marker | null;
  /** A milestone finished after the active run pinned its commit. */
  followUp?: boolean;
};
type Key = { rank: number; id: string };
const compareKeys = (a: Key, b: Key) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
type Row = Key & { body: string };
type StoredIssue = {
  id: string; kind: AuditIssueRow['kind']; rev: number; verified_sha: string; last_verified_run: string;
  proof: string; decision: Status; reason: string | null; fix_ref: string | null; expires_at: number | null;
};
type Paging = { cursor?: string | undefined; limit?: number | undefined };
function decisionValues(command: Decision) {
  const expiry = command.op === 'ignore' ? Date.parse(command.expiresOn + 'T00:00:00Z') : null;
  const status: Status = command.op === 'ignore' ? 'ignored' : command.op === 'resolve' ? 'resolved' : 'open';
  return { status, expiry, state: status === 'resolved' ? 'resolved' : 'available' };
}

const records = 'architecture_run_records';
const root = '@';
const links = '@links';
// A staged issue is listed under the same two totals that the issue table keeps.
const allIssues = 'issues';
const verifiedIn = (run: string) => 'verified:' + run;
// Keeps a finished range within its row. A longer answer is asked again instead of reused.
const answerLimit = 8 * 1024;
const pendingMessage = 'Finish indexing the published chunk first';
const sameAttempt = (a: Marker, b: Marker) => a.runId === b.runId && a.areaId === b.areaId &&
  a.rangeId === b.rangeId && a.digest === b.digest && a.attempt === b.attempt && a.sessionId === b.sessionId;

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const draftKey = (change: Decision | Finding, state: Control) => hash([change, 'issue' in change ? state.marker : null]);
function checkDraftEvidence(draft: Draft, finding: Finding) {
  if (draft.targets !== (finding.stagedTargetCount ?? 0) || draft.citations !== (finding.stagedCitationCount ?? 0))
    throw new Error('inventory_incomplete');
  if (!draft.targets || !draft.witness) throw new Error('insufficient_evidence');
}

const targetOf = (ref: Ref) => ref.type + ':' + ref.id;
const targetFilter = (status: Status, prefix = '') => status === 'resolved' ? prefix + "state='resolved'"
  : prefix + "state='available' AND " + prefix + "rank"  + (status === 'open' ? '<=?' : '>?');
const checkSize = (data: unknown, rows: number) => {
  if (rows > 256 || Buffer.byteLength(JSON.stringify(data)) > 512 * 1024) throw new Error('Split the audit batch');
};
const scopeKey = (...parts: unknown[]) => hash(parts);
// Keyed by what it points to, so a repeated target cannot fill another target's slot.
const relationKey = (value: string | Participant) =>
  typeof value === 'string' ? scopeKey(value) : scopeKey(value.moduleId, value.role);
function collectRelations(batch: readonly RecordInput[], layers: Record<string, number>) {
  const endpoints: [string, string][] = [];
  const checks: [string, string, string, string, string][] = [];
  let missing = 0;
  const module = (id: string | null | undefined) => { if (id) endpoints.push(['module', id]); };
  function addModule(m: AuditModule) {
    layers[m.layerId] = (layers[m.layerId] ?? 0) + 1;
    missing += m.paths.total + m.ownerIds.total + m.childCount;
    if (m.parentId) {
      if (m.parentId === m.id) throw new Error('stale_entity');
      checks.push(['module', m.parentId, '$.childCount', 'membership', scopeKey('module', m.parentId, null)]);
    }
  }

  function addMembership(item: Extract<RecordInput, { family: 'membership' }>) {
    const { ref, relation, value } = item;
    const source = relation === 'paths' || relation === 'ownerIds' ? 'module' : 'concern';
    if (ref.type !== source || (relation === 'participants') !== (typeof value !== 'string')) throw new Error('stale_entity');
    if (typeof value !== 'string') {
      endpoints.push(['concern', ref.id], ['module', value.moduleId]);
    } else {
      if (source === 'concern') endpoints.push([relation === 'edgeIds' ? 'edge' : 'module', value]);
      checks.push([source, ref.id, '$.' + relation + '.total', 'membership', scopeKey(targetOf(ref), relation)]);
    }
  }

  for (const item of batch) {
    switch (item.family) {
      case 'module':
        addModule(item.value);
        break;
      case 'edge': {
        const e = item.value;
        module(e.fromId); module(e.toId); module(e.actualTargetId); module(item.scopeId);
        if (e.kind === 'bundle') missing += e.memberCount;
        for (const bundle of item.bundleIds ?? []) checks.push(['edge', bundle, '$.memberCount', 'membership',
          edgeKey(undefined, undefined, undefined, undefined, undefined, bundle)]);
        break;
      }
      case 'concern':
        missing += item.value.ownerModuleIds.total + item.value.moduleIds.total + item.value.edgeIds.total;
        break;
      case 'fact':
        for (const ref of item.refs) endpoints.push([ref.type, ref.id]);
        module(item.value.fromId); module(item.value.toId); module(item.value.ownerModuleId); module(item.value.actualTargetId);
        missing += item.value.where.total;
        break;
      case 'citation':
        checks.push(['fact', item.factId, '$.where.total', 'citation', 'fact:' + item.factId]);
        break;
      case 'membership':
        addMembership(item);
        break;
    }
  }
  return { endpoints, checks, missing };
}

const emptySummary: Data<'summary'> = {
  moduleCount: 0, edgeCount: 0, concernCount: 0, rootId: null,
  layers: (['interface', 'core', 'data', 'external', 'unknown'] as const).map((id, order) => ({
    id, order, moduleCount: 0,
    label: ['UI / Interface', 'Logic / Core', 'Storage / Data', 'Infrastructure / External', 'Unclassified'][order]!,
  })),
};
const all = '*';
function edgeKey(scope: string | null | undefined, projection?: string, module?: string, direction?: string,
  violation?: string, bundle?: string) {
  // Only direct references belong to a drawn arrow, so asking for them by name changes nothing.
  const kind = bundle && projection === 'direct' ? undefined : projection;
  return scopeKey('edge', scope === undefined ? all : scope, kind, module, direction, violation, bundle);
}

function edgeIndexes(input: Extract<RecordInput, { family: 'edge' }>) {
  const keys = new Set<string>();
  const e = input.value;
  const ends = [[undefined, undefined], [e.fromId, undefined], [e.toId, undefined],
    [e.fromId, 'out'], [e.toId, 'in']] as const;
  const filters: (string | undefined)[] = [undefined];
  if (e.overlay.boundaryBreakCount) filters.push('bypass');
  if (e.overlay.pureViolationCount) filters.push('pure');
  for (const scope of [undefined, input.scopeId])
    for (const projection of [undefined, e.kind === 'bundle' ? 'bundle' : 'direct'])
      for (const [module, direction] of ends)
        for (const violation of filters) keys.add(edgeKey(scope, projection, module, direction, violation));
  for (const bundle of input.bundleIds ?? [])
    for (const violation of filters) keys.add(edgeKey(undefined, undefined, undefined, undefined, violation, bundle));
  return [...keys];
}

// Only the selected index keys are duplicated. The entity body has one home.
function indexes(input: RecordInput): string[] {
  const keys = new Set<string>();
  switch (input.family) {
    case 'module':
      for (const parent of [all, input.value.parentId]) for (const flag of [null, input.value.uncovered])
        keys.add(scopeKey('module', parent, flag));
      break;
    case 'edge': return edgeIndexes(input);
    case 'fact':
      keys.add(scopeKey('fact', input.value.group));
      for (const ref of input.refs) keys.add(scopeKey('fact', input.value.group, targetOf(ref)));
      break;
  }
  return [...keys];
}

function issueRow(row: StoredIssue, current: string | null, asOf: number): AuditIssueRow {
  const expiresAt = row.expires_at;
  return { id: row.id, kind: row.kind, title: JSON.parse(row.proof).title, rev: row.rev,
    commitSha: row.verified_sha, needsRecheck: row.last_verified_run !== current, expiresAt,
    status: expiresAt !== null && expiresAt <= asOf ? 'open' : row.decision };
}

function savedIssue(run: string, finding: Finding, oldDigest: unknown): Saved {
  const { issue: { id, kind, commitSha, details }, materialDigest, expectedRev, recurrence } = finding;
  return { id, kind, commitSha, responsibility: details.responsibility, anchor: details.anchor, materialDigest,
    expectedRev, run, reopens: !!recurrence && oldDigest !== undefined && oldDigest !== materialDigest };
}

function proofBody(issue: AuditIssueDetail, witness: string | null) {
  const { title, problem, howToFix, verify, proposal, details } = issue;
  return JSON.stringify({ witness, title, problem, howToFix, verify, proposal,
    details: { ...details, reason: null, fixRef: null } });
}

// The row that folding will write. Its base cannot change while the chunk is published.
function stagedIssue(old: StoredIssue | undefined, saved: Saved, proof: string): StoredIssue {
  const { decision, reason, fix_ref, expires_at } = old && !saved.reopens ? old
    : { decision: 'open' as const, reason: null, fix_ref: null, expires_at: null };
  return { id: saved.id, kind: saved.kind, rev: saved.expectedRev + (saved.reopens ? 2 : 1), verified_sha: saved.commitSha,
    last_verified_run: saved.run, proof, decision, reason, fix_ref, expires_at };
}

/** One writer per project. Callers supply server time and a stable project-specific cursor key. */
function childrenOf(result: RangeResult) {
  if (result.outcome !== 'split') return [];
  if (result.children.length < 2) throw new Error('inventory_incomplete');
  return result.children;
}

export class AuditStore {
  constructor(private readonly conn: SqlConnection, private readonly projectKey: string) {}

  /** Use inside the coordinator's synchronous writer transaction. */
  withinTransaction() {
    const conn = this.conn;
    return new AuditStore({
      db: conn.db, prepare: sql => conn.prepare(sql), changed: (table, id) => conn.changed(table, id),
      transaction: work => {
        if (!conn.db.isTransaction) throw new Error('Expected an active transaction');
        return work();
      },
    }, this.projectKey);
  }

  private control(): Control {
    const row = this.conn.prepare(`SELECT body FROM ${records} WHERE generation='@' AND family='control' AND scope='' AND id='head'`).get();
    return row ? JSON.parse(String(row.body)) : {
      current: null, previous: null, staging: null, rev: 0, overlay: null, overlayAt: 0, marker: null, progress: null, areaRev: 0,
    };
  }

  private write<T>(mutate: (state: Control) => T): T {
    return this.conn.transaction(() => {
      const state = this.control();
      const result = mutate(state);
      this.conn.prepare(`INSERT INTO ${records} VALUES ('@','control','','head',0,'','ready',?,0,?)
        ON CONFLICT(generation,family,scope,id) DO UPDATE SET revision=excluded.revision,body=excluded.body`)
        .run(state.rev, JSON.stringify(state));
      this.conn.changed(records, 'head');
      return result;
    });
  }

  private stamp(state: Control, asOf: number) {
    const nextExpiry = this.issueKeys(state.overlay, undefined, 'ignored', asOf, { rank: -1, id: '' }, 1)[0]?.rank ?? null;
    const snapshot = hash([this.projectKey, state.current]);
    return { ...state, snapshot, nextExpiry };
  }

  head(asOf: number) {
    return this.conn.transaction(() => {
      const state = this.stamp(this.control(), asOf);
      const issues = this.issueTotal(state.overlay, 'open', asOf);
      const verified = state.current ? this.issueTotal(state.overlay, 'open', asOf, state.current) : 0;
      const row = state.current ? this.conn.prepare(`SELECT body FROM ${records}
        WHERE generation=? AND family='header' AND scope='' AND id='published'`).get(state.current) : undefined;
      const published = row ? JSON.parse(String(row.body)) as Published : null;
      return { ...state, issues, needsRecheck: issues - verified, published };
    });
  }

  settings() {
    const row = this.conn.prepare(`SELECT architecture_enabled AS enabled, architecture_auto_refresh AS automatic,
      coalesce(architecture_schedule_updated_at,0) AS rev, architecture_schedule_json AS notice
      FROM project_settings WHERE id=1`).get()!;
    return { enabled: !!row.enabled, afterMilestone: !!row.automatic, configRev: Number(row.rev),
      upgradeNotice: row.notice ? JSON.parse(String(row.notice)) as string : null };
  }

  configure(command: Extract<ArchitectureAuditWriteInput, { op: 'configure' }>, asOf: number) {
    architectureAuditWriteInput.parse(command);
    return this.conn.transaction(() => {
      const row = this.conn.prepare(`UPDATE project_settings SET architecture_enabled=?, architecture_auto_refresh=?,
        architecture_schedule_json=NULL, architecture_schedule_updated_at=max(?,coalesce(architecture_schedule_updated_at,0)+1)
        WHERE id=1 AND coalesce(architecture_schedule_updated_at,0)=? RETURNING architecture_schedule_updated_at AS rev`)
        .get(Number(command.enabled), Number(command.afterMilestone), asOf, command.expectedRev);
      if (!row) throw new Error('stale_config');
      this.conn.changed('project_settings', 1);
      return Number(row.rev);
    });
  }

  private openHeader(run: string, inputDigest: string) {
    this.conn.prepare(`INSERT INTO ${records} VALUES (?,'header','','input',0,'','ready',0,0,?)`)
      .run(run, JSON.stringify({ inputDigest, layers: {}, missing: 0, moduleCount: 0, edgeCount: 0, concernCount: 0 }));
  }

  begin(run: string, inputDigest: string) {
    this.write(state => {
      if (state.staging || !run.trim() || run.includes('\0') || run.startsWith(root) || run.length > 64 ||
        this.conn.prepare(`SELECT 1 FROM ${records} WHERE generation=? LIMIT 1`).get(run)) throw new Error('stale_run');
      this.openHeader(run, inputDigest);
      state.staging = run;
      state.areaRev++;
    });
  }

  /** Empty an unpublished run one page at a time, so an interrupted scan starts again under the same ID. */
  restart(run: string, inputDigest: string): boolean {
    return this.write(state => {
      if (state.staging !== run) throw new Error('stale_run');
      const { changes } = this.conn.prepare(`DELETE FROM ${records} WHERE rowid IN
        (SELECT rowid FROM ${records} WHERE generation=? LIMIT 128)`).run(run);
      if (Number(changes) === 128) return false;
      this.openHeader(run, inputDigest);
      state.areaRev++;
      return true;
    });
  }

  /** Stage any number of records in bounded writes, yielding between them. Returns the rank the next records continue from. */
  async stageAll(run: string, items: Iterable<RecordInput>, signal: AbortSignal, rank = 0) {
    let batch: RecordInput[] = [];
    let rows = 0;
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      signal.throwIfAborted();
      this.stage(run, batch, rank);
      rank += batch.length;
      batch = [];
      rows = bytes = 0;
      await yieldTurn();
    };
    for (const item of items) {
      const cost = 2 * (1 + indexes(item).length) + (item.family === 'edge' ? 2 : item.family === 'area' ? 1 : 0);
      const size = Buffer.byteLength(JSON.stringify(item));
      if (rows + cost > 254 || bytes + size > 256 * 1024) await flush();
      batch.push(item);
      rows += cost;
      bytes += size;
    }
    await flush();
    return rank;
  }

  stage(run: string, batch: readonly RecordInput[], startRank = 0) {
    checkSize(batch, batch.length);
    const prepared = batch.map((item, i) => {
      const family = item.family;
      const id = item.family === 'membership' ? relationKey(item.value) : 'id' in item ? item.id : item.value.id;
      const scope = 'scope' in item ? item.scope : family === 'citation' ? 'fact:' + item.factId
        : family === 'membership' ? scopeKey(targetOf(item.ref), item.relation) : '';
      const state = family === 'area' ? item.value.state : family === 'range' ? 'pending' : 'ready';
      const rank = family === 'module' ? item.value.order : startRank + i;
      const value = family === 'membership' ? { value: item.value } : item.value;
      return { family, id, scope, state, rank, value, keys: indexes(item) };
    });
    this.write(state => {
      if (state.staging !== run) throw new Error('stale_run');
      const header = this.body(run, 'header', 'input');
      const rows = [];
      for (const item of prepared) {
        const { family, scope, id, rank, value } = item;
        rows.push([family, scope, id, rank, item.state, value]);
        for (const key of item.keys) rows.push(['membership', key, id, rank, 'ready', {}]);
        if (family === 'area') state.areaRev++;
        // A drawn arrow repeats references that are already counted.
        const drawn = family === 'edge' && 'kind' in value && value.kind === 'bundle';
        if ((family === 'edge' && !drawn) || family === 'module' || family === 'concern') header[`${family}Count`]++;
      }
      checkSize(rows, 2 * rows.length + 2 + batch.reduce((n, item) =>
        n + (item.family === 'edge' ? 2 : item.family === 'area' ? 1 : 0), 0));
      this.conn.prepare(`INSERT INTO ${records} SELECT ?,value->>0,value->>1,value->>2,value->>3,
        value->>1,value->>4,0,0,value->5 FROM json_each(?)`).run(run, JSON.stringify(rows));
      const ports = batch.flatMap(item => {
        if (item.family !== 'edge') return [];
        const { fromId, toId, overlay } = item.value;
        return [edgeKey(item.scopeId, undefined, fromId, 'out'), edgeKey(item.scopeId, undefined, toId, 'in')]
          .map(key => [key, overlay.boundaryBreakCount, overlay.pureViolationCount]);
      });
      if (ports.length) this.addPorts(run, ports);
      header.missing += this.validateRelations(run, batch, header.layers);
      this.conn.prepare(`UPDATE ${records} SET body=? WHERE generation=? AND family='header' AND scope='' AND id='input'`)
        .run(JSON.stringify(header), run);
    });
  }

  // Parents and subjects precede their relations (or share their batch).
  // Every declared slot must be filled, and no scope may overfill to mask a gap elsewhere.
  private validateRelations(run: string, batch: readonly RecordInput[], layers: Record<string, number>) {
    const { endpoints, checks, missing } = collectRelations(batch, layers);
    if (this.conn.prepare(`SELECT 1 FROM json_each(?) e LEFT JOIN ${records} r
      ON r.generation=? AND r.family=e.value->>0 AND r.scope='' AND r.id=e.value->>1
      WHERE r.id IS NULL LIMIT 1`).get(JSON.stringify(endpoints), run)) throw new Error('stale_entity');
    if (this.conn.prepare(`SELECT 1 FROM json_each(?) e LEFT JOIN ${records} r
      ON r.generation=? AND r.family=e.value->>0 AND r.scope='' AND r.id=e.value->>1
      LEFT JOIN ${records} c ON c.generation=? AND c.family='control' AND c.scope=e.value->>4 AND c.id=e.value->>3
      WHERE c.revision IS NULL OR c.revision>coalesce(json_extract(r.body,e.value->>2),-1) LIMIT 1`)
      .get(JSON.stringify(checks), run, run)) throw new Error('inventory_incomplete');
    return missing - checks.length;
  }

  private addPorts(run: string, ports: (string | number | null)[][]) {
    this.conn.prepare(`INSERT INTO ${records}
      SELECT ?,'control',value->>0,'port',0,value->>0,'ready',1,0,
        json_object('breaks',value->>1,'pure',value->>2) FROM json_each(?) WHERE true
      ON CONFLICT(generation,family,scope,id) DO UPDATE SET revision=revision+1,
        body=json_object('breaks',(body->>'breaks')+(excluded.body->>'breaks'),
          'pure',(body->>'pure')+(excluded.body->>'pure'))`).run(run, JSON.stringify(ports));
  }

  publish(run: string, inputDigest: string, summary: Data<'summary'>, facts?: Published) {
    this.write(state => {
      if (state.staging !== run) throw new Error('stale_run');
      const header = this.body(run, 'header', 'input');
      if (header.inputDigest !== inputDigest) throw new Error('stale_run');
      if (header.missing !== 0 || summary.layers.some(layer => (header.layers[layer.id] ?? 0) !== layer.moduleCount))
        throw new Error('inventory_incomplete');
      if (summary.rootId) this.body(run, 'module', summary.rootId);
      for (const key of ['moduleCount','edgeCount','concernCount'] as const) {
        if (header[key] !== summary[key]) throw new Error('inventory_incomplete');
      }
      this.conn.prepare(`INSERT INTO ${records} VALUES (?,'header','','summary',0,'','ready',0,0,?)`)
        .run(run, JSON.stringify(summary));
      if (facts) this.conn.prepare(`INSERT INTO ${records} VALUES (?,'header','','published',0,'','ready',0,0,?)`)
        .run(run, JSON.stringify(facts));
      state.previous = state.current;
      state.current = run;
      state.staging = null;
      state.rev++;
    });
  }

  private body(run: string, family: string, id: string) {
    const row = this.conn.prepare(`SELECT body FROM ${records} WHERE generation=? AND family=? AND scope='' AND id=?`)
      .get(run, family, id);
    if (!row) throw new Error('stale_entity');
    return JSON.parse(String(row.body));
  }

  discard(run: string) {
    this.write(state => {
      if (state.staging !== run) throw new Error('stale_run');
      state.staging = null;
      if (state.progress?.runId === run) state.progress = null;
    });
  }

  staged(run: string, family: 'inventory' | 'reference' | 'symbol' | 'range', scope: string, options: Paging = {}) {
    return this.conn.transaction(() => {
      const state = this.control();
      if (![state.staging, state.current, state.previous].includes(run)) throw new Error('stale_run');
      return this.recordPage(run, family, scope, options, [], rows =>
        rows.map(row => ({ id: row.id, rank: row.rank, value: JSON.parse(row.body) as object })));
    });
  }

  prune(run: string) {
    return this.conn.transaction(() => {
      const state = this.control();
      if (this.kept(state).includes(run))
        throw new Error('stale_run');
      const deleted = this.conn.prepare(`DELETE FROM ${records} WHERE rowid IN
        (SELECT rowid FROM ${records} WHERE generation=? ORDER BY family DESC LIMIT 32)`).run(run).changes;
      // A partially reclaimed chunk must never be resumed or activated.
      if (run.startsWith('@links:') && deleted === 32) this.conn.prepare(`INSERT INTO ${records}
        VALUES (?,'control','','retired',0,'','blocked',0,0,'{}')
        ON CONFLICT(generation,family,scope,id) DO NOTHING`).run(run);
      return deleted;
    });
  }

  private kept(state: Control) {
    return [root, links, state.overlay, state.current, state.previous, state.staging, state.marker?.runId, state.progress?.runId];
  }

  /** The next run or link page that nothing points to. Seeks from key to key without reading their rows. */
  stale(): string | null {
    return this.conn.transaction(() => {
      const keep = this.kept(this.control());
      const next = this.conn.prepare(`SELECT generation FROM ${records} WHERE generation>? ORDER BY generation LIMIT 1`);
      for (let run = next.get('')?.generation; typeof run === 'string'; run = next.get(run)?.generation) {
        if (!keep.includes(run)) return run;
      }
      return null;
    });
  }

  /** What the coordinator needs to continue, stop or replace a run. */
  run() {
    const { current, staging, progress, marker, completed = null, unconfirmed = null, followUp = false } = this.control();
    return { current, staging, progress, marker, completed, unconfirmed, followUp };
  }

  /** Change the run on record while its paid turn may still be open. */
  amend(runId: string, patch: Partial<AuditProgress>): AuditProgress {
    return this.write(state => {
      if (state.progress?.runId !== runId) throw new Error('stale_run');
      state.progress = { ...state.progress, ...patch };
      if (state.progress.state === 'complete') state.completed = runId;
      return state.progress;
    });
  }

  /** Remember that the target moved after the active run pinned it, or that a run has picked that up. */
  setFollowUp(followUp: boolean) {
    this.write(state => { state.followUp = followUp; });
  }

  /** Close the interrupted attempt and keep it as the one the owner must agree to repeat. */
  settleAttempt() {
    const { marker } = this.control();
    if (!marker) return null;
    this.interrupt(marker);
    this.setUnconfirmed(marker);
    return marker;
  }

  setUnconfirmed(marker: Marker | null) {
    this.write(state => { state.unconfirmed = marker; });
  }

  /** The distinct results of an area's checked ranges. */
  outcomes(run: string, areaId: string): string[] {
    return this.conn.prepare(`SELECT DISTINCT body->>'outcome' AS outcome FROM ${records}
      WHERE generation=? AND family='range' AND target=? AND state='done'`).all(run, areaId).map(row => String(row.outcome));
  }

  /** A published concern or arrow as stored, without its badges. */
  concern(run: string, id: string) { return this.body(run, 'concern', id) as AuditConcern; }
  edge(run: string, id: string) { return this.body(run, 'edge', id) as AuditEdge; }

  /** The first unfinished evidence range in plan order. An interrupted range comes before later ones. */
  nextRange(run: string) {
    const first = (family: 'area' | 'range', target: string, state: 'pending' | 'blocked') => this.conn.prepare(`SELECT rank,id,revision,body
      FROM ${records} WHERE generation=? AND family=? AND target=? AND state=? ORDER BY rank,id LIMIT 1`)
      .get(run, family, target, state) as (Row & { revision: number }) | undefined;
    const parent = first('area', '', 'pending');
    if (!parent) return null;
    const range = first('range', parent.id, 'blocked') ?? first('range', parent.id, 'pending');
    if (!range) throw new Error('inventory_incomplete');
    return { area: JSON.parse(parent.body) as AuditArea, id: range.id, rank: range.rank, attempt: range.revision,
      value: JSON.parse(range.body) as { marker?: Marker } & Record<string, unknown> };
  }

  /** The accepted answer to this exact input in the previous publication, if it was short enough to keep. */
  reusableAnswer(areaId: string, rangeId: string, digest: string): string | null {
    const { previous } = this.control();
    const row = previous && this.conn.prepare(`SELECT body->>'answer' AS answer FROM ${records} WHERE generation=? AND family='range'
      AND scope=? AND id=? AND state='done' AND body->>'$.marker.digest'=?`).get(previous, areaId, rangeId, digest);
    return row && typeof row.answer === 'string' ? row.answer : null;
  }

  /** What saving a verified finding must respect. Fold any published chunk first. */
  savedIssues(ids: readonly string[]) {
    return this.conn.prepare(`SELECT id,rev,responsibility,material_digest AS digest,decision,fix_ref AS fixRef,verified_sha AS commitSha
      FROM architecture_issues WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as {
      id: string; rev: number; responsibility: string; digest: string; decision: Status; fixRef: string | null; commitSha: string;
    }[];
  }

  /** A module and every box that contains it, so a badge on a closed group counts what is inside. */
  containers(id: string): string[] {
    const { current } = this.control();
    const found: string[] = [];
    for (let at: string | null = id; at && !found.includes(at);) {
      found.push(at);
      at = (this.body(current!, 'module', at) as AuditModule).parentId;
    }
    return found;
  }

  /** Add reviewed wording or state to a box or concern without moving it on the map. */
  annotate(run: string, ref: Ref, patch: Partial<Pick<AuditModule, 'role' | 'roleSource' | 'layerId'>> | Partial<Pick<AuditConcern, 'state' | 'explanation' | 'checkedModules'>>) {
    this.write(state => {
      if (state.current !== run && state.staging !== run) throw new Error('stale_run');
      const before = this.body(run, ref.type, ref.id) as Entity;
      if ('layerId' in patch && 'layerId' in before && patch.layerId !== before.layerId) {
        const summary = this.body(run, 'header', 'summary') as Data<'summary'>;
        const layers = summary.layers.map(layer => ({ ...layer, moduleCount: layer.moduleCount
          + Number(layer.id === patch.layerId) - Number(layer.id === before.layerId) }));
        this.saveBody(run, 'header', 'summary', { ...summary, layers });
      }
      this.saveBody(run, ref.type, ref.id, { ...before, ...patch });
      state.rev++;
    });
  }

  private saveBody(run: string, family: string, id: string, body: object) {
    this.conn.prepare(`UPDATE ${records} SET body=? WHERE generation=? AND family=? AND scope='' AND id=?`)
      .run(JSON.stringify(body), run, family, id);
  }

  private startRange(progress: AuditProgress, marker: Marker, confirmation?: Marker) {
    const { runId, areaId, rangeId, digest, attempt } = marker;
    const blocked = this.blockedAttempt(digest);
    if (blocked && (!confirmation || !sameAttempt(blocked, confirmation) ||
      confirmation.areaId !== areaId || confirmation.rangeId !== rangeId ||
      (confirmation.runId === runId && confirmation.attempt >= attempt))) throw new Error('interrupted');
    if (runId !== progress.runId || !this.conn.prepare(`UPDATE ${records}
      SET state='running',revision=?,body=json_set(body,'$.marker',json(?))
      WHERE generation=? AND family='range' AND scope=? AND id=? AND state IN ('pending','blocked') AND revision<?`)
      .run(attempt, JSON.stringify(marker), runId, areaId, rangeId, attempt).changes) throw new Error('stale_run');
    this.conn.prepare(`INSERT INTO ${records} VALUES ('@','control','blocked',?,0,'','blocked',?,0,?)
      ON CONFLICT(generation,family,scope,id) DO UPDATE SET body=excluded.body,revision=excluded.revision`)
      .run(digest, attempt, JSON.stringify(marker));
  }

  checkpoint(progress: AuditProgress, marker: Marker | null, confirmation?: Marker) {
    this.write(state => {
      if (progress.runId !== state.current && progress.runId !== state.staging) throw new Error('stale_run');
      if (state.marker) throw new Error('interrupted');
      if (marker) {
        this.startRange(progress, marker, confirmation);
        state.marker = marker;
      }
      state.progress = progress;
    });
  }

  blockedAttempt(digest: string): Marker | null {
    const row = this.conn.prepare(`SELECT body FROM ${records}
      WHERE generation='@' AND family='control' AND scope='blocked' AND id=?`).get(digest);
    return row ? JSON.parse(String(row.body)) : null;
  }

  interrupt(marker: Marker) {
    this.write(state => {
      if (!state.marker || !sameAttempt(state.marker, marker)) throw new Error('stale_run');
      this.conn.prepare(`UPDATE ${records} SET state='blocked'
        WHERE generation=? AND family='range' AND scope=? AND id=? AND revision=?`)
        .run(marker.runId, marker.areaId, marker.rangeId, marker.attempt);
      state.marker = null;
    });
  }

  private finishRange(state: Control, run: string, result?: RangeResult) {
    if (!result && !state.marker) return;
    if (!result || !state.marker || !sameAttempt(state.marker, result.marker) || run !== state.marker.runId)
      throw new Error('stale_run');
    const { areaId, rangeId, attempt, digest } = state.marker;
    const children = childrenOf(result);
    const answer = result.answer && Buffer.byteLength(JSON.stringify(result.answer)) <= answerLimit ? result.answer : null;
    // A finished range never asks again. Its plan makes room for the answer, because one row cannot always hold both.
    if (!this.conn.prepare(`UPDATE ${records} SET state='done',
      body=json_object('marker',body->'$.marker','outcome',?,'children',json(?),'answer',?) WHERE generation=? AND family='range'
      AND scope=? AND id=? AND revision=? AND state='running'`)
      .run(result.outcome, JSON.stringify(children.map(c => c.id)), answer, run, areaId, rangeId, attempt).changes)
      throw new Error('stale_run');
    if (children.length) this.conn.prepare(`INSERT INTO ${records}
      SELECT ?,'range',?,value->>'id',value->>'rank',?,'pending',0,0,value->'value' FROM json_each(?)`)
      .run(run, areaId, areaId, JSON.stringify(children));
    this.conn.prepare(`DELETE FROM ${records} WHERE generation='@' AND family='control' AND scope='blocked' AND id=?`)
      .run(digest);
    state.marker = null;
  }

  private copyLinkPage(chunk: string, id: string, change: Decision | Finding, draft: Draft) {
    const next = 'op' in change ? decisionValues(change) : { state: 'available', expiry: null };
    const rows = this.conn.prepare(`SELECT scope,at FROM ${records}
      WHERE generation=? AND family='membership' AND id=? AND scope>? ORDER BY scope LIMIT 101`)
      .all(links, id, draft.after);
    draft.ready = rows.length <= 100;
    const page = rows.slice(0, 100);
    this.conn.prepare(`INSERT INTO ${records} SELECT ?,'membership',value->>'scope',?,?,value->>'scope',
      ?,0,value->>'at','{}' FROM json_each(?)`).run(chunk, id, next.expiry ?? 0, next.state, JSON.stringify(page));
    draft.after = String(page.at(-1)?.scope ?? draft.after);
  }

  // A published chunk is a sparse overlay on the stable index and issue table.
  // Decisions and recurrences replace link postings, while ordinary proofs only
  // add them. A finding also stages its proof, so publishing never writes issues.
  prepareLinks(chunk: string, change: Decision | Finding) {
    checkSize(change, 208);
    return this.write(state => {
      if (!chunk.startsWith('@links:') || ('issue' in change && change.chunk !== chunk)) throw new Error('stale_issue');
      if (state.overlay) throw new Error(pendingMessage);
      const { id, draft } = this.loadDraft(chunk, change, state);
      if (!draft.ready) {
        this.copyLinkPage(chunk, id, change, draft);
      }
      this.conn.prepare(`INSERT INTO ${records} VALUES (?,'header','',?,0,'','ready',0,0,?)
        ON CONFLICT(generation,family,scope,id) DO UPDATE SET body=excluded.body`).run(chunk, id, JSON.stringify(draft));
      return draft.ready;
    });
  }

  private loadDraft(chunk: string, change: Decision | Finding, state: Control) {
    const id = 'issue' in change ? change.issue.id : change.id;
    const old = this.conn.prepare('SELECT rev,material_digest,available_at FROM architecture_issues WHERE id=?').get(id);
    const rev = 'issue' in change ? change.expectedRev : change.expected.rev;
    if ((old?.rev ?? 0) !== rev) throw new Error('stale_issue');
    const request = draftKey(change, state);
    const prior = this.conn.prepare(`SELECT body FROM ${records} WHERE generation=? AND family='header' AND scope='' AND id=?`)
      .get(chunk, id);
    const draft: Draft = prior ? JSON.parse(String(prior.body))
      : this.newDraft(chunk, change, state, request, old);
    if (draft.request !== request || draft.run !== state.current) throw new Error('stale_issue');
    return { id, draft };
  }

  private newDraft(chunk: string, change: Decision | Finding, state: Control, request: string,
    old: Record<string, unknown> | undefined): Draft {
    const draft: Draft = { request, run: state.current, after: '', ready: false, targets: 0, citations: 0, witness: null,
      rank: 0, saved: null };
    if ('op' in change) return draft;
    if (!state.current) throw new Error('stale_run');
    const saved = savedIssue(state.current, change, old?.material_digest);
    const rank = !old || saved.reopens ? 0 : old.available_at as number | null;
    this.conn.prepare(`INSERT INTO ${records} VALUES (?,'header','proof',?,0,'','ready',0,0,?)`)
      .run(chunk, saved.id, proofBody(change.issue, null));
    this.conn.prepare(`INSERT INTO ${records} SELECT ?,'membership',value,?,?,value,?,0,0,'{}' FROM json_each(?)`)
      .run(chunk, saved.id, rank ?? 0, rank === null ? 'resolved' : 'available',
        JSON.stringify([allIssues, verifiedIn(saved.run)]));
    return { ...draft, ready: !saved.reopens, rank, saved };
  }

  private draft(chunk: string, change: Decision | Finding, state: Control) {
    const draft: Draft = this.body(chunk, 'header', 'issue' in change ? change.issue.id : change.id);
    if (!draft.ready || draft.request !== draftKey(change, state) || draft.run !== state.current || state.overlay)
      throw new Error('stale_issue');
    return draft;
  }

  stageTargets(chunk: string, finding: Finding, refs: Ref[], asOf: number) {
    checkSize(refs, refs.length * 3 + 2);
    this.write(state => {
      const draft = this.draft(chunk, finding, state);
      const id = finding.issue.id;
      draft.targets += this.appendTargets(chunk, id, refs, draft.rank, asOf);
      this.updateDraft(chunk, id, draft);
    });
  }

  stageCitations(chunk: string, finding: Finding, citations: AuditCitation[], asOf: number) {
    checkSize(citations, citations.length * 2 + 3);
    this.write(state => {
      const draft = this.draft(chunk, finding, state);
      const { id, commitSha } = finding.issue;
      const { added, witness } = this.appendCitations(chunk, id, citations, commitSha, asOf);
      draft.citations += added;
      if (witness && !draft.witness) {
        draft.witness = witness;
        this.conn.prepare(`UPDATE ${records} SET body=json_set(body,'$.witness',?)
          WHERE generation=? AND family='header' AND scope='proof' AND id=?`).run(witness, chunk, id);
      }
      this.updateDraft(chunk, id, draft);
    });
  }

  private updateDraft(chunk: string, id: string, draft: object) {
    this.conn.prepare(`UPDATE ${records} SET body=? WHERE generation=? AND family='header' AND scope='' AND id=?`)
      .run(JSON.stringify(draft), chunk, id);
  }

  private appendTargets(generation: string, id: string, refs: Ref[], rank: number | null, asOf: number) {
    if (!refs.length) return 0;
    const data = JSON.stringify(refs.map(targetOf));
    const inserted = this.conn.prepare(`INSERT INTO ${records}
      SELECT ?,'membership',value,?,?,value,?,1,?,'{}' FROM json_each(?) WHERE NOT EXISTS (
        SELECT 1 FROM ${records} WHERE generation='@links' AND family='membership' AND scope=value AND id=?)
      ON CONFLICT(generation,family,scope,id) DO NOTHING`)
      .run(generation, id, rank ?? 0, rank === null ? 'resolved' : 'available', asOf, data, id);
    // For overlaps only, remember the submitted key without duplicating provenance.
    const retained = generation === links ? 0 : this.conn.prepare(`INSERT INTO ${records}
      SELECT ?,'control',?,value,0,'','ready',0,0,'{}' FROM json_each(?) WHERE EXISTS (
        SELECT 1 FROM ${records} WHERE generation='@links' AND family='membership' AND scope=value AND id=?)
      ON CONFLICT(generation,family,scope,id) DO NOTHING`).run(generation, 'seen:' + id, data, id).changes;
    return Number(inserted.changes) + Number(retained);
  }

  private appendCitations(generation: string, id: string, citations: AuditCitation[], commit: string, asOf: number) {
    if (!citations.length) return { added: 0, witness: null };
    const scope = 'issue:' + id;
    const data = JSON.stringify(citations);
    const inserted = this.conn.prepare(`INSERT INTO ${records} SELECT ?,'citation',?,value->>'id',1,?,'ready',0,?,value
      FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM ${records}
        WHERE generation='@' AND family='citation' AND scope=? AND id=value->>'id')
      ON CONFLICT(generation,family,scope,id) DO NOTHING`).run(generation, scope, scope, asOf, data, scope);
    const retained = generation === root ? 0 : this.conn.prepare(`INSERT INTO ${records}
      SELECT ?,'control',?,value->>'id',0,'','ready',0,0,'{}' FROM json_each(?) WHERE EXISTS (
        SELECT 1 FROM ${records} WHERE generation='@' AND family='citation' AND scope=? AND id=value->>'id')
      ON CONFLICT(generation,family,scope,id) DO NOTHING`).run(generation, 'seen:' + scope, data, scope).changes;
    // Inspect the retained original, never a conflicting re-submission of its ID.
    const witness = this.conn.prepare(`SELECT r.id FROM json_each(?) e CROSS JOIN ${records} r
      ON r.generation IN ('@',?) AND r.family='citation' AND r.scope=? AND r.id=e.value->>'id'
      WHERE r.body->>'source'='git' AND r.body->>'commitSha'=? LIMIT 1`).get(data, generation, scope, commit)?.id;
    return { added: Number(inserted.changes) + Number(retained), witness: typeof witness === 'string' ? witness : null };
  }

  private saveFinding(run: string, finding: Finding, asOf: number) {
    const { issue, refs, citations } = finding;
    const { id, commitSha } = issue;
    if (finding.stagedTargetCount || finding.stagedCitationCount) throw new Error('inventory_incomplete');
    const { witness } = this.appendCitations(root, id, citations, commitSha, asOf);
    if (!refs.length || !witness) throw new Error('insufficient_evidence');
    const old = this.conn.prepare('SELECT material_digest FROM architecture_issues WHERE id=?').get(id);
    const saved = savedIssue(run, finding, old?.material_digest);
    if (saved.reopens) this.changeAvailability(id, 'available', 0);
    this.saveIssue(saved, proofBody(issue, witness), asOf);
    const { decision, expires_at } = this.issue(null, id);
    this.appendTargets(links, id, refs, decision === 'resolved' ? null : expires_at ?? 0, asOf);
  }

  // Everything was written while staging. Recheck it in one read, however many findings there are.
  private checkStaged(state: Control, chunk: string, findings: readonly Finding[]) {
    const keys = findings.map(({ issue: { id, kind, details } }) => [id, kind, details.responsibility, details.anchor]);
    if (new Set(keys.map(([, ...identity]) => JSON.stringify(identity))).size !== keys.length) throw new Error('stale_issue');
    const rows = this.conn.prepare(`SELECT h.body, coalesce(o.rev,0) AS rev, o.id IS d.id AS same FROM json_each(?) e
      LEFT JOIN ${records} h ON h.generation=? AND h.family='header' AND h.scope='' AND h.id=e.value->>0
      LEFT JOIN architecture_issues o ON o.id=e.value->>0
      LEFT JOIN architecture_issues d ON d.kind=e.value->>1 AND d.responsibility=e.value->>2 AND d.anchor=e.value->>3
      ORDER BY e.key`).all(JSON.stringify(keys), chunk);
    findings.forEach((finding, i) => {
      const { body, rev, same } = rows[i]!;
      const draft: Draft | null = body ? JSON.parse(String(body)) : null;
      if (!draft?.ready || draft.request !== draftKey(finding, state) || draft.run !== state.current ||
        rev !== finding.expectedRev || !same) throw new Error('stale_issue');
      checkDraftEvidence(draft, finding);
    });
  }

  private changeAvailability(id: string, posting: string, rank: number) {
    if (this.conn.prepare(`SELECT 1 FROM ${records} WHERE generation=? AND family='membership' AND id=?
      LIMIT 51`).all(links, id).length > 50) throw new Error('Stage the issue links before saving');
    this.conn.prepare(`UPDATE ${records} SET state=?,rank=? WHERE generation=? AND family='membership' AND id=?`)
      .run(posting, rank, links, id);
  }

  private activate(state: Control, chunk: string, count: number, asOf: number) {
    if (this.conn.prepare(`SELECT 1 FROM ${records} WHERE generation=? AND family='control' AND scope='' AND id='retired'`)
      .get(chunk)) throw new Error('stale_issue');
    if (this.conn.prepare(`SELECT id FROM ${records} WHERE generation=? AND family='header' AND scope='' LIMIT ?`)
      .all(chunk, count + 1).length !== count) throw new Error('inventory_incomplete');
    state.overlay = chunk;
    state.overlayAt = asOf;
  }

  /** Fold one page after publication. Reads see the same union throughout.
   * Yield between calls, then prune the retired chunk's counters and headers. */
  foldChunk() {
    return this.write(state => {
      const chunk = state.overlay;
      if (!chunk) return true;
      if (this.foldIssues(chunk, state.overlayAt)) return false;
      const rows = this.conn.prepare(`DELETE FROM ${records} WHERE rowid IN
        (SELECT rowid FROM ${records} WHERE generation=? AND family IN ('membership','citation') LIMIT 24)
        RETURNING family,scope,id,rank,target,state,at,body`).all(chunk);
      this.conn.prepare(`INSERT INTO ${records} SELECT
        iif(value->>'family'='membership','@links','@'),value->>'family',value->>'scope',value->>'id',
        value->>'rank',value->>'target',value->>'state',1,value->>'at',value->>'body' FROM json_each(?) WHERE true
        ON CONFLICT(generation,family,scope,id) DO UPDATE SET rank=excluded.rank,state=excluded.state`)
        .run(JSON.stringify(rows));
      if (rows.length < 24) state.overlay = null;
      return !state.overlay;
    });
  }

  private foldIssues(chunk: string, asOf: number) {
    const rows = this.stagedIssues(chunk, null);
    for (const { saved, proof } of rows) this.saveIssue(saved, proof, asOf);
    if (rows.length) this.conn.prepare(`DELETE FROM ${records} WHERE rowid IN (SELECT r.rowid FROM json_each(?) e
      CROSS JOIN json_each(?) k CROSS JOIN ${records} r ON r.generation=? AND r.family=k.value->>0
        AND r.scope=k.value->>1 AND r.id=e.value)`)
      .run(JSON.stringify(rows.map(row => row.saved.id)), JSON.stringify([['header', 'proof'], ['membership', allIssues],
        ['membership', verifiedIn(rows[0]!.saved.run)]]), chunk);
    return rows.length > 0;
  }

  // The requested staged issues, or the next bounded page to fold.
  private stagedIssues(chunk: string, ids: string[] | null) {
    return this.conn.prepare(`SELECT p.body AS proof,h.body AS draft FROM
      ${ids ? 'json_each(?) e CROSS JOIN ' : ''}${records} p CROSS JOIN ${records} h
        ON h.generation=p.generation AND h.family='header' AND h.scope='' AND h.id=p.id
      WHERE p.generation=? AND p.family='header' AND p.scope='proof' ${ids ? 'AND p.id=e.value' : 'LIMIT 8'}`)
      .all(...(ids ? [JSON.stringify(ids)] : []), chunk)
      .map(row => ({ proof: String(row.proof), saved: (JSON.parse(String(row.draft)) as Draft).saved! }));
  }

  private saveIssue(saved: Saved, proof: string, asOf: number) {
    const { id, kind, responsibility, anchor, materialDigest, expectedRev, run, commitSha } = saved;
    const old = this.conn.prepare('SELECT rev,kind,responsibility,anchor FROM architecture_issues WHERE id=?').get(id);
    if ((old?.rev ?? 0) !== expectedRev || (old && (old.kind !== kind || old.responsibility !== responsibility ||
        old.anchor !== anchor))) throw new Error('stale_issue');
    if (saved.reopens) this.setDecision(id, 'open', null, null, null, 'review', asOf);
    this.conn.prepare(`INSERT INTO architecture_issues(id,kind,responsibility,anchor,rev,material_digest,first_seen,
      last_seen,last_verified_run,verified_sha,proof,decision) VALUES (?,?,?,?,1,?,?,?,?,?,?,'open')
      ON CONFLICT(id) DO UPDATE SET rev=rev+1,material_digest=excluded.material_digest,
      last_seen=max(last_seen,excluded.last_seen),
      last_verified_run=excluded.last_verified_run,verified_sha=excluded.verified_sha,proof=excluded.proof`)
      .run(id, kind, responsibility, anchor, materialDigest, asOf, asOf, run, commitSha, proof);
  }

  private checkRecurrenceSize(direct: readonly Finding[], rows: number) {
    const recurrences = direct.filter(f => f.recurrence).map(f => f.issue.id);
    if (recurrences.length) {
      const changes = this.conn.prepare(`SELECT 1 FROM ${records} WHERE generation='@links' AND family='membership'
        AND id IN (SELECT value FROM json_each(?)) LIMIT 51`).all(JSON.stringify(recurrences));
      if (changes.length > 50 || rows + 4 * changes.length > 256) throw new Error('Stage the issue links before saving');
    }
  }

  private validateRange(state: Control, run: string, hasFindings: boolean, result?: RangeResult, area?: AuditArea) {
    if (state.current !== run || (area && result && area.id !== result.marker.areaId)) throw new Error('stale_run');
    if (result && (result.outcome === 'issue') !== hasFindings) throw new Error('inventory_incomplete');
  }

  /** Save small findings directly, or publish one fully staged chunk of any number of findings. */
  commitChunk(progress: AuditProgress, findings: readonly Finding[], asOf: number, result?: RangeResult, area?: AuditArea) {
    const children = result?.outcome === 'split' ? result.children.length : 0;
    const direct = findings.filter(f => !f.chunk);
    const staged = findings.filter(f => f.chunk);
    if (staged.some(f => f.refs.length || f.citations.length)) throw new Error('Stage the issue links before saving');
    const rows = direct.reduce((n, f) => n + 3 * f.refs.length + 2 * f.citations.length + (f.recurrence ? 14 : 7),
      8 + children * 2);
    checkSize([progress, direct, result, area], rows);
    this.write(state => {
      const run = progress.runId;
      this.validateRange(state, run, findings.length > 0, result, area);
      this.checkRecurrenceSize(direct, rows);
      const chunks = new Set(staged.map(f => f.chunk!));
      if (chunks.size > 1 || new Set(findings.map(f => f.issue.id)).size !== findings.length) throw new Error('stale_issue');
      if (findings.length && state.overlay) throw new Error(pendingMessage);
      for (const finding of direct) this.saveFinding(run, finding, asOf);
      for (const chunk of chunks) {
        this.checkStaged(state, chunk, staged);
        this.activate(state, chunk, staged.length, asOf);
      }
      for (const { issue } of findings) this.conn.changed('architecture_issues', issue.id);
      this.finishRange(state, run, result);
      if (area) {
        if (!this.conn.prepare(`UPDATE ${records} SET state=?,body=?,revision=revision+1
          WHERE generation=? AND family='area' AND scope='' AND id=?`)
          .run(area.state, JSON.stringify(area), run, area.id).changes) throw new Error('stale_entity');
        state.areaRev++;
      }
      state.progress = progress;
      if (findings.length) state.rev++;
    });
  }

  private checkPending(state: Control, id: string) {
    if (state.overlay && this.conn.prepare(`SELECT 1 FROM ${records}
      WHERE generation=? AND family='header' AND scope='' AND id=?`).get(state.overlay, id))
      throw new Error(pendingMessage);
  }

  private setDecision(id: string, status: Status, reason: string | null, expiry: number | null, fix: string | null,
    actor: string, asOf: number) {
    this.conn.prepare(`UPDATE architecture_issues SET previous_decision=json_object('decision',decision,'reason',reason,
      'expiresAt',expires_at,'fixRef',fix_ref,'actor',actor,'at',decided_at,'digest',material_digest),
      decision=?,reason=?,expires_at=?,fix_ref=?,actor=?,decided_at=?,rev=rev+1 WHERE id=?`)
      .run(status, reason, expiry, fix, actor, asOf, id);
  }

  private issues(overlay: string | null, ids: string[]) {
    const rows = this.conn.prepare('SELECT * FROM architecture_issues WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as unknown as StoredIssue[];
    const byId = new Map(rows.map(row => [row.id, row]));
    if (overlay) for (const { saved, proof } of this.stagedIssues(overlay, ids))
      byId.set(saved.id, stagedIssue(byId.get(saved.id), saved, proof));
    return byId;
  }

  private issue(overlay: string | null, id: string): StoredIssue {
    const row = this.issues(overlay, [id]).get(id);
    if (!row) throw new Error('not_found');
    return row;
  }

  /** Reachability and evidence checks for a fix belong to the caller with the pinned Git input. */
  decide(command: Decision, actor: string, asOf: number, chunk?: string) {
    architectureAuditWriteInput.parse(command);
    return this.write(state => {
      const { id, expected, op } = command;
      const before = issueRow(this.issue(state.overlay, id), state.current, asOf);
      if (expected.snapshot !== this.stamp(state, asOf).snapshot || expected.rev !== before.rev ||
        expected.status !== before.status) throw new Error('stale_issue');
      const { status, expiry, state: posting } = decisionValues(command);
      if (expiry !== null && expiry <= asOf) throw new Error('expired');
      this.checkPending(state, id);
      this.setDecision(id, status, op === 'reopen' ? null : command.reason, expiry,
        op === 'resolve' ? command.fixRef : null, actor, asOf);
      if (chunk) {
        this.draft(chunk, command, state);
        this.activate(state, chunk, 1, asOf);
      } else this.changeAvailability(id, posting, expiry ?? 0);
      state.rev++;
      this.conn.changed('architecture_issues', id);
      return issueRow(this.issue(state.overlay, id), state.current, asOf);
    });
  }

  private paging(input: Paging, filters: unknown[]) {
    const limit = input.limit ?? AUDIT_PAGE_LIMITS.default;
    if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_PAGE_LIMITS.max) throw new Error('invalid_input');
    const sign = (key: Key) => {
      const data = JSON.stringify([key.rank, key.id]);
      const mac = createHmac('sha256', this.projectKey).update(JSON.stringify(filters)).update(data).digest('base64url');
      return Buffer.from(data).toString('base64url') + '.' + mac;
    };
    let after: Key = { rank: -1, id: '' };
    if (input.cursor) {
      try {
        const [rank, id] = JSON.parse(Buffer.from(input.cursor.split('.')[0]!, 'base64url').toString());
        if (!Number.isSafeInteger(rank) || rank < 0 || typeof id !== 'string' || sign({ rank, id }) !== input.cursor)
          throw new Error();
        after = { rank, id };
      } catch {
        throw new Error('stale_snapshot');
      }
    }
    function page<T>(keys: Key[], total: number, items: T[]) {
      let size = Math.min(keys.length, limit);
      while (size && Buffer.byteLength(JSON.stringify(items.slice(0, size))) > 48 * 1024) size--;
      if (keys.length && !size) throw new Error('answer_limit');
      return { items: items.slice(0, size), total, nextCursor: keys.length > size ? sign(keys[size - 1]!) : null };
    }
    return { after, limit, page };
  }

  // A second lower bound on rank lets SQLite seek to the beginning of the
  // expiry bucket and walk to the cursor. Use one composite lower bound instead.
  private issueKeys(overlay: string | null, ref: Ref | undefined, status: Status, asOf: number, after: Key, limit: number) {
    const key = status === 'ignored' && after.rank < 0 ? { rank: asOf, id: '~' } : after;
    const time = status === 'open' ? [asOf] : [];
    const filter = status === 'ignored' ? "state='available'" : targetFilter(status);
    const seek = (generation: string, target: string, skip: string | null) => this.conn.prepare(`SELECT rank,id FROM ${records} r
      WHERE generation=? AND family='membership' AND target=? AND ${filter} AND (rank,id)>(?,?)
      ${skip ? `AND NOT EXISTS (SELECT 1 FROM ${records} o WHERE o.generation=? AND o.family='membership'
        AND o.scope=r.target AND o.id=r.id)` : ''} ORDER BY rank,id LIMIT ?`)
      .all(generation, target, ...time, key.rank, key.id, ...(skip ? [skip] : []), limit) as Key[];
    const keys = ref ? seek(links, targetOf(ref), overlay) : this.savedKeys(overlay, status, time, key, limit);
    return overlay ? keys.concat(seek(overlay, ref ? targetOf(ref) : allIssues, null)).sort(compareKeys).slice(0, limit) : keys;
  }

  private savedKeys(overlay: string | null, status: Status, time: number[], key: Key, limit: number) {
    const skip = overlay ? `AND NOT EXISTS (SELECT 1 FROM ${records} o WHERE o.generation=? AND o.family='header'
      AND o.scope='proof' AND o.id=i.id)` : '';
    const args = overlay ? [overlay, limit] : [limit];
    if (status === 'resolved') return this.conn.prepare(
      `SELECT 0 AS rank,id FROM architecture_issues i WHERE decision='resolved' AND id>? ${skip} ORDER BY id LIMIT ?`)
      .all(key.id, ...args) as Key[];
    return this.conn.prepare(`SELECT available_at AS rank,id FROM architecture_issues i WHERE
      ${status === 'open' ? 'available_at<=? AND' : ''} (available_at,id)>(?,?) ${skip} ORDER BY available_at,id LIMIT ?`)
      .all(...time, key.rank, key.id, ...args) as Key[];
  }

  private total(generation: string, target: string, status: Status, asOf: number) {
    const time = status === 'resolved' ? [] : [asOf];
    return Number(this.conn.prepare(`SELECT coalesce(sum(revision),0) AS n FROM ${records}
      WHERE generation=? AND family='control' AND target=? AND ${targetFilter(status)}`)
      .get(generation, target, ...time)!.n);
  }

  private issueTotal(overlay: string | null, status: Status, asOf: number, run?: string) {
    const target = run ? verifiedIn(run) : allIssues;
    const total = this.total(root, target, status, asOf);
    if (!overlay) return total;
    const filter = status === 'resolved' ? "i.decision='resolved'" : 'i.available_at' + (status === 'open' ? '<=?' : '>?');
    const replaced = this.conn.prepare(`SELECT count(*) AS n FROM ${records} o CROSS JOIN architecture_issues i ON i.id=o.id
      WHERE o.generation=? AND o.family='header' AND o.scope='proof' AND ${filter} ${run ? 'AND i.last_verified_run=?' : ''}`)
      .get(overlay, ...(status === 'resolved' ? [] : [asOf]), ...(run ? [run] : []))!.n;
    return total + this.total(overlay, target, status, asOf) - Number(replaced);
  }

  // At most one replacement per issue in the bounded published chunk.
  private replaced(overlay: string, target: string, status: Status, asOf: number) {
    return Number(this.conn.prepare(`SELECT count(*) AS n FROM ${records} o CROSS JOIN ${records} b
      WHERE o.generation=? AND o.family='membership' AND o.target=? AND o.revision=0
        AND b.generation='@links' AND b.family='membership' AND b.scope=o.target AND b.id=o.id
        AND ${targetFilter(status, 'b.')}`)
      .get(overlay, target, ...(status === 'resolved' ? [] : [asOf]))!.n);
  }

  private issuePage(state: ReturnType<AuditStore['stamp']>, asOf: number, op: 'issues' | 'issueIds',
    ref: Ref | undefined, status: Status, options: Paging) {
    const target = ref ? targetOf(ref) : allIssues;
    const { after, limit, page } = this.paging(options, [state.snapshot, state.rev, state.nextExpiry, op, target, status]);
    let total = ref ? this.total(links, target, status, asOf) : this.issueTotal(state.overlay, status, asOf);
    if (ref && state.overlay) total += this.total(state.overlay, target, status, asOf)
      - this.replaced(state.overlay, target, status, asOf);
    const keys = this.issueKeys(state.overlay, ref, status, asOf, after, limit + 1);
    const ids = keys.map(row => row.id);
    if (op === 'issueIds') return page(keys, total, ids);
    const byId = this.issues(state.overlay, ids);
    return page(keys, total, ids.map(id => issueRow(byId.get(id)!, state.current, asOf)));
  }

  private count(run: string, scope: string, family: string) {
    return Number(this.conn.prepare(`SELECT revision FROM ${records}
      WHERE generation=? AND family='control' AND scope=? AND id=?`).get(run, scope, family)?.revision ?? 0);
  }

  private affected(state: Control, id: string, type: Ref['type'], options: Paging) {
    const { after, limit, page } = this.paging(options, ['affected', state.current, state.rev, id, type]);
    const total = this.count(links, id, type) + (state.overlay ? this.count(state.overlay, id, type) : 0);
    const seek = (generation: string) => this.conn.prepare(`SELECT 0 AS rank,substr(scope,?) AS id FROM ${records}
      WHERE generation=? AND family='membership' AND id=? ${generation === links ? '' : "AND revision=1 AND generation GLOB '@links:*'"}
      AND scope>? AND scope<? ORDER BY scope LIMIT ?`)
      .all(type.length + 2, generation, id, type + ':' + after.id, type + ';', limit + 1) as Key[];
    const keys = seek(links);
    if (state.overlay) keys.push(...seek(state.overlay));
    keys.sort(compareKeys);
    return page(keys, total, keys.map(k => k.id));
  }

  private recordPage<T>(run: string, family: string, scope: string, options: Paging, filters: unknown[],
    transform: (rows: Row[]) => T[], state?: string) {
    const { after, limit, page } = this.paging(options, [run, family, scope, ...filters, state]);
    const where = `FROM ${records} WHERE generation=? AND family=? AND target=?` + (state ? ' AND state=?' : '');
    const args = state ? [run, family, scope, state] : [run, family, scope];
    const total = this.count(run, scope, state ? family + ':' + state : family);
    const keys = this.conn.prepare('SELECT rank,id,body ' + where + ' AND (rank,id)>(?,?) ORDER BY rank,id LIMIT ?')
      .all(...args, after.rank, after.id, limit + 1) as Row[];
    return page(keys, total, transform(keys.slice(0, limit)));
  }

  private evidence(state: Control, subject: 'issue' | 'fact', id: string, options: Paging) {
    const run = state.current!;
    const scope = subject + ':' + id;
    if (subject === 'fact') return this.recordPage<AuditCitation>(run, 'citation', scope,
      options, [run, null], rows => rows.map(row => JSON.parse(row.body)));
    const { after, limit, page } = this.paging(options, [run, scope, state.rev]);
    const witness = JSON.parse(this.issue(state.overlay, id).proof).witness;
    // The pinned Git witness is the sole rank-zero row. All other evidence
    // stays in stable ID order even when the proof moves to a later commit.
    const keys: Row[] = [];
    let total = 0;
    for (const generation of state.overlay ? [root, state.overlay] : [root]) {
      total += this.count(generation, scope, 'citation');
      if (after.rank < 0) {
        const first = this.conn.prepare(`SELECT 0 AS rank,id,body FROM ${records}
          WHERE generation=? AND family='citation' AND scope=? AND id=?`).get(generation, scope, witness);
        if (first) keys.push(first as Row);
      }
      keys.push(...this.conn.prepare(`SELECT rank,id,body FROM ${records}
        WHERE generation=? AND family='citation' AND scope=? AND id>? AND id<>? ORDER BY id LIMIT ?`)
        .all(generation, scope, after.rank === 1 ? after.id : '', witness, limit + 1) as Row[]);
    }
    keys.sort(compareKeys);
    return page<AuditCitation>(keys, total, keys.slice(0, limit).map(k => JSON.parse(k.body)));
  }

  private detail(state: Control, asOf: number, id: string): AuditIssueDetail {
    const raw = this.issue(state.overlay, id);
    const proof = JSON.parse(raw.proof);
    delete proof.witness;
    return { ...proof, ...issueRow(raw, state.current, asOf),
      details: { ...proof.details, reason: raw.reason, fixRef: raw.fix_ref },
      where: this.evidence(state, 'issue', id, {}),
      moduleIds: this.affected(state, id, 'module', {}), edgeIds: this.affected(state, id, 'edge', {}),
      concernIds: this.affected(state, id, 'concern', {}) };
  }

  // Partial nested previews must continue from the stored order, with the
  // same binding as a standalone links or evidence request.
  private previews(run: string, family: string, items: (Entity | AuditFact)[]) {
    const requests = items.flatMap(item => {
      const fields = 'paths' in item ? ['paths', 'ownerIds'] : 'ownerModuleIds' in item
        ? ['ownerModuleIds', 'moduleIds', 'edgeIds'] : 'where' in item ? ['where'] : [];
      return fields.flatMap(field => {
        const preview = Reflect.get(item, field);
        if (!preview.total) {
          Reflect.set(item, field, { items: [], total: 0, nextCursor: null });
          return [];
        }
        const scope = field === 'where' ? 'fact:' + item.id : scopeKey(family + ':' + item.id, field);
        return [{ item, field, scope, total: preview.total }];
      });
    });
    if (!requests.length) return;
    const evidence = family === 'fact';
    const source = evidence ? 'citation' : 'membership';
    const rows = this.conn.prepare(`SELECT (SELECT json_group_array(json_object('rank',rank,'id',id,'body',body))
      FROM (SELECT rank,id,body FROM ${records} WHERE generation=? AND family=? AND target=t.value
        ORDER BY rank,id LIMIT 2)) AS preview FROM json_each(?) t ORDER BY t.key`)
      .all(run, source, JSON.stringify(requests.map(r => r.scope)));
    requests.forEach(({ item, field, scope, total }, i) => {
      const keys = JSON.parse(String(rows[i]!.preview)) as Row[];
      if (keys.length !== Math.min(total, 2)) throw new Error('inventory_incomplete');
      const filters = evidence ? [run, null] : [];
      const { page } = this.paging({ limit: 1 }, [run, source, scope, ...filters, undefined]);
      const first = JSON.parse(keys[0]!.body);
      Reflect.set(item, field, page(keys, total, [evidence ? first : first.value]));
    });
  }

  private load<T extends Entity | AuditFact>(run: string, family: string, ids: string[]): T[] {
    const rows = this.conn.prepare(`SELECT id,body FROM ${records} WHERE generation=? AND family=? AND scope=''
      AND id IN (SELECT value FROM json_each(?))`).all(run, family, JSON.stringify(ids));
    const values = new Map(rows.map(row => [row.id, JSON.parse(String(row.body))]));
    const items = ids.map(id => {
      if (!values.has(id)) throw new Error('stale_entity');
      return values.get(id) as T;
    });
    this.previews(run, family, items);
    return items;
  }

  // Batch-fetch badges and the bounded set of changes for this page. The nested seek has the same
  // ordering and boundary as issueIds, so even a one-ID preview can be continued.
  private entities<T extends Entity>(state: ReturnType<AuditStore['stamp']>, asOf: number, type: Ref['type'], ids: string[]): T[] {
    if (!ids.length) return [];
    const items = this.load<T>(state.current!, type, ids);
    const targets = ids.map(id => targetOf({ type, id }));
    const badges = this.conn.prepare(`SELECT
      (SELECT coalesce(sum(revision),0) FROM ${records} WHERE generation=? AND family='control'
        AND target=t.value AND ${targetFilter('open')}) AS n,
      (SELECT json_group_array(json_object('rank',rank,'id',id)) FROM
        (SELECT rank,id FROM ${records} WHERE generation=? AND family='membership'
          AND target=t.value AND ${targetFilter('open')}
          ${state.overlay ? `AND NOT EXISTS (SELECT 1 FROM ${records} o WHERE o.generation=? AND o.family='membership'
            AND o.scope=t.value AND o.id=${records}.id)` : ''} ORDER BY rank,id LIMIT 2)) AS preview
      FROM json_each(?) t ORDER BY t.key`).all(links, asOf, links, asOf, ...(state.overlay ? [state.overlay] : []), JSON.stringify(targets));
    const changes = state.overlay ? this.conn.prepare(`SELECT t.key,o.rank,o.id,o.state,b.rank AS oldRank,b.state AS oldState
      FROM json_each(?) t CROSS JOIN ${records} o LEFT JOIN ${records} b ON b.generation='@links'
        AND b.family='membership' AND b.scope=t.value AND b.id=o.id
      WHERE o.generation=? AND o.family='membership' AND o.target=t.value`).all(JSON.stringify(targets), state.overlay) : [];
    return items.map((item, i) => {
      const keys = JSON.parse(String(badges[i]!.preview)) as Key[];
      const { page } = this.paging({ limit: 1 }, [state.snapshot, state.rev, state.nextExpiry, 'issueIds', targets[i], 'open']);
      let total = Number(badges[i]!.n);
      for (const row of changes) if (row.key === i) {
        if (row.oldState === 'available' && Number(row.oldRank) <= asOf) total--;
        if (row.state === 'available' && Number(row.rank) <= asOf) {
          total++;
          keys.push({ rank: Number(row.rank), id: String(row.id) });
        }
      }
      keys.sort(compareKeys);
      const issueIds = page(keys, total, keys.map(k => k.id));
      return { ...item, overlay: { ...item.overlay, issueCount: issueIds.total, issueIds } };
    });
  }

  private map(state: ReturnType<AuditStore['stamp']>, asOf: number, input: Extract<Read, { op: 'map' }>): AuditLayout {
    const run = state.current!;
    const { scopeId, focusId } = input;
    const summary: Data<'summary'> = this.body(run, 'header', 'summary');
    const scope = focusId ? edgeKey(scopeId, undefined, focusId) : scopeKey('module', scopeId, null);
    const units = this.recordPage(run, 'membership', scope, input, ['map', focusId], rows => rows.map(r => r.id));
    const nodes = new Set(focusId ? [focusId] : units.items);
    // Each overview unit can bring its first incident arrow and the opposite
    // endpoint. The remaining arrows are reachable through directional ports.
    const first = focusId ? units.items : this.conn.prepare(`SELECT
      (SELECT id FROM ${records} WHERE generation=? AND family='membership' AND target=t.value ORDER BY rank,id LIMIT 1) AS id
      FROM json_each(?) t`).all(run, JSON.stringify(units.items.map(id => edgeKey(scopeId, undefined, id))))
      .flatMap(row => typeof row.id === 'string' ? [row.id] : []);
    const edges = this.entities<AuditEdge>(state, asOf, 'edge', [...new Set(first)]);
    for (const e of edges) { nodes.add(e.fromId); nodes.add(e.toId); }
    const boxes = this.entities<AuditModule>(state, asOf, 'module', [...nodes]);
    const directions = boxes.flatMap(m => (['in', 'out'] as const).map(direction => ({ atId: m.id, direction })));
    const counts = this.conn.prepare(`SELECT p.revision,p.body FROM json_each(?) t LEFT JOIN ${records} p
      ON p.generation=? AND p.family='control' AND p.scope=t.value AND p.id='port' ORDER BY t.key`)
      .all(JSON.stringify(directions.map(d => edgeKey(scopeId, undefined, d.atId, d.direction))), run);
    const ports = directions.flatMap(({ atId, direction }, i) => {
      const edgeCount = Number(counts[i]!.revision);
      if (!edgeCount) return [];
      const drawnCount = edges.filter(e => (direction === 'in' ? e.toId : e.fromId) === atId).length;
      const { breaks, pure } = JSON.parse(String(counts[i]!.body));
      return [{ atId, direction, edgeCount, drawnCount, boundaryBreakCount: breaks, pureViolationCount: pure }];
    });
    const data = { scopeId, focusId, layers: summary.layers, nodes: boxes, edges, ports,
      nodeTotal: summary.moduleCount, edgeTotal: summary.edgeCount, nextCursor: units.nextCursor };
    return Buffer.byteLength(JSON.stringify(data)) > 48 * 1024 && units.items.length > 1
      ? this.map(state, asOf, { ...input, limit: Math.ceil(units.items.length / 2) }) : data;
  }

  read<I extends Read>(input: I, asOf: number): Data<I['op']> {
    architectureAuditReadInput.parse(input);
    return this.conn.transaction(() => {
      const state = this.stamp(this.control(), asOf);
      const run = state.current;
      if (input.op !== 'summary' && input.snapshot !== state.snapshot) throw new Error('stale_snapshot');
      if (input.op === 'areas') {
        if (input.runId !== state.staging && input.runId !== run) throw new Error('stale_run');
        return this.recordPage(input.runId, 'area', '', input, [state.areaRev], rows => rows.map(r => JSON.parse(r.body)), input.state);
      }
      if (!run && input.op === 'summary') return structuredClone(emptySummary);
      if (!run) throw new Error('not_found');
      return this.published(state, asOf, input);
    }) as Data<I['op']>;
  }

  private published(state: ReturnType<AuditStore['stamp']>, asOf: number, input: Read) {
    const run = state.current!;
    switch (input.op) {
      case 'summary': return this.body(run, 'header', 'summary');
      case 'issues': return this.issuePage(state, asOf, input.op, input.ref, input.status ?? 'open', input);
      case 'issueIds': return this.issuePage(state, asOf, input.op, input.ref, 'open', input);
      case 'detail': return this.detail(state, asOf, input.id);
      case 'affected': return this.affected(state, input.id, input.type, input);
      case 'evidence': return this.evidence(state, input.subject, input.id, input);
      default: return this.graph(state, asOf, input);
    }
  }

  private graph(state: ReturnType<AuditStore['stamp']>, asOf: number, input: Read) {
    const run = state.current!;
    switch (input.op) {
      case 'map': return this.map(state, asOf, input);
      case 'links': return this.recordPage(run, 'membership', scopeKey(targetOf(input.ref), input.relation),
        input, [], rows => rows.map(r => JSON.parse(r.body).value));
      case 'entity': return { ref: input.ref, value: this.entities(state, asOf, input.ref.type, [input.ref.id])[0]! };
      case 'modules': return this.recordPage(run, 'membership',
        scopeKey('module', input.parentId === undefined ? all : input.parentId, input.uncovered), input, ['modules'],
        rows => this.entities(state, asOf, 'module', rows.map(r => r.id)));
      case 'edges': return this.recordPage(run, 'membership',
        edgeKey(input.scopeId, input.projection, input.moduleId, input.direction, input.violation, input.bundleId),
        input, ['edges'], rows => this.entities(state, asOf, 'edge', rows.map(r => r.id)));
      case 'concerns': return this.recordPage(run, 'concern', '', input, [],
        rows => this.entities(state, asOf, 'concern', rows.map(r => r.id)));
      case 'facts': return this.recordPage(run, 'membership', input.ref
        ? scopeKey('fact', input.group, targetOf(input.ref)) : scopeKey('fact', input.group),
        input, ['facts'], rows => this.load<AuditFact>(run, 'fact', rows.map(r => r.id)));
    }
  }
}

export function readAuditSchedule(conn: Pick<SqlConnection, 'prepare'>): RpcOutput<'triggers.list'>['architectureSchedule'] {
  const row = conn.prepare(`SELECT architecture_enabled AS enabled, architecture_auto_refresh AS automatic,
    architecture_schedule_json AS notice FROM project_settings WHERE id = 1`).get() as {
    enabled: number; automatic: number; notice: string | null;
  } | undefined;
  if (!row || row.enabled !== 1) return null;
  const control = conn.prepare("SELECT body FROM architecture_run_records WHERE generation='@' AND family='control' AND scope='' AND id='head'").get() as { body: string } | undefined;
  const completed = control ? (JSON.parse(control.body) as { completed?: string }).completed ?? null : null;
  return {
    afterMilestone: row.automatic === 1,
    active: row.enabled === 1 && row.automatic === 1,
    lastCompleteRunId: completed,
    upgradeNotice: row.notice ? (JSON.parse(row.notice) as string) : null,
  };
}
