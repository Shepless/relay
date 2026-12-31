import { expect, test } from 'vitest';
import {
  AUDIT_PAGE_LIMITS, architectureAuditReadInput, architectureAuditReadOutput, architectureAuditReadOutputFor, architectureAuditWriteInput, architectureAuditWriteOutput,
  type ArchitectureAuditReadInput, type ArchitectureAuditReadOutput, type ArchitectureAuditWriteInput, type ArchitectureAuditWriteOutput,
  type AuditArea, type AuditCitation, type AuditConcern, type AuditEdge, type AuditFact, type AuditHead, type AuditIssueDetail,
  type AuditIssueKind, type AuditIssueRow, type AuditLayer, type AuditLayout, type AuditModule, type AuditProgress,
} from './index';

const id = 'a'.repeat(64);
const other = 'b'.repeat(64);
const snapshot = 'c'.repeat(64);
const commitSha = 'd'.repeat(40);
const runId = 'review-2';
const page = <T>(...items: T[]) => ({ items, total: items.length, nextCursor: null });
const coverage = { state: 'partial', checked: 1, total: null, unresolved: 1, excluded: 0 } as const;
const progress: AuditProgress = {
  runId, rev: 5, source: 'manual', state: 'paused', startedAt: 123, commitSha: other, checkedAreas: 2, totalAreas: null,
  checkedFiles: 3, totalFiles: 4, completedChunks: 1, remainingChunks: null, starts: 1, inputBytes: 40, outputBytes: 30,
  interval: { deadline: null, inputRemaining: 15, outputRemaining: 80 }, usage: { input: 4, output: 6, reasoning: null },
  route: { runner: 'codex', model: 'review' }, reason: 'interrupted', message: 'Review interrupted.', canResume: true, mayHaveSpent: true,
};
const head: AuditHead = {
  snapshot, rev: 7, asOf: 150, nextExpiry: null, enabled: true, afterMilestone: false, configRev: 3, upgradeNotice: null,
  budget: { seconds: 300, inputBytes: 1048576, outputBytes: 262144 }, branch: 'main', mapRunId: 'review-1', commitSha,
  scannedAt: 100, lastCompleteRunId: null, ownersConfigured: true, ownersRev: 1, ownerBase: commitSha,
  currentTarget: { branch: 'main', commitSha: other, checkedAt: 130 }, stale: true,
  counts: { issues: 1, boundaryBreaks: null, uncoveredFolders: null }, needsRecheck: 1, progress,
  coverage: { inventory: coverage, references: coverage, rules: coverage, folders: coverage, docs: coverage, history: coverage },
};
const layers: AuditLayer[] = (['interface', 'core', 'data', 'external', 'unknown'] as const).map((key, order) => ({
  id: key, label: ['UI / Interface', 'Logic / Core', 'Storage / Data', 'Infrastructure / External', 'Unclassified'][order]!,
  order, moduleCount: order < 2 ? 1 : 0,
}));
const overlay = { issueCount: 1, issueIds: page(id), boundaryBreakCount: 1, pureViolationCount: null };
const node: AuditModule = {
  id, parentId: null, kind: 'owner', label: 'Reports', role: 'Build reports', roleSource: 'job', layerId: 'interface', order: 0,
  ownerIds: page('reports'), paths: page('ui/'), fileCount: 1, childCount: 0, uncovered: false, overlap: false, missingPath: false,
  coverage: { knownSyntax: 1, generic: 0, unread: 0, unresolved: 1 }, overlay,
};
const edge: AuditEdge = {
  id: snapshot, fromId: id, toId: other, kind: 'bypass', label: 'Skips Orders', siteCount: 2, memberCount: 1,
  ruleId: id, actualTargetId: null, overlay,
};
const concern: AuditConcern = {
  id: other, label: 'Totals', responsibility: 'Calculate totals', state: 'split', explanation: 'Two rounding rules disagree.',
  ownerModuleIds: page(other), moduleIds: page(id, other), edgeIds: page(edge.id), checkedModules: 2, totalModules: 2, overlay,
};
const scope = { scopeId: null, focusId: id };
const layout: AuditLayout = {
  ...scope, layers, nodes: [node, { ...node, id: other, label: 'Orders', layerId: 'core' }], edges: [edge],
  ports: [{ atId: id, direction: 'out', edgeCount: 3, drawnCount: 1, boundaryBreakCount: 2, pureViolationCount: null }],
  nodeTotal: 4, edgeTotal: 3, nextCursor: 'next',
};
const git: AuditCitation = {
  id, source: 'git', path: 'ui/reports.ts', commitSha, blob: other, docHash: null,
  startLine: 3, startColumn: 1, endLine: 3, endColumn: 15, snippet: 'round(amount);',
};
const doc: AuditCitation = { ...git, id: other, source: 'livingDoc', path: 'guide.md', commitSha: null, blob: null, docHash: id };
const fact: AuditFact = {
  id, group: 'bypass', label: edge.label, reason: null, ruleId: id, fromId: id, toId: other, resolution: 'unresolved',
  syntax: 'typescript', operation: 'round', ownerModuleId: other, actualTargetId: null, where: page(git),
};
const kinds: AuditIssueKind[] = ['Duplicate logic', 'Wrong layer', 'No owner', 'Doing too much', 'Outdated doc'];
const issue = {
  id, title: 'Reports round totals twice', kind: 'Duplicate logic', status: 'open', needsRecheck: true, rev: 3, commitSha, expiresAt: null,
} satisfies AuditIssueRow;
const detail: AuditIssueDetail = {
  ...issue, problem: 'Reports disagree with orders.', where: page(git, doc), howToFix: 'Use the order total.', verify: 'Compare both totals.',
  moduleIds: page(id, other), edgeIds: page(edge.id), concernIds: page(concern.id),
  details: { responsibility: 'Calculate totals', anchor: id, canonicalHome: 'Orders', preserve: 'Keep fractions.',
    counterEvidence: 'Exports already use Orders.', commitSha, reason: null, fixRef: null },
  proposal: { ownerId: null, job: 'Calculate totals', path: 'orders/', pattern: null, base: commitSha, ownersRev: 1 },
};
const area: AuditArea = { id, label: 'Totals', state: 'blocked', done: 1, total: 3, reason: 'interrupted' };
const ref = { type: 'module', id } as const;
const summary = { layers, rootId: null, moduleCount: 2, edgeCount: 1, concernCount: 1 };
type Reads = { [K in ArchitectureAuditReadInput['op']]: [
  Omit<Extract<ArchitectureAuditReadInput, { op: K }>, 'op'>, Extract<ArchitectureAuditReadOutput, { op: K }>['data'],
] };
const reads: Reads = {
  summary: [{}, summary],
  map: [{ snapshot, ...scope, limit: 1 }, layout],
  modules: [{ snapshot, parentId: null, uncovered: false }, page(node)],
  edges: [{ snapshot, moduleId: id, scopeId: null, projection: 'bundle', direction: 'out', violation: 'bypass' }, page(edge)],
  concerns: [{ snapshot, cursor: 'next' }, page(concern)],
  entity: [{ snapshot, ref }, { ref, value: node }],
  links: [{ snapshot, ref: { type: 'concern', id: other }, relation: 'participants' }, page({ moduleId: id, role: 'caller' as const, siteCount: 2 })],
  issueIds: [{ snapshot, ref }, page(id)],
  facts: [{ snapshot, group: 'bypass', ref }, page(fact)],
  issues: [{ snapshot, status: 'open', ref, limit: 50 }, { items: [issue], total: 100_001, nextCursor: 'more' }],
  detail: [{ snapshot, id }, detail],
  affected: [{ snapshot, id, type: 'edge' }, page(edge.id)],
  evidence: [{ snapshot, id, subject: 'issue' }, page(git, doc)],
  areas: [{ snapshot, runId, state: 'blocked' }, page(area)],
};
test.each(Object.entries(reads))('strict %s read and response', (op, [args, data]) => {
  const request = { op, ...args };
  const reply = { op, head, data };
  const parsed = architectureAuditReadInput.parse(request);
  expect(parsed).toEqual(request);
  expect(architectureAuditReadOutputFor(parsed).parse(reply)).toEqual(reply);
  expect(architectureAuditReadInput.safeParse({ ...request, path: '/' }).ok).toBe(false);
  expect(architectureAuditReadOutput.safeParse({ ...reply, result: {} }).ok).toBe(false);
  if (op !== 'summary') expect(architectureAuditReadInput.safeParse({ ...request, snapshot: undefined }).ok).toBe(false);
});

test('link pages match the requested relation without adding a relation to the reply', () => {
  const participants = reads.links[1];
  for (const [relation, valid, invalid] of [
    ['paths', page('orders/'), participants],
    ['ownerIds', page('orders'), page(' padded')],
    ['ownerModuleIds', page(id), page('orders/')],
    ['moduleIds', page(id), page('orders/')],
    ['edgeIds', page(edge.id), page(id, id)],
    ['participants', participants, page(id)],
  ] as const) {
    const source = relation === 'paths' || relation === 'ownerIds' ? ref : reads.links[0].ref;
    const schema = architectureAuditReadOutputFor({ op: 'links', snapshot, ref: source, relation });
    expect(schema.safeParse({ op: 'links', head, data: valid }).ok, relation).toBe(true);
    expect(schema.safeParse({ op: 'links', head, data: invalid }).ok, relation).toBe(false);
  }
});

test('embedded pages preview positive totals and continue until exhausted', () => {
  const final = { items: [id], total: 2, nextCursor: null };
  const empty = { items: [], total: 1, nextCursor: null };
  for (const issueIds of [final, empty]) {
    const data = page({ ...edge, overlay: { ...overlay, issueCount: issueIds.total, issueIds } });
    expect(architectureAuditReadOutput.safeParse({ op: 'edges', head, data }).ok).toBe(false);
    expect(architectureAuditReadOutput.safeParse({ op: 'issueIds', head, data: issueIds }).ok).toBe(true);
  }
  const data = { ...detail, moduleIds: empty, edgeIds: page(), concernIds: page() };
  expect(architectureAuditReadOutput.safeParse({ op: 'detail', head, data }).ok).toBe(false);
});

test('summary and map require all five labels paired with their ordered layers', () => {
  const swapped = layers.map((l) => ({ ...l, label: l.id === 'core' ? 'Storage / Data' : l.id === 'data' ? 'Logic / Core' : l.label }));
  for (const invalid of [[], layers.slice(1, 2), swapped, [...layers].reverse(), layers.map((l) => ({ ...l, order: 0 }))]) {
    for (const [op, data] of [['summary', summary], ['map', layout]] as const) {
      expect(architectureAuditReadOutput.safeParse({ op, head, data: { ...data, layers: invalid } }).ok).toBe(false);
    }
  }
});

test('owner drafts identify a saved owner or explicitly request a new one', () => {
  const valid = (ownerId: unknown) => architectureAuditReadOutput.safeParse({
    op: 'detail', head, data: { ...detail, proposal: { ...detail.proposal, ownerId } },
  }).ok;
  for (const ownerId of [null, 'orders', 'a'.repeat(64)]) expect(valid(ownerId)).toBe(true);
  for (const ownerId of [undefined, '', ' orders', 'a\nb', 'a'.repeat(65)]) expect(valid(ownerId)).toBe(false);
});

test('ignore expires at the response time across lists, details and decisions', () => {
  for (const [op, status] of [['ignore', 'ignored'], ['reopen', 'open'], ['resolve', 'resolved']] as const) {
    for (const expiresAt of [null, head.asOf - 1, head.asOf, head.asOf + 1]) {
      const row = { ...issue, status, expiresAt };
      const valid = expiresAt === head.asOf + 1 ? status === 'ignored' : status !== 'ignored';
      expect(architectureAuditReadOutput.safeParse({ op: 'issues', head, data: page(issue, row) }).ok).toBe(valid);
      expect(architectureAuditReadOutput.safeParse({ op: 'detail', head, data: { ...detail, ...row } }).ok).toBe(valid);
      expect(architectureAuditWriteOutput.safeParse({ op, head, result: { issue: row } }).ok).toBe(valid);
    }
  }
});

const expected = { rev: 3, status: 'open', snapshot } as const;
const close = { id, expected, reason: 'Waiting for updated totals' };
const control = { runId, expectedRev: 5 };
const result = { runId, joined: false, state: 'queued' } as const;
type Writes = { [K in ArchitectureAuditWriteInput['op']]: [
  Omit<Extract<ArchitectureAuditWriteInput, { op: K }>, 'op'>, Extract<ArchitectureAuditWriteOutput, { op: K }>['result'],
] };
const writes: Writes = {
  configure: [{ expectedRev: 2, enabled: true, afterMilestone: false }, { configRev: 3 }],
  run: [{ expectedRev: 3 }, { ...result, joined: true }],
  pause: [control, { ...result, state: 'pausing' }],
  resume: [control, result],
  cancel: [control, { ...result, state: 'paused' }],
  ignore: [{ ...close, expiresOn: '2028-02-29' }, { issue: { ...issue, status: 'ignored', expiresAt: Date.UTC(2028, 1, 29) } }],
  resolve: [{ ...close, fixRef: commitSha }, { issue: { ...issue, status: 'resolved' } }],
  reopen: [{ id, expected: { ...expected, status: 'ignored' } }, { issue }],
};
test.each(Object.entries(writes))('strict %s action and result', (op, [args, value]) => {
  const request = { op, ...args };
  const reply = { op, head, result: value };
  expect(architectureAuditWriteInput.parse(request)).toEqual(request);
  expect(architectureAuditWriteOutput.parse(reply)).toEqual(reply);
  expect(architectureAuditWriteInput.safeParse({ ...request, approved: true }).ok).toBe(false);
  expect(architectureAuditWriteOutput.safeParse({ ...reply, result: { ...value, extra: true } }).ok).toBe(false);
});

test('rejects invalid filters, cursors and revisions', () => {
  expect(AUDIT_PAGE_LIMITS).toEqual({ default: 10, max: 50 });
  for (const input of [
    { op: 'edges', direction: 'in' }, { op: 'edges', projection: 'all' }, { op: 'areas' },
    { op: 'links', ref, relation: 'participants' }, { op: 'links', ref: { type: 'edge', id }, relation: 'paths' },
    { op: 'modules', limit: 0 }, { op: 'issues', limit: 51 }, { op: 'facts', group: 'doc', cursor: '😀'.repeat(129) },
    { op: 'map', ...scope, snapshot: snapshot.toUpperCase() }, { op: 'detail', id: 'short' }, { op: 'summary' },
  ]) expect(architectureAuditReadInput.safeParse({ snapshot, ...input }).ok).toBe(false);
  for (const input of [
    { op: 'configure', enabled: false, afterMilestone: true, expectedRev: 1 }, { op: 'run', expectedRev: 2 ** 53 },
    { op: 'resolve', ...close, fixRef: 'HEAD' }, { op: 'resolve', ...close, fixRef: id, reason: ' ' },
    { op: 'reopen', id, expected }, { op: 'ignore', ...writes.ignore[0], expected: { ...expected, status: 'resolved' } },
    ...['2027-02-29', '2028-04-31', '2028-1-01', '2028-13-01', '2028-01-01T00:00Z'].map((expiresOn) => ({ op: 'ignore', ...close, expiresOn })),
    ...[' padded', 'x'.repeat(241)].map((reason) => ({ op: 'ignore', ...writes.ignore[0], reason })),
  ]) expect(architectureAuditWriteInput.safeParse(input).ok).toBe(false);
});

test('rejects inconsistent nested rows and incomplete evidence', () => {
  const valid = (op: string, data: unknown, header = head) => architectureAuditReadOutput.safeParse({ op, data, head: header }).ok;
  for (const kind of kinds) expect(valid('detail', { ...detail, kind })).toBe(true);
  for (const change of [
    { kind: 'fragile' }, { title: 'x'.repeat(161) }, { problem: 'x'.repeat(513) }, { where: page(doc) },
    { moduleIds: page(), edgeIds: page(), concernIds: page() }, { details: { ...detail.details, raw: true } },
  ]) expect(valid('detail', { ...detail, ...change })).toBe(false);
  for (const bad of [{ ...git, blob: null }, { ...doc, docHash: null }, { ...git, startColumn: 0 }, { ...git, endLine: 2 },
    { ...git, snippet: '😀'.repeat(256) }]) expect(valid('evidence', page(bad))).toBe(false);
  expect(valid('summary', summary, { ...head, enabled: false, afterMilestone: true })).toBe(false);
  expect(valid('summary', summary, { ...head, progress: { ...progress, totalAreas: 1 } })).toBe(false);
  expect(valid('map', { ...layout, nodes: [node] })).toBe(false);
  expect(valid('map', { ...layout, ports: [{ ...layout.ports[0], drawnCount: 0 }] })).toBe(false);
  expect(valid('entity', { ref, value: concern })).toBe(false);
  expect(valid('edges', page({ ...edge, overlay: { ...overlay, issueCount: 2 } }))).toBe(false);
  expect(architectureAuditWriteOutput.safeParse({ op: 'resolve', head, result: { issue } }).ok).toBe(false);
  expect(valid('issueIds', { items: [], total: 10, nextCursor: 'again' })).toBe(false);
  expect(valid('issues', page(...Array(51).fill(issue)))).toBe(false);
});

test('maximum escaped summary, issue preview and connected pair fit with full headers and continuations', () => {
  // Six bytes per escaped control character. Leave one visible character for nonblank fields.
  const escaped = (length: number) => '\u0001'.repeat(length);
  const compact = escaped(170) + 'é';
  const full = escaped(512);
  const title = escaped(160);
  const key = escaped(64);
  const ownerKey = '\ud800'.repeat(64); // JSON escapes each unpaired surrogate as six bytes.
  const max = Number.MAX_SAFE_INTEGER;
  const time = 8_640_000_000_000_000;
  const more = <T>(item: T) => ({ items: [item], total: max, nextCursor: full });
  const scopeCoverage = { ...coverage, checked: max, total: max, unresolved: max, excluded: max };
  const header: AuditHead = {
    ...head, rev: max, asOf: time - 1, nextExpiry: time, configRev: max, upgradeNotice: compact,
    budget: { seconds: max, inputBytes: max, outputBytes: max }, branch: compact, mapRunId: key, lastCompleteRunId: key,
    commitSha: id, scannedAt: time, currentTarget: { branch: compact, commitSha: id, checkedAt: time },
    ownersRev: max, ownerBase: id, counts: { issues: max, boundaryBreaks: max, uncoveredFolders: max }, needsRecheck: max,
    coverage: { inventory: scopeCoverage, references: scopeCoverage, rules: scopeCoverage,
      folders: scopeCoverage, docs: scopeCoverage, history: scopeCoverage },
    progress: {
      ...progress, runId: key, rev: max, source: 'milestone', state: 'superseded', startedAt: time, checkedAreas: max, totalAreas: max,
      checkedFiles: max, totalFiles: max, completedChunks: max, remainingChunks: max, starts: max, inputBytes: max, outputBytes: max,
      interval: { deadline: time, inputRemaining: max, outputRemaining: max }, usage: { input: max, output: max, reasoning: max },
      route: { runner: key, model: compact }, message: compact, reason: 'isolation_unavailable',
    },
  };
  const allLayers = layers.map((l) => ({ ...l, moduleCount: max, order: max - 5 + l.order }));
  const counts = { boundaryBreakCount: max, pureViolationCount: max };
  const badges = { ...counts, issueCount: max, issueIds: more(id) };
  const pair = {
    ...layout, scopeId: id, layers: allLayers, nodeTotal: max, edgeTotal: max, nextCursor: full,
    nodes: layout.nodes.map((n) => ({
      ...n, parentId: snapshot, label: title, role: full, order: max, fileCount: max, childCount: max,
      ownerIds: more(ownerKey), paths: more(full), overlay: badges, coverage: { knownSyntax: max, generic: max, unread: max, unresolved: max },
    })),
    edges: [{ ...edge, label: title, siteCount: max, memberCount: max, actualTargetId: id, overlay: badges }],
    ports: layout.nodes.flatMap((n) => ['in', 'out'].map((direction) => ({
      atId: n.id, direction, edgeCount: max, drawnCount: (direction === 'out' ? edge.fromId : edge.toId) === n.id ? 1 : 0, ...counts,
    }))),
  };
  const singleton = {
    ...detail, status: 'ignored', title, rev: max, commitSha: id, expiresAt: time, problem: full, howToFix: full, verify: full,
    where: more({ ...git, path: full, commitSha: id, startLine: max - 1, endLine: max, startColumn: max, endColumn: max, snippet: compact }),
    moduleIds: more(id), edgeIds: more(id), concernIds: more(id),
    details: { responsibility: full, anchor: id, canonicalHome: full, preserve: full, counterEvidence: full, commitSha: id,
      reason: escaped(240), fixRef: id },
    proposal: { ownerId: ownerKey, job: full, path: full, pattern: full, base: id, ownersRev: max },
  };
  for (const [op, data, kib] of [
    ['summary', { layers: allLayers, rootId: id, moduleCount: max, edgeCount: max, concernCount: max }, 16],
    ['detail', singleton, 64], ['map', pair, 64],
  ] as const) {
    const reply = { op, head: header, data };
    expect(Buffer.byteLength(JSON.stringify(reply)), op).toBeLessThanOrEqual(kib * 1024);
    expect(architectureAuditReadOutput.parse(reply)).toEqual(reply);
  }
  const oversized = page(...Array.from({ length: 20 }, () => singleton.where.items[0]));
  expect(architectureAuditReadOutput.safeParse({ op: 'evidence', head: header, data: oversized }).ok).toBe(false);
});
