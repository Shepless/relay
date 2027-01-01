import {
  ARCHIFY_FINDING_CATEGORIES,
  archifyDiagramView,
  archifyExplainer,
  archifyExplainTurn,
  archifyFindingDecisionResult,
  archifyFindingsPage,
  archifyScanResult,
  archifyStage2Progress,
  archifyTargetRef,
} from './archify';
import { limited } from './environment';
import { AUDIT_REASONS } from './owner-problems';
import { boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Infer, type Schema } from './schema';

const count = number({ integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });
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
const runId = text(64);
const compact = refine(description, (s) => byteProblem(JSON.stringify(s), 1024));
export const AUDIT_PAGE_LIMITS = { default: 10, max: 50 } as const;
const maxPage = AUDIT_PAGE_LIMITS.max;
const paging = { cursor: optional(cursor), limit: optional(number({ integer: true, min: 1, max: maxPage })) };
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

const layerIds = ['interface', 'core', 'data', 'external', 'shared'] as const;
const layerId = oneOf(layerIds);
const layerLabels = {
  interface: 'UI / Interface', core: 'Logic / Core', data: 'Storage / Data',
  external: 'Infrastructure / External', shared: 'Contracts & Shared',
} as const;
const layer = object({ id: layerId, label: text(160), order: count, moduleCount: count });
export type AuditLayer = Infer<typeof layer>;
const layers = refine(limited(layer, layerIds.length), (rows) =>
  rows.length === layerIds.length && rows.every((row, i) => row.id === layerIds[i] &&
    row.label === layerLabels[row.id] && (i === 0 || row.order > rows[i - 1]!.order)) ? null : 'expected all five layers in order');

const reason = refine(text(240), (s) => s === s.trim() ? null : 'remove surrounding whitespace');
export const architectureAuditReadInput = discriminated('op',
  object({ op: literal('summary') }),
  object({ op: literal('diagram'), scopeId: optional(nullable(text(200))), focusId: optional(nullable(text(200))), drift: optional(boolean()) }),
  object({
    op: literal('findings'),
    ...paging,
    scopeId: optional(nullable(text(200))),
    status: optional(oneOf(['open', 'ignored', 'all'])),
    category: optional(oneOf(['all', ...ARCHIFY_FINDING_CATEGORIES])),
    targetKind: optional(oneOf(['box', 'edge'])),
    targetId: optional(text(240)),
  }),
);
export type ArchitectureAuditReadInput = Infer<typeof architectureAuditReadInput>;

const summary = object({ layers, moduleCount: count, edgeCount: count, concernCount: count });
const read = <K extends ArchitectureAuditReadInput['op'], T>(op: K, data: Schema<T>) => object({ op: literal(op), head, data });
/** Most bytes one reply may take, so a page of findings is cut to fit rather than refused. */
export const AUDIT_REPLY_BYTES = { summary: 16 * 1024, diagram: 256 * 1024, findings: 64 * 1024 } as const;
export const architectureAuditReadOutput = refine(discriminated('op',
  read('summary', summary), read('diagram', archifyDiagramView), read('findings', archifyFindingsPage),
), (reply) => byteProblem(JSON.stringify(reply), AUDIT_REPLY_BYTES[reply.op]));
export type ArchitectureAuditReadOutput = Infer<typeof architectureAuditReadOutput>;

export function architectureAuditReadOutputFor(request: ArchitectureAuditReadInput) {
  return refine(architectureAuditReadOutput, (reply) => (reply.op === request.op ? null : 'unexpected read operation'));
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
export const architectureAuditWriteInput = refine(discriminated('op',
  object({ op: literal('configure'), expectedRev: count, ...settings }),
  object({ op: literal('run'), expectedRev: count }),
  object({ op: literal('pause'), ...control }),
  object({ op: literal('resume'), ...control }),
  object({ op: literal('cancel'), ...control }),
  object({ op: literal('scan_static') }),
  object({ op: literal('pause_enrich') }),
  object({ op: literal('resume_enrich') }),
  object({ op: literal('ignore_finding'), findingId: text(200), reason, expiresOn: optional(nullable(date)) }),
  object({ op: literal('reopen_finding'), findingId: text(200) }),
  object({
    op: literal('explain'),
    question: text(400),
    target: optional(nullable(archifyTargetRef)),
    history: optional(limited(archifyExplainTurn, 6)),
  }),
), (input) => input.op === 'configure' ? settingsProblem(input) : null);
export type ArchitectureAuditWriteInput = Infer<typeof architectureAuditWriteInput>;

const runResult = object({ runId, state, joined: boolean() });
const write = <K extends ArchitectureAuditWriteInput['op'], T>(op: K, result: Schema<T>) => object({ op: literal(op), head, result });
export const architectureAuditWriteOutput = discriminated('op',
  write('configure', object({ configRev: count })),
  write('run', runResult), write('pause', runResult), write('resume', runResult), write('cancel', runResult),
  write('scan_static', archifyScanResult), write('pause_enrich', archifyStage2Progress), write('resume_enrich', archifyStage2Progress),
  write('ignore_finding', archifyFindingDecisionResult), write('reopen_finding', archifyFindingDecisionResult),
  write('explain', archifyExplainer),
);
export type ArchitectureAuditWriteOutput = Infer<typeof architectureAuditWriteOutput>;
