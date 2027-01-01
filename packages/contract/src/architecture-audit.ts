import { subsystemOwnerId } from './engineering';
import { limited } from './environment';
import { AUDIT_REASONS } from './owner-problems';
import { anyOf, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Infer, type Schema } from './schema';

const count = number({ integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });
const coordinate = number({ integer: true, min: 1, max: Number.MAX_SAFE_INTEGER });
const time = number({ integer: true, min: 0, max: 8_640_000_000_000_000 });
const id = refine(string(), (s) => /^[a-f0-9]{64}$/.test(s) ? null : 'expected a 64-digit lowercase hash');
const sha = refine(string(), (s) => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(s) ? null : 'expected a full Git object ID');
const code = nullable(oneOf(AUDIT_REASONS));
const text = (max: number) => refine(string(1), (s) =>
  s.length <= max * 2 && [...s].length <= max && s.trim() ? null : `expected 1 to ${max} characters`);
const description = text(512);

// Cursors use raw UTF-8 bytes. Response limits include JSON escaping.
function byteProblem(s: string, limit: number): string | null {
  let remaining = limit;
  for (const char of s) {
    const point = char.codePointAt(0)!;
    remaining -= point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
    if (remaining < 0) return `expected at most ${limit} bytes`;
  }
  return null;
}

const cursor = refine(text(512), (s) => byteProblem(s, 512));
const nextCursor = nullable(cursor);
const runId = text(64);
const compact = refine(description, (s) => byteProblem(JSON.stringify(s), 1024));
export const AUDIT_PAGE_LIMITS = { default: 10, max: 50 } as const;
const maxPage = AUDIT_PAGE_LIMITS.max;
const paging = { cursor: optional(cursor), limit: optional(number({ integer: true, min: 1, max: maxPage })) };
const page = <T>(item: Schema<T>) => refine(object({ items: limited(item, maxPage), total: count, nextCursor }), (p) => {
  if (p.items.length > p.total) return 'more items than the total';
  if (p.nextCursor !== null && (!p.items.length || p.items.length === p.total)) return 'invalid continuation';
  return null;
});
const ids = refine(page(id), (p) => new Set(p.items).size === p.items.length ? null : 'duplicate ID');
// Standalone reads can be on the last page even when total exceeds the page size.
const firstPage = <T extends { items: readonly unknown[]; total: number; nextCursor: string | null }>(schema: Schema<T>) =>
  refine(schema, (p) => p.items.length < p.total && (!p.items.length || p.nextCursor === null)
    ? 'expected a preview and a continuation' : null);
const firstIds = firstPage(ids);
const ownerIds = page(subsystemOwnerId);
const paths = page(description);
const state = oneOf(['queued', 'scanning', 'planning', 'reviewing', 'pausing', 'paused', 'complete', 'failed', 'superseded']);
const bytes = { inputBytes: count, outputBytes: count };
const progress = refine(object({
  runId, rev: count, source: oneOf(['manual', 'milestone']), state, startedAt: time, commitSha: nullable(sha),
  checkedAreas: count, totalAreas: nullable(count), checkedFiles: count, totalFiles: nullable(count),
  completedChunks: count, remainingChunks: nullable(count), starts: count, ...bytes,
  interval: object({ deadline: nullable(time), inputRemaining: count, outputRemaining: count }),
  usage: nullable(object({ input: count, output: count, reasoning: nullable(count) })),
  route: nullable(object({ runner: text(64), model: compact })),
  model: optional(nullable(compact)), reason: code, message: nullable(compact), canResume: boolean(), mayHaveSpent: boolean(),
}), (p) => {
  if (p.totalAreas !== null && p.checkedAreas > p.totalAreas) return 'too many checked areas';
  if (p.totalFiles !== null && p.checkedFiles > p.totalFiles) return 'too many checked files';
  return null;
});
export type AuditProgress = Infer<typeof progress>;

const coverage = refine(object({
  state: oneOf(['unknown', 'complete', 'partial']), checked: count, total: nullable(count), unresolved: count, excluded: count,
}), (c) => c.total !== null && c.checked > c.total ? 'too many checked items' : null);
const settings = { enabled: boolean(), afterMilestone: boolean() };
function settingsProblem(value: { enabled: boolean; afterMilestone: boolean }) {
  return !value.enabled && value.afterMilestone ? 'Turn on Architecture before enabling milestone reviews.' : null;
}
const target = { branch: compact, commitSha: nullable(sha) };
const head = refine(object({
  snapshot: id, rev: count, asOf: time, nextExpiry: nullable(time), ...settings, configRev: count,
  upgradeNotice: nullable(compact), budget: object({ seconds: count, ...bytes }), ...target,
  currentTarget: nullable(object({ ...target, checkedAt: time })), stale: nullable(boolean()),
  mapRunId: nullable(runId), scannedAt: nullable(time), lastCompleteRunId: nullable(runId),
  ownersConfigured: boolean(), ownersRev: count, ownerBase: nullable(sha),
  counts: object({ issues: nullable(count), boundaryBreaks: nullable(count), uncoveredFolders: nullable(count) }),
  needsRecheck: count,
  coverage: object({ inventory: coverage, references: coverage, rules: coverage, folders: coverage, docs: coverage, history: coverage }),
  progress: nullable(progress),
}), settingsProblem);
export type AuditHead = Infer<typeof head>;

const layerIds = ['interface', 'core', 'data', 'external', 'unknown'] as const;
const layerId = oneOf(layerIds);
const layerLabels = {
  interface: 'UI / Interface', core: 'Logic / Core', data: 'Storage / Data',
  external: 'Infrastructure / External', unknown: 'Unclassified',
} as const;
const layer = object({ id: layerId, label: text(160), order: count, moduleCount: count });
export type AuditLayer = Infer<typeof layer>;
const layers = refine(limited(layer, layerIds.length), (rows) =>
  rows.length === layerIds.length && rows.every((row, i) => row.id === layerIds[i] &&
    row.label === layerLabels[row.id] && (i === 0 || row.order > rows[i - 1]!.order)) ? null : 'expected all five layers in order');

const violations = { boundaryBreakCount: nullable(count), pureViolationCount: nullable(count) };
const overlay = refine(object({ issueCount: count, issueIds: firstIds, ...violations }), (o) =>
  o.issueCount === o.issueIds.total ? null : 'issue count differs from the linked total');
const named = { id, label: text(160), overlay };
const auditModule = object({
  ...named, parentId: nullable(id), kind: oneOf(['owner', 'package', 'folder', 'root', 'external']),
  role: description, roleSource: oneOf(['job', 'path', 'document', 'review']), layerId, order: count,
  ownerIds: firstPage(ownerIds), paths: firstPage(paths), fileCount: count, childCount: count,
  coverage: object({ knownSyntax: count, generic: count, unread: count, unresolved: count }),
  uncovered: boolean(), overlap: boolean(), missingPath: boolean(),
});
export type AuditModule = Infer<typeof auditModule>;
const edge = object({
  ...named, fromId: id, toId: id, kind: oneOf(['import', 'use', 'include', 'package', 'call', 'type', 'bypass', 'pure', 'bundle']),
  siteCount: count, memberCount: count, ruleId: nullable(id), actualTargetId: nullable(id),
});
export type AuditEdge = Infer<typeof edge>;
const concern = refine(object({
  ...named, responsibility: description, state: oneOf(['single', 'split', 'unowned', 'unknown']), explanation: description,
  ownerModuleIds: firstIds, moduleIds: firstIds, edgeIds: firstIds, checkedModules: count, totalModules: count,
}), (c) => c.checkedModules <= c.totalModules ? null : 'too many checked modules');
export type AuditConcern = Infer<typeof concern>;

const direction = oneOf(['in', 'out']);
const port = refine(object({ atId: id, direction, edgeCount: count, drawnCount: count, ...violations }),
  (p) => p.drawnCount <= p.edgeCount ? null : 'too many drawn edges');
const scope = { scopeId: nullable(id), focusId: nullable(id) };
// A drawing unit may require two endpoints and two directions per endpoint.
const layout = refine(object({
  ...scope, layers, nodes: limited(auditModule, 2 * maxPage), edges: limited(edge, maxPage),
  ports: limited(port, 4 * maxPage), nodeTotal: count, edgeTotal: count, nextCursor,
}), (drawing) => {
  const nodes = new Set(drawing.nodes.map((node) => node.id));
  if (nodes.size !== drawing.nodes.length || nodes.size > drawing.nodeTotal || drawing.edges.length > drawing.edgeTotal) return 'invalid drawing totals';
  if (!nodes.size && drawing.nextCursor !== null) return 'empty drawing cannot continue';
  return connectionProblem(nodes, drawing.edges, drawing.ports);
});
export type AuditLayout = Infer<typeof layout>;

function connectionProblem(nodes: ReadonlySet<string>, edges: readonly AuditEdge[], ports: readonly Infer<typeof port>[]) {
  const drawn = new Map<string, number>();
  for (const e of edges) {
    if (!nodes.has(e.fromId) || !nodes.has(e.toId)) return 'missing edge endpoint';
    for (const key of [e.fromId + 'out', e.toId + 'in']) drawn.set(key, (drawn.get(key) ?? 0) + 1);
  }
  const seen = new Set<string>();
  for (const p of ports) {
    const key = p.atId + p.direction;
    if (!nodes.has(p.atId) || seen.has(key)) return 'invalid port endpoint';
    if (p.drawnCount !== (drawn.get(key) ?? 0)) return 'incorrect drawn edge count';
    seen.add(key);
  }
  return null;
}

const citation = refine(object({
  id, source: oneOf(['git', 'livingDoc']), path: description, commitSha: nullable(sha), blob: nullable(sha), docHash: nullable(id),
  startLine: coordinate, startColumn: coordinate, endLine: coordinate, endColumn: coordinate,
  snippet: refine(string(1), (s) => s.length > 1024 ? 'snippet too long' : byteProblem(JSON.stringify(s), 1024)),
}), (c) => {
  if (c.endLine < c.startLine || (c.endLine === c.startLine && c.endColumn <= c.startColumn)) return 'expected a nonempty span';
  if (c.source === 'git') return c.commitSha && c.blob && !c.docHash ? null : 'expected a Git commit and blob';
  return c.docHash && !c.commitSha && !c.blob ? null : 'expected a document hash';
});
export type AuditCitation = Infer<typeof citation>;
const group = oneOf(['reference', 'bypass', 'pure', 'uncovered', 'doc', 'rule', 'gap', 'history']);
const fact = object({
  id, group, label: text(160), reason: nullable(description), ruleId: nullable(id), fromId: nullable(id), toId: nullable(id),
  resolution: nullable(oneOf(['resolved', 'unresolved', 'dynamic', 'ambiguous', 'unsupported', 'external'])),
  syntax: nullable(description), operation: nullable(description), ownerModuleId: nullable(id), actualTargetId: nullable(id),
  where: firstPage(page(citation)),
});
export type AuditFact = Infer<typeof fact>;
const kind = oneOf(['Duplicate logic', 'Wrong layer', 'No owner', 'Doing too much', 'Outdated doc']);
export type AuditIssueKind = Infer<typeof kind>;
const status = oneOf(['open', 'ignored', 'resolved']);
const row = object({ id, title: text(160), kind, status, needsRecheck: boolean(), rev: count, commitSha: sha, expiresAt: nullable(time) });
export type AuditIssueRow = Infer<typeof row>;
function effectiveStatus(issue: AuditIssueRow, asOf: number) {
  return (issue.status === 'ignored') === (issue.expiresAt !== null && issue.expiresAt > asOf);
}
const expiryProblem = 'expected ignored status only while the expiry is in the future';
const reason = refine(text(240), (s) => s === s.trim() ? null : 'remove surrounding whitespace');
const detail = refine(object({
  ...row.shape, problem: description, where: firstPage(page(citation)), howToFix: description, verify: description,
  moduleIds: firstIds, edgeIds: firstIds, concernIds: firstIds,
  details: object({
    responsibility: description, anchor: id, canonicalHome: description, preserve: description, counterEvidence: description,
    commitSha: sha, reason: nullable(reason), fixRef: nullable(sha),
  }),
  proposal: nullable(object({ ownerId: nullable(subsystemOwnerId), job: description, path: description, pattern: nullable(description), base: sha, ownersRev: count })),
}), (issue) => {
  if (!issue.where.items.some((c) => c.source === 'git' && c.commitSha === issue.commitSha)) return 'expected Git evidence at the issue commit';
  return issue.moduleIds.total || issue.edgeIds.total || issue.concernIds.total ? null : 'expected an affected item';
});
export type AuditIssueDetail = Infer<typeof detail>;
const areaState = oneOf(['pending', 'running', 'done', 'blocked']);
const area = refine(object({ id, label: text(160), state: areaState, done: count, total: count, reason: code }),
  (a) => a.done <= a.total ? null : 'too many completed items');
export type AuditArea = Infer<typeof area>;

const type = oneOf(['module', 'edge', 'concern']);
const ref = object({ type, id });
const relation = oneOf(['paths', 'ownerIds', 'ownerModuleIds', 'moduleIds', 'edgeIds', 'participants']);
const participant = object({ moduleId: id, role: oneOf(['owner', 'implementation', 'caller', 'candidate']), siteCount: count });
const participants = page(participant);
const linkPages = { paths, ownerIds, ownerModuleIds: ids, moduleIds: ids, edgeIds: ids, participants };
const paged = { snapshot: id, ...paging };
export const architectureAuditReadInput = refine(discriminated('op',
  object({ op: literal('summary') }),
  object({ op: literal('map'), ...paged, ...scope }),
  object({ op: literal('modules'), ...paged, parentId: optional(nullable(id)), uncovered: optional(boolean()) }),
  object({
    op: literal('edges'), ...paged, moduleId: optional(id), direction: optional(direction), violation: optional(oneOf(['bypass', 'pure'])),
    bundleId: optional(id), scopeId: optional(nullable(id)), projection: optional(oneOf(['direct', 'bundle'])),
  }),
  object({ op: literal('concerns'), ...paged }),
  object({ op: literal('entity'), snapshot: id, ref }),
  object({ op: literal('links'), ...paged, ref, relation }),
  object({ op: literal('issueIds'), ...paged, ref }),
  object({ op: literal('facts'), ...paged, group, ref: optional(ref) }),
  object({ op: literal('issues'), ...paged, ref: optional(ref), status: optional(status) }),
  object({ op: literal('detail'), snapshot: id, id }),
  object({ op: literal('affected'), ...paged, id, type }),
  object({ op: literal('evidence'), ...paged, subject: oneOf(['issue', 'fact']), id }),
  object({ op: literal('areas'), ...paged, runId, state: optional(areaState) }),
), (input) => {
  if (input.op === 'edges' && input.direction && !input.moduleId) return 'direction requires a module';
  if (input.op === 'links') {
    const source = input.relation === 'paths' || input.relation === 'ownerIds' ? 'module' : 'concern';
    if (input.ref.type !== source) return 'relation unavailable for this item';
  }
  return null;
});
export type ArchitectureAuditReadInput = Infer<typeof architectureAuditReadInput>;

const summary = object({ layers, rootId: nullable(id), moduleCount: count, edgeCount: count, concernCount: count });
const entityOf = <K extends Infer<typeof type>, T extends { readonly id: string }>(key: K, value: Schema<T>) =>
  refine(object({ ref: object({ type: literal(key), id }), value }), (e) => e.ref.id === e.value.id ? null : 'wrong entity ID');
const entity = anyOf(entityOf('module', auditModule), entityOf('edge', edge), entityOf('concern', concern));
const read = <K extends ArchitectureAuditReadInput['op'], T>(op: K, data: Schema<T>) => object({ op: literal(op), head, data });
export const architectureAuditReadOutput = refine(discriminated('op',
  read('summary', summary), read('map', layout), read('modules', page(auditModule)), read('edges', page(edge)),
  read('concerns', page(concern)), read('entity', entity), read('links', anyOf(paths, participants)),
  read('issueIds', ids), read('facts', page(fact)), read('issues', page(row)), read('detail', detail),
  read('affected', ids), read('evidence', page(citation)), read('areas', page(area)),
), (reply) => {
  if (reply.op === 'issues' && !reply.data.items.every((item) => effectiveStatus(item, reply.head.asOf))) return expiryProblem;
  if (reply.op === 'detail' && !effectiveStatus(reply.data, reply.head.asOf)) return expiryProblem;
  return byteProblem(JSON.stringify(reply), (reply.op === 'summary' ? 16 : 64) * 1024);
});
export type ArchitectureAuditReadOutput = Infer<typeof architectureAuditReadOutput>;

// The wire envelope echoes the operation but only the request identifies the link relation.
export function architectureAuditReadOutputFor(request: ArchitectureAuditReadInput) {
  return refine(architectureAuditReadOutput, (reply) => {
    if (reply.op !== request.op) return 'unexpected read operation';
    if (request.op !== 'links' || reply.op !== 'links') return null;
    const result = linkPages[request.relation].safeParse(reply.data);
    return result.ok ? null : result.issues[0]!.message;
  });
}

// Calendar validity is independent of the clock. Execution checks midnight UTC against its injected time.
const date = refine(string(), (s) => {
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s) && !s.startsWith('0000')) {
    const midnight = Date.parse(s + 'T00:00:00Z');
    if (Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(s)) return null;
  }
  return 'expected a calendar date in YYYY-MM-DD format';
});
const control = { runId, expectedRev: count };
const expected = { rev: count, snapshot: id };
const close = { id, expected: object({ ...expected, status: literal('open') }), reason };
export const architectureAuditWriteInput = refine(discriminated('op',
  object({ op: literal('configure'), expectedRev: count, ...settings }),
  object({ op: literal('run'), expectedRev: count }),
  object({ op: literal('pause'), ...control }),
  object({ op: literal('resume'), ...control }),
  object({ op: literal('cancel'), ...control }),
  object({ op: literal('ignore'), ...close, expiresOn: date }),
  object({ op: literal('resolve'), ...close, fixRef: sha }),
  object({ op: literal('reopen'), id, expected: object({ ...expected, status: oneOf(['ignored', 'resolved']) }) }),
), (input) => input.op === 'configure' ? settingsProblem(input) : null);
export type ArchitectureAuditWriteInput = Infer<typeof architectureAuditWriteInput>;

const runResult = object({ runId, state, joined: boolean() });
const decision = <S extends AuditIssueRow['status']>(outcome: S) =>
  object({ issue: object({ ...row.shape, status: literal(outcome), expiresAt: outcome === 'ignored' ? time : nullable(time) }) });
const write = <K extends ArchitectureAuditWriteInput['op'], T>(op: K, result: Schema<T>) => object({ op: literal(op), head, result });
export const architectureAuditWriteOutput = refine(discriminated('op',
  write('configure', object({ configRev: count })),
  write('run', runResult), write('pause', runResult), write('resume', runResult), write('cancel', runResult),
  write('ignore', decision('ignored')), write('resolve', decision('resolved')), write('reopen', decision('open')),
), ({ head, result }) => 'issue' in result && !effectiveStatus(result.issue, head.asOf) ? expiryProblem : null);
export type ArchitectureAuditWriteOutput = Infer<typeof architectureAuditWriteOutput>;
