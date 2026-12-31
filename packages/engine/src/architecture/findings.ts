import { createHash } from 'node:crypto';
import {
  architectureAuditWriteInput, cleanPlainText, subsystemOwners, type ArchitectureAuditWriteInput,
  type AuditCitation, type AuditIssueDetail, type AuditIssueKind,
} from '@relay-v3/contract';
import { conflictingDecisions, independent, type Implementation as Decision } from './concerns';
import { safePayload, safeSource, type QuestionIdentity } from './packet';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const key = (...values: unknown[]) => hash(JSON.stringify(values));

function check(ok: unknown, reason = 'invalid_reply'): asserts ok {
  if (!ok) throw new Error(reason);
}

type Witness = {
  citation: AuditCitation; moduleId: string; edgeIds: readonly string[]; concernIds: readonly string[];
  // Stable semantic role shared by equivalent occurrences, independent of file and caller.
  decision?: Decision & { roleId: string };
};
type Change = { witnessId: string; responsibilityId: string; partnerId: string };
type Subject = NonNullable<QuestionIdentity['subject']>;
type Question = QuestionIdentity & {
  // Stable, disambiguated identities from the inventory. Never use labels or source coordinates.
  required: readonly string[]; contrary: readonly string[];
  witnesses: ReadonlyMap<string, Witness>;
  rule?: { id: string; source: 'settings' | 'document'; meaning: string };
  // Applicable rule IDs indexed by violating Git site in the pinned inventory.
  violations?: ReadonlyMap<string, ReadonlySet<string>>;
  owners?: readonly string[];
  // Independent history and document joins supplied by the pinned scanner.
  independentChanges?: readonly (readonly [Change, Change])[];
  instruction?: { id: string; contradicts: ReadonlySet<string>; meaning: string };
};
type Batch = {
  areaId: string; rangeId: string; commitSha: string; questions: ReadonlyMap<string, Question>;
  // The caller reads these from the pinned tree and versioned Living Docs, never the working directory.
  git: ReadonlyMap<string, string>; docs: ReadonlyMap<string, string>; secrets: readonly string[];
};

function indexFile(batch: Batch, path: string, git: boolean) {
  const content = (git ? batch.git : batch.docs).get(path);
  check(content !== undefined, 'evidence_changed');
  const offsets = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') offsets.push(i + 1);
  const digest = git ? createHash(batch.commitSha.length === 40 ? 'sha1' : 'sha256')
    .update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex') : hash(content);
  return { content, offsets, digest };
}

function sourceIndex(batch: Batch) {
  const cache = new Map<string, { content: string; offsets: number[]; digest: string }>();
  return (c: AuditCitation) => {
    const git = c.source === 'git';
    const id = c.source + ':' + c.path;
    let file = cache.get(id);
    if (!file) {
      file = indexFile(batch, c.path, git);
      cache.set(id, file);
    }
    if (git) check(c.commitSha === batch.commitSha && c.blob === file.digest && c.docHash === null, 'evidence_changed');
    else check(c.docHash === file.digest && c.commitSha === null && c.blob === null, 'evidence_changed');
    return file;
  };
}

function citation(c: AuditCitation, source: ReturnType<typeof sourceIndex>, secrets: readonly string[]) {
  const { content, offsets } = source(c);
  function offset(line: number, column: number) {
    const start = offsets[line - 1];
    check(start !== undefined && Number.isInteger(column) && column >= 1, 'evidence_changed');
    const pos = start + column - 1;
    check(pos <= (offsets[line] ?? content.length + 1) - 1 && !/[\uDC00-\uDFFF]/.test(content.charAt(pos)), 'evidence_changed');
    return pos;
  }
  const snippet = content.slice(offset(c.startLine, c.startColumn), offset(c.endLine, c.endColumn));
  check(snippet.trim() && snippet === c.snippet, 'evidence_changed');
  check(c.source === 'git' ? safeSource(snippet, secrets, c.path) : safePayload(snippet, secrets), 'insufficient_evidence');
  check(safePayload(c.path, secrets), 'insufficient_evidence');
  check(c.path.trim() && [...c.path].length <= 512, 'insufficient_evidence');
  return { ...c, snippet };
}

// Citation pages bound each encoded snippet. Split only after checking the full
// witness, so a boundary cannot hide a mismatched quote or a secret.
export function* citationParts(c: AuditCitation) {
  if (Buffer.byteLength(JSON.stringify(c.snippet)) <= 1024) {
    yield c;
    return;
  }
  let { startLine, startColumn } = c;
  let endLine = startLine, endColumn = startColumn;
  let bytes = 2, snippet = '';
  const part = () => ({
    ...c, id: key(c.id, startLine, startColumn), startLine, startColumn, endLine, endColumn, snippet,
  });
  for (const char of c.snippet) {
    const cost = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes + cost > 1024) {
      yield part();
      startLine = endLine;
      startColumn = endColumn;
      bytes = 2;
      snippet = '';
    }
    bytes += cost;
    snippet += char;
    if (char === '\n') {
      endLine++;
      endColumn = 1;
    } else endColumn += char.length;
  }
  yield part();
}

function object(value: unknown, fields: string): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const names = fields.split(' ');
  check(Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  check(Array.isArray(value));
  return value;
}

function prose(value: unknown, max = 512) {
  check(typeof value === 'string' && value.trim() && [...value].length <= max);
  // Quotes and source locations are rendered from citations alone.
  check(!/["“”‘`\r\n]|(?<!\p{L})['’]|['’](?!\p{L})/u.test(value));
  check(!/\S+:[0-9]+|#L\d+|\blines?\s+\d+|\b[\w-]+\.[a-z]{1,8}\b|[\w.-]+[\\/][\w.-]+/i.test(value));
  check(cleanPlainText(value) === value && value.split(/[.!?]+(?:\s+|$)/).filter(Boolean).length <= 2);
  return value.trim();
}

function ids(value: unknown, allowed: ReadonlySet<string>, required: readonly string[]) {
  const result = new Set<string>();
  for (const id of array(value)) {
    check(typeof id === 'string' && allowed.has(id) && !result.has(id));
    result.add(id);
  }
  check(required.every(id => result.has(id)));
  return result;
}

function decisionsFor(q: Question, cited: ReadonlySet<string>) {
  const decisions = new Map<string, NonNullable<Witness['decision']>>();
  for (const id of cited) {
    const w = q.witnesses.get(id)!;
    const d = w.decision;
    if (!d) continue;
    check(d.roleId && w.citation.source === 'git' && d.moduleId === w.moduleId && d.witnessIds.includes(id));
    check(d.witnessIds.every(i => cited.has(i)));
    decisions.set(id, d);
  }
  return decisions;
}

function validateDecision(value: unknown, decisions: ReadonlyMap<string, Decision>) {
  const row = object(value, 'operationId condition outcome witnessIds delegateId');
  const witnesses = array(row.witnessIds);
  const first = witnesses[0];
  check(typeof first === 'string');
  const original = decisions.get(first);
  check(original && witnesses.length === original.witnessIds.length);
  for (const [i, id] of witnesses.entries()) {
    check(typeof id === 'string' && id === original.witnessIds[i]);
    const d = decisions.get(id);
    check(d && row.operationId === d.operationId && row.condition === d.condition &&
      row.outcome === d.outcome && row.delegateId === d.delegateId);
  }
  return original;
}

function unrelated(q: Question, decisions: Map<string, Decision>) {
  return !!q.independentChanges?.some(([left, right]) => {
    const a = decisions.get(left.witnessId), b = decisions.get(right.witnessId);
    return a && b && independent(a) && independent(b) && a.moduleId === b.moduleId &&
      a.operationId !== b.operationId && left.responsibilityId && right.responsibilityId &&
      left.responsibilityId !== right.responsibilityId && left.partnerId && right.partnerId &&
      left.partnerId !== right.partnerId;
  });
}

function violates(q: Question, cited: Set<string>) {
  const rule = q.rule;
  if (!rule?.id || !rule.meaning.trim()) return false;
  if (rule.source !== 'settings' && !cited.has(rule.id)) return false;
  for (const id of cited) {
    if (id !== rule.id && q.witnesses.get(id)!.citation.source === 'git' &&
      q.violations?.get(id)?.has(rule.id)) return true;
  }
  return false;
}

function contradicts(q: Question, cited: Set<string>, decisions: Map<string, Decision>) {
  const instruction = q.instruction;
  return !!instruction && cited.has(instruction.id) &&
    [...instruction.contradicts].some(id => id !== instruction.id && decisions.has(id));
}

function proves(kind: unknown, q: Question, cited: Set<string>, decisions: Map<string, Decision>): kind is AuditIssueKind {
  const implementations = [...decisions.values()].filter(independent);
  switch (kind) {
    case 'Duplicate logic':
      return conflictingDecisions(implementations);
    case 'Wrong layer':
      return violates(q, cited);
    case 'No owner':
      return q.owners?.length === 0 && implementations.length > 0;
    case 'Doing too much':
      return unrelated(q, decisions);
    case 'Outdated doc':
      return contradicts(q, cited, decisions);
    default: return false;
  }
}

/** One issue per kind, responsibility and place, so a later review updates it instead of adding another. */
export const issueId = (kind: unknown, { responsibilityId, anchorId }: QuestionIdentity) => key(kind, responsibilityId, anchorId);

function claim(value: unknown, q: Question, witnesses: Set<string>, contrary: Set<string>) {
  const row = object(value, 'kind responsibilityId anchorId witnessIds contraryIds title problem howToFix verify canonicalHome preserve counterEvidence');
  const { responsibilityId, anchorId } = q;
  check(responsibilityId && anchorId && row.responsibilityId === responsibilityId && row.anchorId === anchorId);
  const cited = ids(row.witnessIds, witnesses, q.required);
  const opposing = ids(row.contraryIds, contrary, q.contrary);
  const decisions = decisionsFor(q, cited);
  check(proves(row.kind, q, cited, decisions), 'insufficient_evidence');
  check([...cited].some(id => q.witnesses.get(id)!.citation.source === 'git'));
  const material = new Set([...decisions.values()].filter(independent).map(d =>
    JSON.stringify([d.roleId, d.operationId, d.condition, d.outcome])));
  if (row.kind === 'Wrong layer' && q.rule) material.add(JSON.stringify(['rule', q.rule.meaning]));
  if (row.kind === 'Outdated doc' && q.instruction) material.add(JSON.stringify(['doc', q.instruction.meaning]));
  const evidence = [...cited, ...opposing].map(id => q.witnesses.get(id)!);
  const where = new Map<string, AuditCitation>();
  for (const w of evidence) for (const part of citationParts(w.citation)) where.set(part.id, part);
  const problem = prose(row.problem);
  const howToFix = prose(row.howToFix);
  const verify = prose(row.verify);
  check(new Set([problem, howToFix, verify]).size === 3 && [problem, howToFix, verify].every(s => /\S+\s+\S+/.test(s)));
  return {
    id: issueId(row.kind, q), kind: row.kind, responsibilityId, anchorId,
    material, materialDigest: key([...material].sort()),
    title: prose(row.title, 160), problem, howToFix, verify, canonicalHome: prose(row.canonicalHome),
    preserve: prose(row.preserve), counterEvidence: prose(row.counterEvidence),
    where,
    moduleIds: new Set(evidence.map(w => w.moduleId)), edgeIds: new Set(evidence.flatMap(w => w.edgeIds)),
    concernIds: new Set(evidence.flatMap(w => w.concernIds)),
  };
}

export type Finding = ReturnType<typeof claim>;

function mergeProof(first: Finding, next: Finding) {
  const size = first.material.size;
  for (const fact of next.material) first.material.add(fact);
  if (size !== first.material.size) first.materialDigest = key([...first.material].sort());
  for (const [id, c] of next.where) first.where.set(id, c);
  for (const field of ['moduleIds','edgeIds','concernIds'] as const) {
    for (const id of next[field]) first[field].add(id);
  }
  return first;
}

function annotation(value: unknown, subject: Subject, witnesses: Set<string>, q: Question) {
  if (value === null) return null;
  const note = object(value, 'subject label role layerId witnessIds');
  const ref = object(note.subject, 'type id');
  check(ref.type === subject.type && ref.id === subject.id);
  const witnessIds = ids(note.witnessIds, witnesses, []);
  for (const id of witnessIds) {
    const w = q.witnesses.get(id)!;
    check(subject.type === 'module' ? w.moduleId === subject.id : w.concernIds.includes(subject.id));
  }
  check(witnessIds.size && typeof note.layerId === 'string' && ['interface','core','data','external','unknown'].includes(note.layerId));
  return { subject, label: prose(note.label, 160), role: prose(note.role), layerId: note.layerId, witnessIds };
}

function readResult(value: unknown, remaining: Map<string, Question>) {
  check(value && typeof value === 'object' && 'questionId' in value && typeof value.questionId === 'string');
  const questionId = value.questionId;
  const q = remaining.get(questionId);
  check(q);
  remaining.delete(questionId);
  const uncertain = 'outcome' in value && value.outcome === 'uncertain';
  const row = object(value, 'questionId outcome witnessIds contraryIds claims decisions' +
    (q.subject ? ' annotation' : '') + (uncertain ? ' explanation' : ''));
  return { q, questionId, row, uncertain };
}

function verifyWitnesses(q: Question, row: Record<string, unknown>, source: ReturnType<typeof sourceIndex>, secrets: readonly string[]) {
  const contrary = ids(row.contraryIds, new Set(q.contrary), q.contrary);
  const allowed = new Set(q.witnesses.keys());
  for (const id of contrary) allowed.delete(id);
  const witnesses = ids(row.witnessIds, allowed, q.required);
  const verified = new Map<string, Witness>();
  for (const id of [...witnesses, ...contrary]) {
    const w = q.witnesses.get(id);
    check(w && w.citation.id === id);
    verified.set(id, { ...w, citation: citation(w.citation, source, secrets) });
  }
  return { pinned: { ...q, witnesses: verified }, witnesses, contrary };
}

function disposition(value: unknown, remaining: Map<string, Question>, source: ReturnType<typeof sourceIndex>, secrets: readonly string[]) {
  const { q, questionId, row, uncertain } = readResult(value, remaining);
  const outcome = row.outcome;
  check(outcome === 'issue' || outcome === 'clear' || outcome === 'uncertain' || outcome === 'split');
  const { pinned, witnesses, contrary } = verifyWitnesses(q, row, source, secrets);
  const evidence = decisionsFor(pinned, witnesses);
  const decisions = array(row.decisions).map(d => validateDecision(d, evidence));
  const claims = array(row.claims).map(c => claim(c, pinned, witnesses, contrary));
  check((outcome === 'issue') === (claims.length > 0));
  const note = q.subject ? annotation(row.annotation, q.subject, witnesses, pinned) : null;
  return { questionId, outcome, decisions, claims, witnesses, contrary,
    annotation: uncertain ? null : note,
    explanation: uncertain ? prose(row.explanation) : null };
}

/** Validate the complete decoded object before exposing any result for publication. */
export function validateReply(batch: Batch, value: unknown) {
  const reply = object(value, 'areaId rangeId results complete');
  check(reply.areaId === batch.areaId && reply.rangeId === batch.rangeId && typeof reply.complete === 'boolean');
  check(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(batch.commitSha));
  const remaining = new Map(batch.questions);
  const source = sourceIndex(batch);
  const results = array(reply.results).map(row => disposition(row, remaining, source, batch.secrets));
  check(!remaining.size);
  // Only inspect a structurally valid reply. No rejected model text escapes the gate.
  check(safePayload(reply, batch.secrets));
  if (!reply.complete || results.some(r => r.outcome === 'split')) return { complete: false } as const;
  const findings = new Map<string, Finding>();
  for (const result of results) for (const f of result.claims) {
    const prior = findings.get(f.id);
    findings.set(f.id, prior ? mergeProof(prior, f) : f);
  }
  return { complete: true, results, findings } as const;
}

type Choice = {
  status: 'open' | 'ignored' | 'resolved'; actor: string; at: number; digest: string;
  expiresAt: number | null; fixRef: string | null; reason: string | null; commitSha: string;
};
type Issue = {
  finding: Finding; commitSha: string; lastVerifiedRun: string; rev: number;
  choice: Choice | null;
};

export function issueState(issue: Issue, mapRun: string, now: number) {
  const choice = issue.choice;
  const expired = choice?.status === 'ignored' && choice.expiresAt! <= now;
  const status = expired ? 'open' : choice?.status ?? 'open';
  return { status, needsRecheck: status === 'open' && mapRun !== issue.lastVerifiedRun,
    expiresAt: status === 'ignored' ? choice!.expiresAt : null };
}

type Command = Extract<ArchitectureAuditWriteInput, { op: 'ignore' | 'resolve' | 'reopen' }>;
type Approval = {
  actor: string; now: number; confirmed: boolean; snapshot: string; target: string; mapRun: string;
  // From the local target's reachability and changed evidence checks at execution.
  fixes: ReadonlyMap<string, ReadonlySet<string>>;
};

function authorize(issue: Issue, action: Command, approval: Approval) {
  architectureAuditWriteInput.parse(action);
  const { actor, now, confirmed, snapshot, target, mapRun } = approval;
  const state = issueState(issue, mapRun, now);
  check(confirmed && actor.trim(), 'forbidden');
  check(action.id === issue.finding.id && action.expected.rev === issue.rev &&
    action.expected.status === state.status && action.expected.snapshot === snapshot, 'stale_issue');
  if (action.op !== 'reopen') check(!state.needsRecheck && issue.commitSha === target, 'stale_issue');
}

export function decide(issue: Issue, action: Command, approval: Approval) {
  authorize(issue, action, approval);
  const { actor, now, fixes } = approval;
  const expiresAt = action.op === 'ignore' ? Date.parse(action.expiresOn + 'T00:00:00Z') : null;
  if (expiresAt !== null) check(expiresAt > now, 'expired');
  const fixRef = action.op === 'resolve' ? action.fixRef : null;
  if (fixRef) check(fixes.get(fixRef)?.has(action.id), 'insufficient_evidence');
  const choice: Choice = {
    actor, at: now, digest: issue.finding.materialDigest, commitSha: issue.commitSha, expiresAt, fixRef,
    status: action.op === 'ignore' ? 'ignored' : action.op === 'resolve' ? 'resolved' : 'open',
    reason: action.op === 'reopen' ? null : action.reason,
  };
  return { issue: { ...issue, rev: issue.rev + 1, choice }, previous: issue.choice };
}

export function recurs(choice: Pick<Choice, 'status' | 'digest' | 'fixRef' | 'commitSha'> | null, finding: Pick<Finding, 'materialDigest'>,
  commit: string, ancestors: ReadonlySet<string>) {
  if (!choice || choice.status === 'open' || choice.digest === finding.materialDigest) return false;
  const base = choice.fixRef ?? choice.commitSha;
  return base !== commit && ancestors.has(base);
}

/** The caller persists previous with this revision. Omitted keys receive no write at all. */
export function refreshIssue(prior: Issue | null, finding: Finding, run: string, commitSha: string,
  ancestors: ReadonlySet<string>, obligations: 'partial' | 'settled') {
  check(!prior || prior.finding.id === finding.id, 'stale_issue');
  check([...finding.where.values()].every(c => c.source !== 'git' || c.commitSha === commitSha), 'evidence_changed');
  if (prior?.lastVerifiedRun === run) {
    check(prior.commitSha === commitSha, 'stale_issue');
    finding = mergeProof(structuredClone(prior.finding), finding);
  }
  const choice = prior?.choice ?? null;
  // A partial union can differ simply because another range has not arrived.
  const recurrence = obligations === 'settled' && recurs(choice, finding, commitSha, ancestors);
  const issue: Issue = { finding, commitSha, lastVerifiedRun: run, rev: (prior?.rev ?? 0) + 1,
    choice: recurrence ? null : choice };
  return { issue, previous: recurrence ? choice : null };
}

export function protectArea(issue: Pick<Issue, 'finding' | 'commitSha'>, homeId: string,
  input: Omit<NonNullable<AuditIssueDetail['proposal']>, 'path' | 'base'>) {
  const { ownerId, job, pattern, ownersRev } = input;
  const home = issue.finding.where.get(homeId);
  check(home?.source === 'git' && home.commitSha === issue.commitSha, 'evidence_changed');
  const { path } = home;
  const base = issue.commitSha;
  const owner = { id: ownerId ?? 'draft', job, paths: [path], pureRoots: [] };
  const checked = subsystemOwners.safeParse([{ ...owner, protectedPatterns: pattern ? [pattern] : [] }]);
  if (!checked.ok) check(checked.issues.every(i => i.path.startsWith('$[0].protectedPatterns')), 'invalid_input');
  return { ownerId, job, path, pattern: checked.ok ? pattern : null, base, ownersRev };
}
