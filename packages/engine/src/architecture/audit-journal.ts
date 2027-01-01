// Keeps one review's place in the project database: what to ask next, what a turn may have spent and what it proved.
import type { AuditArea, AuditIssueDetail, AuditProgress, EngineeringStandard } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { readBlobs, type BlobEntry } from '../git/blobs';
import { isAncestor } from '../git/git';
import { architectureRoute } from '../routing/router';
import { readDoc, type Question, type RangePlan, type Witness } from './audit-plan';
import { arrowsOf, cut, digestOf } from './audit-publish';
import type { AuditStore, Finding as StoredFinding, Marker } from './audit-store';
import { issueId, protectArea, recurs, validateReply, type Finding } from './findings';
import { packets, splitRange } from './packet';
import { windowOf, type Journal } from './reviewer';

type Batch = Parameters<typeof validateReply>[0];
type Checked = ReturnType<typeof validateReply>;
type ReviewResult = { answer: string; reply: Checked };
type Root = Parameters<typeof packets>[0];
type Row = NonNullable<ReturnType<AuditStore['nextRange']>>;
type Ref = StoredFinding['refs'][number];
type Current = { row: Row; plan: RangePlan; root: Root; batch: Batch; ancestors: ReadonlySet<string> };

interface JournalOptions {
  readonly conn: SqlConnection;
  readonly store: AuditStore;
  readonly runId: string;
  readonly commitSha: string;
  readonly branch: string;
  readonly ownersRev: number;
  readonly repoDir: string;
  readonly recordsDir: string;
  readonly standards: { readonly host: readonly EngineeringStandard[]; readonly project: readonly EngineeringStandard[] };
  readonly sources: () => Parameters<typeof architectureRoute>[0];
  readonly secrets: readonly string[];
  readonly signal: AbortSignal;
  readonly now: () => number;
  /** The engine is shutting down, so unpaid work waits for the next start instead of asking the owner. */
  readonly closing: () => boolean;
  /** Runs inside the transaction that saved this progress. */
  readonly saved: (progress: AuditProgress) => void;
}

const KINDS: readonly AuditIssueDetail['kind'][] = ['Duplicate logic', 'Wrong layer', 'No owner', 'Doing too much', 'Outdated doc'];
/** Lets the reviewer report why a route cannot run before the size of its window matters. */
const ANY_WINDOW = 1_000_000;
const LINK_PAGE = 50;
const empty = { items: [], total: 0, nextCursor: null };

const TASK = [
  'Review each question using only its witnesses. Reply with one JSON object and nothing else:',
  '{"areaId","rangeId","complete":true,"results":[one entry per question]}. Copy areaId and rangeId.',
  'Each entry is {"questionId": the question id,"outcome","witnessIds","contraryIds":[],"claims","decisions"}, and also',
  '"annotation" when the question has a subject, and "explanation" when the outcome is "uncertain".',
  'outcome is "issue" when a claim is proven, "clear" when nothing is wrong, or "uncertain".',
  'witnessIds lists every witness you used and always every id in required.',
  'decisions copies, for the witnesses you compared, {"operationId","condition","outcome","witnessIds":[one id],"delegateId"} from the question.',
  'claims is empty unless outcome is "issue". A claim is {"kind","responsibilityId","anchorId","witnessIds","contraryIds":[],"title","problem",',
  '"howToFix","verify","canonicalHome","preserve","counterEvidence"}, copying responsibilityId and anchorId.',
  'kind is "Duplicate logic" when two parts decide the same operation and condition differently, "Wrong layer" when a rule is broken,',
  '"No owner" when owners is empty, "Doing too much" when one part does unrelated jobs, or "Outdated doc" when a written instruction is wrong.',
  'annotation is null or {"subject": copied,"label","role","layerId","witnessIds"} with layerId interface, core, data, external or unknown.',
  'Write each text as one or two plain sentences, with no quotation marks, file names, paths or line numbers.',
].join(' ');

const decisionOf = (w: Witness) => w.decision && { ...w.decision, moduleId: w.moduleId, witnessIds: [w.id], alternative: false };
const parse = (answer: string): unknown => JSON.parse(/^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(answer.trim())?.[1] ?? answer);

/** The question as the model sees it. The source text is read from Git only while it is being asked. */
function shown(q: Question, text: (w: Witness) => string) {
  const span = (w: Witness) => ({ id: w.id, path: w.path, startLine: w.startLine, text: text(w) });
  const decisions = [...q.required, ...q.optional].flatMap(w => w.decision ? [{ witnessId: w.id, operationId: w.decision.operationId,
    condition: w.decision.condition, outcome: w.decision.outcome, delegateId: w.decision.delegateId }] : []);
  return { id: q.id, ask: q.ask, label: q.label, responsibilityId: q.responsibilityId, anchorId: q.anchorId,
    ...(q.subject && { subject: q.subject }), ...(q.owners && { owners: q.owners }), ...(q.rule && { rule: q.rule }),
    ...(q.instruction && { instruction: q.instruction }), decisions,
    required: q.required.map(span), contrary: [], operations: q.optional.map(w => ({ id: w.id, spans: [span(w)] })) };
}

/** The question as its answer is checked, with every quotation taken from the pinned commit. */
function checked(q: Question, commitSha: string, text: (w: Witness) => string) {
  const witnesses = new Map([...q.required, ...q.optional].map(w => {
    const { id, path, startLine, startColumn, endLine, endColumn, moduleId, edgeIds, concernIds } = w;
    const source = w.source === 'git' ? { source: w.source, commitSha, blob: w.blob, docHash: null } : { source: w.source, commitSha: null, blob: null, docHash: w.docHash };
    const decision = decisionOf(w);
    return [id, { citation: { id, path, ...source, startLine, startColumn, endLine, endColumn, snippet: text(w) }, moduleId, edgeIds, concernIds,
      ...(decision && { decision }) }] as const;
  }));
  const { rule, instruction } = q;
  return { responsibilityId: q.responsibilityId, anchorId: q.anchorId, required: q.required.map(w => w.id), contrary: [], witnesses,
    independentChanges: q.changes, ...(q.subject && { subject: q.subject }), ...(q.owners && { owners: q.owners }),
    ...(rule && { rule: { ...rule, source: 'settings' as const }, violations: new Map([...witnesses.keys()].map(id => [id, new Set([rule.id])])) }),
    ...(instruction && { instruction: { ...instruction, contradicts: new Set(instruction.contradicts) } }) };
}

export class ReviewJournal implements Journal<ReviewResult> {
  private current: Current | null = null;
  private asked: Marker | null = null;

  constructor(private readonly options: JournalOptions) {}

  private get tx() { return this.options.store.withinTransaction(); }

  private state() {
    const { progress, marker } = this.options.store.run();
    if (progress?.runId !== this.options.runId) throw new Error('stale_run');
    return { progress, marker };
  }

  read(): ReturnType<Journal<ReviewResult>['read']> {
    const { progress: p, marker } = this.state();
    const { deadline, inputRemaining, outputRemaining } = p.interval;
    return {
      interval: deadline === null ? null : { deadline, inputRemaining, outputRemaining },
      attempt: marker && attemptOf(marker),
      paused: p.state === 'paused' ? { model: p.model ?? null, reason: p.reason, message: p.message, canResume: p.canResume, mayHaveSpent: p.mayHaveSpent } : null,
      checkedAreas: p.checkedAreas, totalAreas: p.totalAreas ?? 0, remainingChunks: p.remainingChunks ?? 0,
    };
  }

  begin(interval: AuditProgress['interval']) { this.tx.amend(this.options.runId, { interval, model: null }); }

  async next() {
    const { conn, store, runId } = this.options;
    for (;;) {
      this.options.signal.throwIfAborted();
      if (!store.foldChunk()) {
        await yieldTurn();
        continue;
      }
      const row = store.nextRange(runId);
      if (!row) return null;
      // An interrupted attempt leaves its marker on the row. It is not evidence, so the same request keeps the same digest.
      const { marker: _marker, ...value } = row.value;
      const plan = value as unknown as RangePlan;
      const current = this.current = await this.load(row, plan);
      const route = architectureRoute(this.options.sources());
      const [packet] = packets(current.root, { host: this.options.standards.host, project: this.options.standards.project, task: TASK,
        rules: [], target: this.options.branch, secrets: this.options.secrets, windowTokens: route && windowOf(conn, route) || ANY_WINDOW });
      if (!packet || !current.batch.questions.size) {
        // The written instruction changed after the scan, so this range has nothing left to ask.
        conn.transaction(() => this.conclude(digestOf('empty', row.id), { outcome: 'uncertain' }, [], null));
        continue;
      }
      if ('reason' in packet) return { reason: packet.reason };
      if (packet.range.rangeId === row.id) {
        return { areaId: row.area.id, rangeId: row.id, prompt: packet.prompt, evidenceDigest: digestOf('review-v1', plan) };
      }
      const children = this.children(current);
      if (children.length < 2) return { reason: 'context_too_small' as const };
      conn.transaction(() => this.conclude(digestOf('split', row.id), { outcome: 'split', children }, [], null));
    }
  }

  private async load(row: Row, plan: RangePlan): Promise<Current> {
    const { repoDir, recordsDir, commitSha, secrets, signal, store } = this.options;
    const git = new Map<string, string>();
    const docs = new Map<string, string>();
    const blobs = new Map<string, BlobEntry>();
    const witnesses = plan.questions.flatMap(q => [...q.required, ...q.optional]);
    for (const w of witnesses) {
      if (w.source === 'git') blobs.set(w.path, { path: w.path, mode: '100644', oid: w.blob, size: w.size });
      else if (!docs.has(w.path)) {
        const text = await readDoc(recordsDir, w.path, w.docHash);
        if (text !== null) docs.set(w.path, text);
      }
    }
    await readBlobs(repoDir, [...blobs.values()], AbortSignal.any([signal, AbortSignal.timeout(15_000)]), (path, bytes) => { git.set(path, bytes.toString('utf8')); });
    const lines = new Map([...git, ...docs].map(([path, text]) => [path, text.split('\n')]));
    const text = (w: Witness) => cut(lines.get(w.path)!, w) ?? '';
    const questions = plan.questions.filter(q => [...q.required, ...q.optional].every(w => lines.has(w.path)));
    const saved = store.savedIssues(questions.flatMap(q => KINDS.map(kind => issueId(kind, { responsibilityId: q.responsibilityId, anchorId: q.anchorId }))));
    const ancestors = new Set<string>();
    for (const base of new Set(saved.filter(i => i.decision !== 'open').map(i => i.fixRef ?? i.commitSha))) {
      // A commit that is gone from this clone cannot prove that the issue came back.
      if (await isAncestor(repoDir, base, commitSha).catch(() => false)) ancestors.add(base);
    }
    return { row, plan, ancestors, root: { areaId: row.area.id, rangeId: row.id, questions: questions.map(q => shown(q, text)) },
      batch: { areaId: row.area.id, rangeId: row.id, commitSha, git, docs, secrets, questions: new Map(questions.map(q => [q.id, checked(q, commitSha, text)])) } };
  }

  private children({ root, plan, row }: Current) {
    const byId = new Map(plan.questions.map(q => [q.id, q]));
    return splitRange(root).map(range => ({ id: range.rangeId, rank: row.rank, value: { settled: plan.settled, questions: range.questions.map(({ id, operations }) => {
      const q = byId.get(id)!;
      const kept = new Set(operations.map(op => op.id));
      const optional = q.optional.filter(w => kept.has(w.id));
      return { ...q, optional, partial: q.partial || optional.length < q.optional.length };
    }) } satisfies RangePlan }));
  }

  blocked(digest: string) {
    const marker = this.options.store.blockedAttempt(digest);
    this.asked = marker;
    return marker && attemptOf(marker);
  }

  verified({ areaId, rangeId }: { areaId: string; rangeId: string }, digest: string): ReviewResult | null {
    const answer = this.options.store.reusableAnswer(areaId, rangeId, digest);
    try { return answer === null ? null : this.verify(answer); } catch { return null; } // Ask again when the saved answer no longer holds.
  }

  verify(answer: string): ReviewResult | null {
    const reply = validateReply(this.current!.batch, parse(answer));
    return reply.complete || this.children(this.current!).length > 1 ? { answer, reply } : null;
  }

  private marker(digest: string, sessionId: string, interval: { deadline: number | null; inputRemaining: number }): Marker {
    const { row } = this.current!;
    return { runId: this.options.runId, areaId: row.area.id, rangeId: row.id, digest, sessionId, attempt: row.attempt + 1,
      deadline: interval.deadline ?? 0, remaining: interval.inputRemaining };
  }

  reserve({ digest, sessionId }: { digest: string; sessionId: string }, interval: AuditProgress['interval']) {
    const { progress: p } = this.state();
    const route = architectureRoute(this.options.sources());
    this.tx.checkpoint({ ...p, interval, starts: p.starts + 1, mayHaveSpent: true,
      inputBytes: p.inputBytes + p.interval.inputRemaining - interval.inputRemaining,
      outputBytes: p.outputBytes + p.interval.outputRemaining - interval.outputRemaining,
      route: route ? { runner: route.runner, model: route.model } : p.route,
    }, this.marker(digest, sessionId, interval), this.tx.blockedAttempt(digest) ?? undefined);
    this.tx.setUnconfirmed(null);
  }

  accept(_range: unknown, digest: string, { answer, reply }: ReviewResult, interval: AuditProgress['interval'], attempt: unknown): number {
    const current = this.current!;
    if (!reply.complete) {
      const children = this.children(current);
      this.conclude(digest, { outcome: 'split', children, answer }, [], interval, !!attempt);
      return children.length;
    }
    const findings = [...reply.findings.values()];
    const outcome = findings.length ? 'issue' as const : reply.results.some(r => r.outcome === 'uncertain') ? 'uncertain' as const : 'clear' as const;
    this.conclude(digest, { outcome, answer }, findings, interval, !!attempt);
    this.annotate(reply.results, findings);
    return 0;
  }

  private annotate(results: Extract<Checked, { complete: true }>['results'], findings: Finding[]) {
    const { runId } = this.options;
    const { plan } = this.current!;
    for (const { annotation: note, explanation, questionId } of results) {
      const subject = plan.questions.find(q => q.id === questionId)!.subject;
      if (subject?.type === 'module' && note) {
        this.tx.annotate(runId, { type: 'module', id: subject.id }, { role: note.role, roleSource: 'review', layerId: note.layerId as 'core' });
      } else if (subject?.type === 'concern' && (note || explanation)) {
        this.tx.annotate(runId, { type: 'concern', id: subject.id }, { explanation: explanation ?? note!.role });
      }
    }
    this.markSplit(findings);
  }

  /** A confirmed duplicate settles its shared responsibility as split, in the finding's own words. */
  private markSplit(findings: Finding[]) {
    const { runId } = this.options;
    const { plan, row } = this.current!;
    for (const f of findings) {
      const concern = plan.questions.find(q => q.subject?.type === 'concern' && q.responsibilityId === f.responsibilityId);
      if (f.kind === 'Duplicate logic' && concern) this.tx.annotate(runId, { type: 'concern', id: concern.subject!.id }, { state: 'split', explanation: f.problem });
    }
    this.settleConcern(row.area.id, plan);
  }

  /** A shared responsibility is only called settled once every request about it came back clear. */
  private settleConcern(id: string, { settled }: RangePlan) {
    const { runId } = this.options;
    if (!settled || this.tx.nextRange(runId)?.area.id === id) return;
    const clear = this.tx.outcomes(runId, id).every(outcome => outcome === 'clear' || outcome === 'split');
    const { state } = this.tx.concern(runId, id);
    this.tx.annotate(runId, { type: 'concern', id }, { checkedModules: settled.modules, state: state === 'split' || !clear ? state : settled.state });
  }

  /** Save one finished range with its findings, its area and the counts, or nothing at all. */
  private conclude(digest: string, result: { outcome: 'clear' | 'uncertain' | 'issue'; answer?: string } | { outcome: 'split'; answer?: string; children: ReturnType<ReviewJournal['children']> },
    findings: Finding[], interval: AuditProgress['interval'] | null, paid = false) {
    const { runId, now, saved } = this.options;
    const { row } = this.current!;
    const { tx } = this;
    const { progress: p, marker: held } = this.state();
    let marker = held;
    if (!paid) {
      marker = this.marker(digest, 'reused', p.interval);
      tx.checkpoint(p, marker, tx.blockedAttempt(digest) ?? undefined);
    }
    const added = result.outcome === 'split' ? result.children.length : 0;
    const total = row.area.total + Math.max(0, added - 1);
    const done = row.area.done + Number(!added);
    const area: AuditArea = { ...row.area, total, done, state: done === total ? 'done' : 'pending' };
    const next = interval ?? p.interval;
    const progress: AuditProgress = { ...p, interval: next, completedChunks: p.completedChunks + Number(!added),
      remainingChunks: p.remainingChunks! - 1 + added, checkedAreas: p.checkedAreas + Number(done === total),
      outputBytes: p.outputBytes + p.interval.outputRemaining - next.outputRemaining };
    while (!tx.foldChunk()); // At most the one chunk an owner's decision published since this range was loaded.
    const chunk = `@links:${digestOf(runId, row.id, row.attempt).slice(0, 48)}`;
    const staged = findings.map(finding => this.stage(chunk, finding));
    tx.commitChunk(progress, staged, now(), { ...result, marker: marker! }, area);
    saved(progress);
  }

  private stage(chunk: string, finding: Finding): StoredFinding {
    const { commitSha, now, ownersRev } = this.options;
    const { tx } = this;
    const { plan, ancestors } = this.current!;
    const question = plan.questions.find(q => q.responsibilityId === finding.responsibilityId && q.anchorId === finding.anchorId)!;
    const [old] = tx.savedIssues([finding.id]);
    // Part of the evidence can look different only because another part has not arrived.
    const materialDigest = question.partial && old ? old.digest : finding.materialDigest;
    const { problem, howToFix, verify, canonicalHome, preserve, counterEvidence, title, kind, anchorId } = finding;
    const citations = [...finding.where.values()].map(c => ({ ...c, id: digestOf(commitSha, c.id) }));
    const refs = this.refs(finding);
    const known = old ? { rev: old.rev, responsibility: old.responsibility, recurrence: recurs({ ...old, status: old.decision }, { materialDigest }, commitSha, ancestors) }
      : { rev: 0, responsibility: question.label, recurrence: false };
    const issue: AuditIssueDetail = { id: finding.id, title, kind, status: 'open', needsRecheck: false, rev: known.rev + 1, commitSha, expiresAt: null,
      problem, howToFix, verify, where: empty, moduleIds: empty, edgeIds: empty, concernIds: empty, proposal: proposalOf(finding, commitSha, ownersRev),
      details: { responsibility: known.responsibility, anchor: anchorId, canonicalHome, preserve, counterEvidence, commitSha, reason: null, fixRef: null } };
    const stored: StoredFinding = { issue, materialDigest, expectedRev: known.rev, refs: [], citations: [], recurrence: known.recurrence, chunk,
      stagedTargetCount: refs.length, stagedCitationCount: citations.length };
    while (!tx.prepareLinks(chunk, stored));
    for (let at = 0; at < refs.length; at += LINK_PAGE) tx.stageTargets(chunk, stored, refs.slice(at, at + LINK_PAGE), now());
    for (let at = 0; at < citations.length; at += LINK_PAGE) tx.stageCitations(chunk, stored, citations.slice(at, at + LINK_PAGE), now());
    return stored;
  }

  /** Everything on the map that should show this issue, including closed groups and the arrows drawn in every view. */
  private refs(finding: Finding): Ref[] {
    const { tx } = this;
    const modules = new Set([...finding.moduleIds].flatMap(id => tx.containers(id)));
    const edges = new Set(finding.edgeIds);
    for (const id of finding.edgeIds) {
      const edge = tx.edge(this.options.runId, id);
      for (const arrow of arrowsOf(edge, tx.containers(edge.fromId), tx.containers(edge.toId))) edges.add(arrow.id);
    }
    return [...[...modules].map(id => ({ type: 'module' as const, id })), ...[...edges].map(id => ({ type: 'edge' as const, id })),
      ...[...finding.concernIds].map(id => ({ type: 'concern' as const, id }))];
  }

  pause(status: Parameters<Journal<ReviewResult>['pause']>[0]) {
    const { runId, closing, saved } = this.options;
    const { tx } = this;
    const { progress } = this.state();
    const attempt = tx.settleAttempt();
    if (!attempt && status.reason === 'interrupted') tx.setUnconfirmed(this.asked);
    const waits = closing() && !attempt && status.reason === 'stopped';
    saved(tx.amend(runId, waits ? { state: 'queued', reason: null, message: null, canResume: false }
      : { ...status, state: 'paused', reason: closing() && attempt ? 'interrupted' : status.reason, rev: progress.rev + 1 }));
  }
}

const attemptOf = ({ areaId, rangeId, digest, sessionId }: Marker) => ({ areaId, rangeId, digest, sessionId, nonce: sessionId, mayHaveSpent: true as const });

function proposalOf(finding: Finding, commitSha: string, ownersRev: number): AuditIssueDetail['proposal'] {
  if (finding.kind !== 'No owner') return null;
  const home = [...finding.where.values()].find(c => c.source === 'git');
  if (!home) return null;
  // An unusual path cannot be protected from here, but the issue itself still stands.
  try { return protectArea({ finding, commitSha }, home.id, { ownerId: null, job: finding.canonicalHome, pattern: null, ownersRev }); } catch { return null; }
}
