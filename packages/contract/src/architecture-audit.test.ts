import { expect, test } from 'vitest';
import {
  AUDIT_PAGE_LIMITS, architectureAuditReadInput, architectureAuditReadOutput, architectureAuditReadOutputFor, architectureAuditWriteInput, architectureAuditWriteOutput,
  type ArchitectureAuditReadInput, type ArchitectureAuditReadOutput, type ArchitectureAuditWriteInput, type ArchitectureAuditWriteOutput,
  type AuditHead, type AuditLayer, type AuditProgress,
} from './index';

const id = 'a'.repeat(64);
const other = 'b'.repeat(64);
const snapshot = 'c'.repeat(64);
const commitSha = 'd'.repeat(40);
const runId = 'review-2';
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
const layers: AuditLayer[] = (['interface', 'core', 'data', 'external', 'shared'] as const).map((key, order) => ({
  id: key, label: ['UI / Interface', 'Logic / Core', 'Storage / Data', 'Infrastructure / External', 'Contracts & Shared'][order]!,
  order, moduleCount: order < 2 ? 1 : 0,
}));
const summary = { layers, moduleCount: 2, edgeCount: 1, concernCount: 1 };
type Reads = { [K in ArchitectureAuditReadInput['op']]: [
  Omit<Extract<ArchitectureAuditReadInput, { op: K }>, 'op'>, Extract<ArchitectureAuditReadOutput, { op: K }>['data'],
] };
const reads: Reads = {
  summary: [{}, summary],
  diagram: [{}, {
    status: 'ready', scannedAt: 100, commitSha, scanMs: 250, language: 'ts', error: null, scopeId: null, focusId: null,
    stats: { files: 10, modules: 2, edges: 1, findings: 0, cycles: 0, hubs: 0, hotspots: 0, internalLeaks: 0, undrawnDeps: 0, boundaryViolations: 0, uncoveredFolders: 0 },
    viewBox: [640, 320], enclosures: [], boxes: [], routes: [], suggestedQuestions: [],
  }],
  findings: [{ status: 'open', category: 'all' }, { items: [], total: 0, nextCursor: null }],
};
test.each(Object.entries(reads))('strict %s read and response', (op, [args, data]) => {
  const request = { op, ...args };
  const reply = { op, head, data };
  const parsed = architectureAuditReadInput.parse(request);
  expect(parsed).toEqual(request);
  expect(architectureAuditReadOutputFor(parsed).parse(reply)).toEqual(reply);
  expect(architectureAuditReadInput.safeParse({ ...request, path: '/' }).ok).toBe(false);
  expect(architectureAuditReadOutput.safeParse({ ...reply, result: {} }).ok).toBe(false);
});

test('a summary lists all five layers in order, each with its own label', () => {
  const swapped = layers.map((l) => ({ ...l, label: l.id === 'core' ? 'Storage / Data' : l.id === 'data' ? 'Logic / Core' : l.label }));
  for (const invalid of [[], layers.slice(1, 2), swapped, [...layers].reverse(), layers.map((l) => ({ ...l, order: 0 }))]) {
    expect(architectureAuditReadOutput.safeParse({ op: 'summary', head, data: { ...summary, layers: invalid } }).ok).toBe(false);
  }
});

test('operations with nothing behind them are refused, not answered with an empty page', () => {
  for (const op of ['map', 'modules', 'edges', 'concerns', 'entity', 'links', 'issueIds', 'facts', 'issues', 'detail', 'affected', 'evidence', 'areas']) {
    expect(architectureAuditReadInput.safeParse({ op, snapshot }).ok, op).toBe(false);
  }
  for (const op of ['ignore', 'resolve', 'reopen']) {
    expect(architectureAuditWriteInput.safeParse({ op, id, expected: { rev: 1, snapshot, status: 'open' }, reason: 'Later' }).ok, op).toBe(false);
  }
});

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
  scan_static: [{}, { status: 'ready', scannedAt: 100, scanMs: 250, modules: 2, findings: 0 }],
  pause_enrich: [{}, { state: 'paused', runId: 'enrich-1', phase: 'modules', done: 2, total: 5, error: null }],
  resume_enrich: [{}, { state: 'running', runId: 'enrich-1', phase: 'modules', done: 2, total: 5, error: null }],
  ignore_finding: [{ findingId: 'COMP-123', reason: 'Planned refactor next sprint', expiresOn: '2028-02-29' }, { findingId: 'COMP-123', status: 'ignored', ignoreReason: 'Planned refactor next sprint', expiresAt: Date.UTC(2028, 1, 29) }],
  reopen_finding: [{ findingId: 'COMP-123' }, { findingId: 'COMP-123', status: 'open', ignoreReason: null, expiresAt: null }],
  explain: [{ question: 'How does data flow?' }, {
    question: 'How does data flow?',
    conclusion: 'Requests move from the UI to the engine.',
    bullets: [{ text: 'UI sends RPC calls.', citations: [{ file: 'ui/app.ts', line: 12 }] }],
    diagram: { kind: 'architecture', viewBox: [400, 200], enclosures: [], nodes: [], edges: [] },
    steps: [],
    comparison: null,
    caveats: [],
    followUps: [],
    leadFixDraft: 'Review architecture flow.',
  }],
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
    { op: 'findings', limit: 0 }, { op: 'findings', limit: 51 }, { op: 'findings', cursor: '😀'.repeat(129) },
    { op: 'findings', status: 'closed' }, { op: 'diagram', scopeId: '' }, { op: 'summary', snapshot },
  ]) expect(architectureAuditReadInput.safeParse(input).ok).toBe(false);
  for (const input of [
    { op: 'configure', enabled: false, afterMilestone: true, expectedRev: 1 }, { op: 'run', expectedRev: 2 ** 53 },
    ...['2027-02-29', '2028-04-31', '2028-1-01', '2028-13-01', '2028-01-01T00:00Z'].map((expiresOn) => ({ op: 'ignore_finding', findingId: 'F-1', reason: 'Later', expiresOn })),
    ...[' ', ' padded', 'x'.repeat(241)].map((reason) => ({ op: 'ignore_finding', findingId: 'F-1', reason })),
  ]) expect(architectureAuditWriteInput.safeParse(input).ok).toBe(false);
});

test('rejects a header that contradicts itself', () => {
  const valid = (header: unknown) => architectureAuditReadOutput.safeParse({ op: 'summary', data: summary, head: header }).ok;
  expect(valid(head)).toBe(true);
  expect(valid({ ...head, enabled: false, afterMilestone: true })).toBe(false);
  expect(valid({ ...head, progress: { ...progress, totalAreas: 1 } })).toBe(false);
});

test('the largest summary fits its reply with a full header', () => {
  // Six bytes per escaped control character. Leave one visible character for nonblank fields.
  const escaped = (length: number) => '\u0001'.repeat(length);
  const compact = escaped(170) + 'é';
  const key = escaped(64);
  const max = Number.MAX_SAFE_INTEGER;
  const time = 8_640_000_000_000_000;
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
  const reply = { op: 'summary', head: header, data: { layers: allLayers, moduleCount: max, edgeCount: max, concernCount: max } };
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(16 * 1024);
  expect(architectureAuditReadOutput.parse(reply)).toEqual(reply);
});
