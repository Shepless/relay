import {
  ARCHIFY_FINDING_CATEGORIES,
  CONCERN_STATES,
  type ArchifyFindingCategory,
  type ConcernState,
} from './architecture-lexicon';
import { limited } from './environment';
import {
  boolean,
  discriminated,
  literal,
  nullable,
  number,
  object,
  oneOf,
  optional,
  refine,
  string,
  type Infer,
  type Schema,
} from './schema';

export { ARCHIFY_FINDING_CATEGORIES, type ArchifyFindingCategory, type ConcernState };

const count = number({ integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });
const ratio = number({ min: 0, max: 1 });
const coord = number({ min: -100_000, max: 1_000_000 });
const time = number({ integer: true, min: 0, max: 8_640_000_000_000_000 });
const shortText = (max: number) => refine(string(1), (s) => (s.length <= max && s.trim() ? null : `expected 1 to ${max} characters`));
const freeText = (max: number) => refine(string(), (s) => (s.length <= max ? null : `expected at most ${max} characters`));
const point = refine(limited(coord, 2), (v) => (v.length === 2 ? null : 'expected [x, y]')) as Schema<readonly [number, number]>;

/** The longest texts and lists each Architecture view holds. Producers cut to these, so what they save always reads back. */
export const ARCHIFY_LIMITS = {
  id: 200,
  edgeId: 240,
  boxSublabel: 200,
  otherAreas: 200,
  file: 400,
  concern: { label: 160, summary: 600, owners: 20, participants: 40, bypasses: 20, where: 12 },
  finding: { title: 200, summary: 1000, whyItMatters: 800, howToFix: 1000, verify: 400, boxes: 20, edges: 20, where: 10 },
  explainer: {
    question: 400, conclusion: 600, bullet: 400, bullets: 6, citations: 4, label: 160,
    node: { id: 120, label: 160, sublabel: 120, layer: 120 }, nodes: 12, edge: { id: 160, label: 160 }, edges: 30,
    stepTitle: 180, stepDetail: 800, steps: 12, highlights: 16, comparisonTitle: 160, column: 80, columns: 6, row: 120, rows: 12, cell: 240,
    caveat: 320, caveats: 6, followUps: 6, leadFixDraft: 1600,
  },
} as const;
const { concern: CONCERN, finding: FINDING, explainer: EXPLAINER } = ARCHIFY_LIMITS;

const archifyFindingCategory = oneOf(ARCHIFY_FINDING_CATEGORIES);

const archifyTargetKind = oneOf(['box', 'edge', 'finding', 'concern']);
export const archifyTargetRef = object({ kind: archifyTargetKind, id: shortText(200) });
export type ArchifyTargetRef = Infer<typeof archifyTargetRef>;

const rect = object({ x: coord, y: coord, width: coord, height: coord });
const labelRect = object({ ...rect.shape, anchor: point });

const archifyEnclosure = object({
  id: shortText(200),
  label: shortText(160),
  kind: shortText(64),
  ...rect.shape,
  memberIds: limited(shortText(200), 200),
  titleRect: optional(nullable(rect)),
});
export type ArchifyEnclosure = Infer<typeof archifyEnclosure>;

const archifyBox = object({
  id: shortText(200),
  label: shortText(160),
  sublabel: optional(nullable(freeText(ARCHIFY_LIMITS.boxSublabel))),
  kind: oneOf(['frontend', 'backend', 'database', 'cloud', 'security', 'messagebus', 'external']),
  layer: shortText(64),
  ...rect.shape,
  path: freeText(400),
  fileCount: count,
  loc: count,
  fanIn: count,
  fanOut: count,
  instability: optional(ratio),
  readingWeight: optional(number({ min: 0, max: 1_000_000_000 })),
  entryFiles: optional(limited(freeText(400), 12)),
  plainRole: optional(nullable(freeText(240))),
  roleSource: optional(oneOf(['static', 'ai'])),
  cohesion: optional(oneOf(['clean', 'mixed', 'god'])),
  health: optional(oneOf(['clean', 'warning', 'error'])),
  isNew: optional(boolean()),
  childCount: optional(count),
  uncovered: boolean(),
  ownerId: optional(nullable(shortText(120))),
  ownerJob: optional(nullable(freeText(240))),
  files: limited(freeText(400), 40),
  findingsCount: count,
  importCycleCount: optional(count),
  cycleCount: count,
  hubCount: count,
  hotspotCount: count,
  leakCount: count,
  boundaryCount: count,
  stableViolationCount: optional(count),
  duplicateCount: optional(count),
  undrawnCount: count,
});
export type ArchifyBox = Infer<typeof archifyBox>;

const archifyRouteEvidence = object({
  file: freeText(400),
  line: count,
  to: freeText(400),
});

const archifyRoute = object({
  id: shortText(240),
  from: shortText(200),
  to: shortText(200),
  label: optional(nullable(freeText(160))),
  kind: oneOf(['dependency', 'cycle', 'import_cycle', 'boundary', 'stable_violation', 'undrawn']),
  weight: count,
  isNew: optional(boolean()),
  points: limited(point, 64),
  labelRect: optional(nullable(labelRect)),
  evidence: limited(archifyRouteEvidence, 12),
});
export type ArchifyRoute = Infer<typeof archifyRoute>;

const archifySuggestedQuestion = object({
  id: shortText(120),
  label: shortText(160),
  question: shortText(400),
  target: optional(nullable(archifyTargetRef)),
});
export type ArchifySuggestedQuestion = Infer<typeof archifySuggestedQuestion>;

const archifyFindingLocation = object({
  file: freeText(400),
  line: count,
  endLine: optional(nullable(count)),
  snippet: optional(nullable(freeText(1200))),
});

const archifyConcernView = object({
  id: shortText(200),
  label: shortText(CONCERN.label),
  state: oneOf(CONCERN_STATES),
  summary: freeText(CONCERN.summary),
  ownerBoxIds: limited(shortText(200), CONCERN.owners),
  participatingBoxIds: limited(shortText(200), CONCERN.participants),
  bypassEdgeIds: limited(shortText(240), CONCERN.bypasses),
  where: limited(archifyFindingLocation, CONCERN.where),
  provenance: oneOf(['static', 'static+ai', 'ai']),
});
export type ArchifyConcernView = Infer<typeof archifyConcernView>;

const archifyPhaseProgress = object({
  state: oneOf(['pending', 'running', 'done', 'paused']),
  done: count,
  total: nullable(count),
  durationMs: nullable(count),
});

export const archifyStage2Progress = object({
  state: oneOf(['idle', 'running', 'paused', 'complete', 'unavailable', 'error']),
  runId: nullable(shortText(80)),
  phase: nullable(oneOf(['modules', 'concerns', 'smells'])),
  done: count,
  total: count,
  failed: optional(count),
  error: nullable(freeText(400)),
  startedAt: optional(nullable(count)),
  currentItem: optional(nullable(shortText(160))),
  phases: optional(object({
    modules: archifyPhaseProgress,
    concerns: archifyPhaseProgress,
    smells: archifyPhaseProgress,
  })),
});
export type ArchifyStage2Progress = Infer<typeof archifyStage2Progress>;

const archifyDriftSummary = object({
  baselineCommit: nullable(shortText(64)),
  newEdges: count,
  newFindings: count,
  fixedFindings: count,
});
export type ArchifyDriftSummary = Infer<typeof archifyDriftSummary>;

const archifyDiagramStats = object({
  files: count,
  modules: count,
  edges: count,
  findings: count,
  importCycles: optional(count),
  cycles: count,
  hubs: count,
  hotspots: count,
  internalLeaks: count,
  /** Dependencies in this view that the map leaves out to stay readable. */
  undrawnDeps: count,
  /** Every area in this view, drawn or not, and how many of them the map leaves out. */
  areas: optional(count),
  hiddenAreas: optional(count),
  boundaryViolations: count,
  stableViolations: optional(count),
  duplicates: optional(count),
  duplicatesTotal: optional(count),
  omittedFiles: optional(count),
  semanticIssues: optional(count),
  splitConcerns: optional(count),
  mixedResponsibilities: optional(count),
  conflictingRules: optional(count),
  uncoveredFolders: count,
  concerns: optional(count),
  concernsWithIssues: optional(count),
});
export type ArchifyDiagramStats = Infer<typeof archifyDiagramStats>;

export const archifyDiagramView = object({
  status: oneOf(['ready', 'scanning', 'empty', 'error']),
  scannedAt: nullable(time),
  commitSha: nullable(shortText(64)),
  scanMs: nullable(count),
  language: nullable(shortText(32)),
  /** Languages shown by folder only, and why their dependencies are missing. */
  unreadLanguages: optional(limited(object({ language: shortText(32), files: count, reason: freeText(300) }), 16)),
  error: nullable(freeText(512)),
  scopeId: nullable(shortText(200)),
  focusId: nullable(shortText(200)),
  driftMode: optional(boolean()),
  drift: optional(nullable(archifyDriftSummary)),
  stage2: optional(nullable(archifyStage2Progress)),
  stats: archifyDiagramStats,
  viewBox: point,
  enclosures: limited(archifyEnclosure, 64),
  boxes: limited(archifyBox, 120),
  routes: limited(archifyRoute, 300),
  /** Areas the map leaves out, largest first. Asking for one as `focusId` draws it with its neighbours. */
  otherAreas: optional(limited(object({ id: shortText(200), label: shortText(160), fileCount: count }), ARCHIFY_LIMITS.otherAreas)),
  concerns: optional(limited(archifyConcernView, 60)),
  suggestedQuestions: limited(archifySuggestedQuestion, 8),
});
export type ArchifyDiagramView = Infer<typeof archifyDiagramView>;

const archifyFinding = object({
  id: shortText(200),
  code: shortText(120),
  category: archifyFindingCategory,
  severity: oneOf(['error', 'warning', 'info']),
  title: shortText(FINDING.title),
  summary: freeText(FINDING.summary),
  whyItMatters: optional(nullable(freeText(FINDING.whyItMatters))),
  howToFix: freeText(FINDING.howToFix),
  verify: optional(nullable(freeText(FINDING.verify))),
  provenance: optional(oneOf(['static', 'static+ai', 'ai'])),
  isNew: optional(boolean()),
  status: oneOf(['open', 'ignored']),
  ignoreReason: nullable(freeText(260)),
  expiresAt: nullable(time),
  boxIds: limited(shortText(200), FINDING.boxes),
  edgeIds: limited(shortText(240), FINDING.edges),
  where: limited(archifyFindingLocation, FINDING.where),
  proposal: optional(nullable(object({
    job: shortText(240),
    path: shortText(400),
  }))),
});
export type ArchifyFinding = Infer<typeof archifyFinding>;

export const archifyFindingsPage = object({
  items: limited(archifyFinding, 50),
  total: count,
  nextCursor: nullable(shortText(256)),
});
export type ArchifyFindingsPage = Infer<typeof archifyFindingsPage>;

const explainerCitation = object({
  file: freeText(400),
  line: count,
  endLine: optional(nullable(count)),
  label: optional(nullable(freeText(160))),
});

const explainerNode = object({
  id: shortText(200),
  label: shortText(160),
  sublabel: optional(nullable(freeText(160))),
  kind: shortText(48),
  ...rect.shape,
  lane: optional(nullable(shortText(120))),
});

const explainerEdge = object({
  id: shortText(240),
  from: shortText(200),
  to: shortText(200),
  label: optional(nullable(freeText(160))),
  variant: optional(oneOf(['default', 'emphasis', 'dashed', 'warning', 'destructive'])),
  points: limited(point, 64),
  labelRect: optional(nullable(labelRect)),
});

const explainerArchitectureDiagram = object({
  kind: literal('architecture'),
  viewBox: point,
  enclosures: limited(archifyEnclosure, 32),
  nodes: limited(explainerNode, 40),
  edges: limited(explainerEdge, 80),
});

const explainerWorkflowDiagram = object({
  kind: literal('workflow'),
  viewBox: point,
  lanes: limited(object({ id: shortText(120), label: shortText(EXPLAINER.node.layer), y: coord, height: coord }), EXPLAINER.nodes),
  nodes: limited(explainerNode, 40),
  edges: limited(explainerEdge, 80),
});

const explainerSequenceDiagram = object({
  kind: literal('sequence'),
  viewBox: point,
  participants: limited(object({
    id: shortText(EXPLAINER.node.id),
    label: shortText(EXPLAINER.node.label),
    sublabel: optional(nullable(freeText(EXPLAINER.node.sublabel))),
    kind: shortText(48),
    x: coord,
    y: coord,
    width: coord,
    height: coord,
    lifelineX: coord,
    lifelineTop: coord,
    lifelineBottom: coord,
  }), EXPLAINER.nodes),
  messages: limited(object({
    id: shortText(EXPLAINER.edge.id),
    from: shortText(EXPLAINER.node.id),
    to: shortText(EXPLAINER.node.id),
    label: shortText(EXPLAINER.edge.label),
    y: coord,
    fromX: coord,
    toX: coord,
    kind: oneOf(['sync', 'return', 'async', 'self']),
  }), EXPLAINER.edges),
});

const explainerDiagram = discriminated(
  'kind',
  explainerArchitectureDiagram,
  explainerWorkflowDiagram,
  explainerSequenceDiagram,
);
export type ExplainerDiagram = Infer<typeof explainerDiagram>;

const explainerStep = object({
  id: shortText(120),
  index: count,
  title: shortText(EXPLAINER.stepTitle),
  detail: freeText(EXPLAINER.stepDetail),
  highlightIds: limited(shortText(200), EXPLAINER.highlights),
  highlightEdgeIds: limited(shortText(240), EXPLAINER.highlights),
  citation: optional(nullable(object({
    file: freeText(400),
    line: count,
    endLine: optional(nullable(count)),
    snippet: freeText(1600),
  }))),
});
export type ExplainerStep = Infer<typeof explainerStep>;

const explainerComparison = object({
  title: shortText(EXPLAINER.comparisonTitle),
  columns: limited(shortText(EXPLAINER.column), EXPLAINER.columns),
  rows: limited(object({
    label: shortText(EXPLAINER.row),
    cells: limited(object({
      text: freeText(EXPLAINER.cell),
      tone: optional(oneOf(['good', 'caution', 'neutral'])),
    }), EXPLAINER.columns),
  }), EXPLAINER.rows),
});
export type ExplainerComparison = Infer<typeof explainerComparison>;

const explainerFollowUp = object({
  label: shortText(EXPLAINER.label),
  question: shortText(EXPLAINER.question),
  target: optional(nullable(archifyTargetRef)),
  diagramKind: optional(oneOf(['auto', 'architecture', 'sequence', 'workflow'])),
});
export type ExplainerFollowUp = Infer<typeof explainerFollowUp>;

export const archifyExplainTurn = object({
  question: shortText(EXPLAINER.question),
  conclusion: freeText(EXPLAINER.conclusion),
  files: limited(freeText(400), 12),
});
export type ArchifyExplainTurn = Infer<typeof archifyExplainTurn>;

export const archifyExplainer = object({
  question: shortText(EXPLAINER.question),
  conclusion: freeText(EXPLAINER.conclusion),
  bullets: limited(object({
    text: freeText(EXPLAINER.bullet),
    citations: limited(explainerCitation, EXPLAINER.citations),
  }), EXPLAINER.bullets),
  diagram: explainerDiagram,
  steps: limited(explainerStep, EXPLAINER.steps),
  comparison: nullable(explainerComparison),
  caveats: limited(freeText(EXPLAINER.caveat), EXPLAINER.caveats),
  followUps: limited(explainerFollowUp, EXPLAINER.followUps),
  leadFixDraft: freeText(EXPLAINER.leadFixDraft),
});
export type ArchifyExplainer = Infer<typeof archifyExplainer>;

export const archifyScanResult = object({
  status: oneOf(['ready', 'scanning', 'error']),
  scannedAt: nullable(time),
  scanMs: nullable(count),
  modules: count,
  findings: count,
});
export type ArchifyScanResult = Infer<typeof archifyScanResult>;

export const archifyFindingDecisionResult = object({
  findingId: shortText(200),
  status: oneOf(['open', 'ignored']),
  ignoreReason: nullable(freeText(260)),
  expiresAt: nullable(time),
});
export type ArchifyFindingDecisionResult = Infer<typeof archifyFindingDecisionResult>;
