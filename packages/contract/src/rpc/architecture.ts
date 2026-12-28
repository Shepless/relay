import { anyOf, array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Infer } from '../schema';
import { architectureAuditScheduleSchema as architectureAuditSchedule } from '../architecture-schedule';
import { count, procedure, runner, stepSlotConfig, timestamp } from './common';

export const ARCHITECTURE_WINDOW_DAYS = [7, 30, 90] as const;
export type ArchitectureWindowDays = (typeof ARCHITECTURE_WINDOW_DAYS)[number];
export const ARCHITECTURE_FINDING_AREAS = ['bug', 'structure'] as const;

const windowDays = anyOf(literal(7), literal(30), literal(90));
const tone = oneOf(['calm', 'watch', 'trouble']);
const findingKind = oneOf([
  'too_much_in_one_file',
  'hard_to_change_safely',
  'split_across_files',
  'mixed_responsibilities',
  'circular_imports',
  'outdated_doc',
  'pattern_drift',
  'duplicated_logic',
  'boundary_leak',
  'built_twice',
  'over_complicated',
  'poor_approach',
  'competing_approaches',
  'wrong_place',
  'fragile',
]);
export type ArchitectureFindingKind = Infer<typeof findingKind>;
const findingSeverity = oneOf(['trouble', 'watch', 'info']);
export type ArchitectureFindingSeverity = Infer<typeof findingSeverity>;
const findingSource = oneOf(['static', 'architect']);
const roleKind = oneOf(['internal', 'external', 'shared']);
const patternStatus = oneOf(['good', 'rethink', 'mixed']);
export type ArchitecturePatternStatus = Infer<typeof patternStatus>;
const findingArea = oneOf(ARCHITECTURE_FINDING_AREAS);
export type ArchitectureFindingArea = Infer<typeof findingArea>;

const architectureFileMetric = object({
  path: string(1),
  name: string(1),
  partId: string(1),
  folder: string(),
  lines: count,
  complexity: count,
  edits: count,
  failedBuilds: count,
  imports: array(string(1)),
  importedByCount: count,
  tone,
  subtitle: string(),
});

const architectureFolderSummary = object({
  folder: string(1),
  label: string(1),
  fileCount: count,
  troubleCount: count,
  watchCount: count,
  tone,
  topFiles: array(architectureFileMetric),
});

const architecturePart = object({
  id: string(1),
  name: string(1),
  path: string(1),
  fileCount: count,
  totalLines: count,
  troubleCount: count,
  watchCount: count,
  tone,
  statusLabel: string(),
  summary: string(),
  overview: optional(string()),
  topFiles: array(architectureFileMetric),
  keyFiles: optional(array(architectureFileMetric)),
  folderSummaries: optional(array(architectureFolderSummary)),
});

const architectureLink = object({
  from: string(1),
  to: string(1),
  count,
  busy: boolean(),
});

const architectureCoChangeGroup = object({
  primaryFile: string(1),
  files: array(string(1)),
  sharedCommits: count,
  totalCommits: count,
  affinity: number({ min: 0, max: 1 }),
  label: string(),
  detail: string(),
});

const architectureOutdatedDoc = object({
  path: string(1),
  title: string(),
  reason: string(),
  detail: string(),
  daysOld: count,
});

const architectureFinding = object({
  key: string(1),
  kind: findingKind,
  label: string(),
  severity: findingSeverity,
  subject: string(),
  path: string(1),
  partId: nullable(string(1)),
  why: string(),
  stats: string(),
  linkedFiles: array(string(1)),
  actionLabel: oneOf(['Fix with Lead', 'Update with Lead']),
  keptAsIs: boolean(),
  note: optional(nullable(string())),
  source: optional(findingSource),
  quote: optional(string()),
  quoteLine: optional(count),
  costToOwner: optional(string()),
  simplerAlternative: optional(string()),
  status: optional(oneOf(['open', 'may_be_fixed'])),
  /** Which of the two issue groups this is; absent ones are classified by `findingAreaOf`. */
  area: optional(findingArea),
  /** Further code sites, each quoted from its file, that the finding rests on. */
  support: optional(refine(
    array(object({ path: string(1), quote: string(1), quoteLine: count })),
    (sites) => (sites.length >= 1 && sites.length <= 2 ? null : 'expected 1 or 2 sites'),
  )),
  refactor: optional(object({ preserve: string(1), firstStep: string(1), check: string(1) })),
});

const STRUCTURE_KINDS: ReadonlySet<Infer<typeof findingKind>> = new Set([
  'built_twice', 'over_complicated', 'competing_approaches', 'wrong_place', 'mixed_responsibilities', 'boundary_leak',
]);

/** Whether a finding is a reliability defect or a design issue. Null when neither is clear, such as for scan facts
 *  or the `poor_approach` of an older review. */
export function findingAreaOf(finding: Pick<Infer<typeof architectureFinding>, 'kind' | 'area'>): ArchitectureFindingArea | null {
  if (finding.area) return finding.area;
  if (finding.kind === 'fragile') return 'bug';
  return STRUCTURE_KINDS.has(finding.kind) ? 'structure' : null;
}

const architectureTier = object({
  id: string(1),
  order: count,
  label: string(1),
  subtitle: string(),
});

const architectureRoleBound = object({
  label: string(1),
  detail: optional(nullable(string())),
});

const architectureRoleFlowStep = object({
  order: count,
  title: string(1),
  summary: string(),
  file: nullable(string(1)),
  tone: optional(tone),
});

const architectureSubModule = object({
  name: string(1),
  path: optional(string(1)),
  fileCount: count,
  summary: optional(string()),
});

const architectureRole = object({
  id: string(1),
  tierId: string(1),
  kind: roleKind,
  optional: boolean(),
  name: string(1),
  summary: string(),
  overview: optional(string()),
  paths: array(string(1)),
  owns: array(architectureRoleBound),
  staysOutOf: array(architectureRoleBound),
  flowSteps: array(architectureRoleFlowStep),
  patternIds: array(string(1)),
  troubleCount: count,
  watchCount: count,
  tone,
  statusLabel: string(),
  partId: optional(nullable(string(1))),
  subModules: optional(array(architectureSubModule)),
});

/** A string of 1 to `max` characters. */
const shortText = (max: number) => refine(string(1), (value) => (value.length <= max ? null : `expected at most ${max} characters`));

/** Role and journey IDs are slugs of at most 48 characters; a flow ID may be two role IDs joined by `->`. */
const slugId = shortText(48);

/** One "How it works" walkthrough; a step's number is its position. A hop names the role and flow it leads to. */
const architectureJourney = object({
  id: slugId,
  title: shortText(48),
  steps: refine(
    array(object({ roleId: slugId, toRoleId: optional(slugId), flowId: optional(shortText(98)), summary: shortText(120) })),
    (steps) => (steps.length >= 2 && steps.length <= 6 ? null : 'expected 2 to 6 steps'),
  ),
});

const architectureJourneys = refine(array(architectureJourney), (journeys) => {
  if (journeys.length > 4) return 'expected at most 4 journeys';
  return new Set(journeys.map((journey) => journey.id)).size === journeys.length ? null : 'expected unique journey IDs';
});

const architectureFlow = object({
  id: string(1),
  fromRoleId: string(1),
  toRoleId: string(1),
  label: string(1),
  busy: boolean(),
  dashed: optional(boolean()),
  count: optional(count),
  verified: optional(boolean()),
  kind: optional(oneOf(['import', 'runtime'])),
});

const architecturePattern = object({
  id: string(1),
  category: string(1),
  title: string(1),
  rule: string(),
  files: array(string(1)),
  status: patternStatus,
  driftCount: count,
  driftingFiles: array(string(1)),
  /** The software design pattern's engineering name, such as Adapter or State Machine. */
  patternKind: optional(string(1)),
  implementations: optional(array(string(1))),
  interfaceFiles: optional(array(string(1))),
  usedBy: optional(array(string(1))),
  driftNote: optional(string()),
});

const architecturePatternSummary = object({
  goodCount: count,
  rethinkCount: count,
  mixedCount: count,
  totalCount: count,
});

const architectureHistoryPoint = object({
  scannedAt: timestamp,
  commitSha: nullable(string()),
  healthPct: number({ integer: true, min: 0, max: 100 }),
  watchPct: number({ integer: true, min: 0, max: 100 }),
  troublePct: number({ integer: true, min: 0, max: 100 }),
  troubleCount: count,
  watchCount: count,
  findingCount: optional(count),
  fileCount: count,
});

const architectureCheckingFile = object({
  path: string(1),
  name: string(1),
  status: oneOf(['pending', 'checking', 'done', 'failed']),
});

const architectureCheckingStep = object({
  id: string(1),
  label: string(1),
  status: oneOf(['pending', 'running', 'done', 'failed']),
  detail: optional(nullable(string())),
});

const reviewDepth = oneOf(['fast', 'deep']);

/** A model ID of at most 256 UTF-8 bytes: an oversized one is refused, never truncated into another identity. */
const modelId = refine(string(1), (value) => {
  let bytes = 0;
  for (const char of value) {
    const point = char.codePointAt(0)!;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes <= 256 ? null : 'expected at most 256 bytes';
});
const auditSlot = refine(stepSlotConfig, (slot) => {
  const checked = modelId.safeParse(slot.model);
  return checked.ok ? null : checked.issues[0]!.message;
});
/** The model that actually ran one side of a Deep audit. */
const auditRoute = object({ runner, model: modelId });
const auditRole = oneOf(['architect', 'reader']);

const planId = refine(string(), (value) => (/^[0-9a-f]{64}$/.test(value) ? null : 'expected 64 lowercase hex digits'));
/** One-run model picks for a Deep audit; omitted ones inherit, so null is refused. */
const deepModels = { architectModel: optional(auditSlot), readerModel: optional(auditSlot) };

/** Why the fields of an `analyze` do not go together, or null: model picks and a plan belong to a Deep audit alone. */
export function deepOptionsProblem(asked: {
  readonly depth?: 'fast' | 'deep' | undefined; readonly architectModel?: unknown; readonly readerModel?: unknown; readonly planId?: unknown;
}): string | null {
  if (asked.depth === 'deep') return null;
  const given = (['architectModel', 'readerModel', 'planId'] as const).filter((field) => asked[field] !== undefined);
  return given.length === 0 ? null : `${given.join(', ')}: only a Deep audit (depth "deep") takes ${given.length === 1 ? 'this' : 'these'}.`;
}

/** What a Deep audit would read and cost, answered before any model is started. */
const architectureDeepPlan = object({
  state: oneOf(['ready', 'confirm', 'blocked', 'current']),
  /** What a confirmed start quotes back, so it cannot spend on a plan that has since changed. */
  planId: nullable(planId),
  reason: nullable(shortText(240)),
  commitSha: nullable(string(1)),
  files: count,
  sourceBytes: count,
  chunks: count,
  savedChunks: count,
  readerStarts: count,
  architectStarts: count,
  maxParallel: count,
  maxChunks: count,
  automaticMaxChunks: count,
  architect: nullable(auditSlot),
  reader: nullable(auditSlot),
});

/** What the last Deep audit covered at its own commit, and the two models it ran on; a role that never ran is null. */
const architectureDeepAudit = object({
  version: literal(2),
  commitSha: string(1),
  windowDays,
  state: oneOf(['partial', 'complete']),
  files: count,
  covered: count,
  chunks: count,
  completedChunks: count,
  omittedFindings: count,
  architect: nullable(auditRoute),
  reader: nullable(auditRoute),
});

/** Live progress of a Deep audit's folder groups; `role` is the model side currently working. */
const architectureAuditProgress = object({
  chunks: count,
  completedChunks: count,
  activeReaders: count,
  covered: count,
  files: count,
  role: auditRole,
});

const architectureCheckingProgress = object({
  active: boolean(),
  total: count,
  done: count,
  files: array(architectureCheckingFile),
  startedAt: nullable(timestamp),
  error: nullable(string()),
  steps: optional(array(architectureCheckingStep)),
  progressPct: optional(number({ integer: true, min: 0, max: 100 })),
  /** How the running (or last run) review was started, and the model it was routed to. */
  depth: optional(reviewDepth),
  runner: optional(string(1)),
  model: optional(string(1)),
  effort: optional(nullable(string())),
  audit: optional(architectureAuditProgress),
});

const architectureReviewMeta = object({
  reviewCommitId: nullable(string()),
  reviewedAt: timestamp,
  model: nullable(string()),
  systemSummary: string(),
  /** Absent on reviews stored before depths and read coverage were recorded. */
  depth: optional(reviewDepth),
  /** Unique scanned files the AI opened during this review. */
  filesRead: optional(count),
  /** Scanned files any review has opened and that have not changed since, so audits add up. */
  filesAudited: optional(count),
  deepAudit: optional(architectureDeepAudit),
});

const architectureView = object({
  enabled: boolean(),
  /** Whether merges may start the daily Deep audit and the quick re-checks between, and when an audit last started. */
  autoRefresh: boolean(),
  lastAutoRefreshAt: nullable(timestamp),
  /** When the Deep audit runs on its own, and when a time-based schedule is next due (null for manual and event schedules). */
  schedule: architectureAuditSchedule,
  nextRunAt: nullable(timestamp),
  hasSnapshot: boolean(),
  commitSha: nullable(string()),
  reviewCommitId: nullable(string()),
  historyUnavailable: boolean(),
  hasBuildHistory: optional(boolean()),
  truncated: boolean(),
  windowDays,
  scannedAt: nullable(timestamp),
  fileCount: count,
  /** Scanned files that are not tests: what audit coverage is measured against. */
  auditableFileCount: optional(count),
  healthPct: number({ integer: true, min: 0, max: 100 }),
  watchPct: number({ integer: true, min: 0, max: 100 }),
  troublePct: number({ integer: true, min: 0, max: 100 }),
  troubleCount: count,
  watchCount: count,
  cycleCount: count,
  cycles: array(array(string(1))),
  outdatedDocCount: count,
  outdatedDocs: array(architectureOutdatedDoc),
  changedFiles: count,
  changedFilesSinceReview: count,
  changedPathsSinceReview: array(string(1)),
  systemSummary: nullable(string()),
  review: nullable(architectureReviewMeta),
  parts: array(architecturePart),
  links: array(architectureLink),
  tiers: optional(array(architectureTier)),
  roles: optional(array(architectureRole)),
  flows: optional(array(architectureFlow)),
  journeys: optional(architectureJourneys),
  patterns: optional(array(architecturePattern)),
  patternSummary: optional(architecturePatternSummary),
  coChangeGroups: array(architectureCoChangeGroup),
  findings: array(architectureFinding),
  /** Open findings of each area across the whole project, whatever `area` filtered `findings` to. */
  bugCount: optional(count),
  structureCount: optional(count),
  history: array(architectureHistoryPoint),
  checking: architectureCheckingProgress,
  deepPlan: optional(architectureDeepPlan),
});

/** Codebase architecture health map: cached zero-token snapshots, incremental AI plain-English review, and "Keep as-is" toggles. */
export const ARCHITECTURE_PROCEDURES = {
  'architecture.get': procedure(
    object({ windowDays: optional(windowDays), area: optional(findingArea) }),
    architectureView,
  ),
  'architecture.act': procedure(
    discriminated(
      'op',
      object({ op: literal('scan'), windowDays: optional(windowDays) }),
      // What a Deep audit would read and cost, answered in `deepPlan` without starting a model.
      object({ op: literal('planDeep'), windowDays: optional(windowDays), ...deepModels }),
      object({ op: literal('analyze'), depth: optional(reviewDepth), windowDays: optional(windowDays), ...deepModels, planId: optional(planId) }),
      object({ op: literal('cancel'), windowDays: optional(windowDays) }),
      object({ op: literal('keepAsIs'), findingKey: string(1), keptAsIs: boolean(), note: optional(nullable(string())), windowDays: optional(windowDays) }),
      object({ op: literal('setEnabled'), enabled: boolean(), windowDays: optional(windowDays) }),
      object({ op: literal('setSchedule'), schedule: architectureAuditSchedule, windowDays: optional(windowDays) }),
      object({ op: literal('setAutoRefresh'), enabled: boolean(), windowDays: optional(windowDays) }),
    ),
    architectureView,
  ),
} as const;
