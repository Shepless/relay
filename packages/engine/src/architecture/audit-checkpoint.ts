// What a partly finished Deep audit saves so a retry runs only what is missing. Version 1 is one blob of pass answers,
// named by the snapshot. Version 2 is a journal (`audit-journal.ts`) of one header and one content-keyed slot per answer.
import type { StepSlotConfig } from '@relay-v3/contract';
import type { BlobStore } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import type { ParsedBlueprintResponse } from './blueprint';
import type { ArchitectureCandidate } from './candidates';
import { splitAccepted, type QualityReviewReply, type Suppressions } from './quality-review';
import type { ArchitectureReviewData, ArchitectureSemanticFinding } from './review';
import type { QualityPass } from './deep-review';

const CHECKPOINT_VERSION = 1;

/** One finished pass's answer, at its place in the plan. */
export interface PassAnswer { readonly reply: QualityReviewReply; readonly model: string | null }

/** What has to be unchanged for saved answers to be used again. */
interface CheckpointIdentity {
  readonly commitSha: string;
  readonly windowDays: number;
  readonly scannerVersion: number;
  /** The reviewer's own version. */
  readonly blueprintVersion: number;
}

export interface AuditBaseline {
  readonly findings: readonly ArchitectureSemanticFinding[];
  readonly patterns: NonNullable<ArchitectureReviewData['patterns']>;
}

export interface AuditCheckpoint extends CheckpointIdentity {
  /** {@link passKey} of every planned pass, in order. */
  readonly plan: readonly string[];
  readonly baseline: AuditBaseline;
  readonly slots: readonly (PassAnswer & { readonly index: number })[];
}

/** The pass a project without parts gets has no label of its own. */
export const passKey = ({ focus }: QualityPass): string => focus?.label ?? 'whole-project';

export const baselineOf = (review: ArchitectureReviewData | null): AuditBaseline =>
  ({ findings: review?.semanticFindings ?? [], patterns: review?.patterns ?? [] });

type Claim = QualityReviewReply['findings'][number];

/** Only what the model claimed: a verified claim also carries whole source files, which are never saved. */
function claimOf(claim: Claim): Claim {
  const { kind, severity, path, symbol, quote, quoteLine, why, costToOwner, simplerAlternative, linkedFiles, area, support, refactor } = claim;
  return {
    kind, severity, path, symbol, quote, quoteLine, why, costToOwner, simplerAlternative, linkedFiles,
    ...(area ? { area } : {}), ...(refactor ? { refactor } : {}),
    ...(support ? { support: support.map((site) => ({
      path: site.path, quote: site.quote, quoteLine: site.quoteLine, ...(site.symbol ? { symbol: site.symbol } : {}),
    })) } : {}),
  };
}

export function serializeCheckpoint(checkpoint: AuditCheckpoint): string {
  const slots = [...checkpoint.slots]
    .sort((a, b) => a.index - b.index)
    .map(({ index, model, reply }) => ({ index, model, reply: { ...reply, findings: reply.findings.map(claimOf) } }));
  return JSON.stringify({ version: CHECKPOINT_VERSION, ...checkpoint, slots });
}

const isSlot = (slot: AuditCheckpoint['slots'][number], passes: number): boolean =>
  Number.isInteger(slot?.index) && slot.index >= 0 && slot.index < passes
  && Array.isArray(slot.reply?.findings) && Array.isArray(slot.reply.approaches);

function problemWith(saved: AuditCheckpoint & { readonly version?: number }, expected: CheckpointIdentity): string | null {
  if (saved.version !== CHECKPOINT_VERSION) return 'unknown format';
  const changed = (Object.keys(expected) as (keyof CheckpointIdentity)[]).find((key) => saved[key] !== expected[key]);
  if (changed) return `${changed} changed`;
  const whole = Array.isArray(saved.plan) && Array.isArray(saved.slots) && Array.isArray(saved.baseline?.findings)
    && Array.isArray(saved.baseline.patterns) && saved.slots.every((slot) => isSlot(slot, saved.plan.length));
  return whole ? null : 'damaged contents';
}

/** Says why saved answers are not being used; the audit then asks every pass again. */
export const rejectCheckpoint = (reason: unknown): null => {
  console.warn('relay-engine: the saved Deep audit answers cannot be reused, asking every pass again:', reason);
  return null;
};

/** The saved answers at `hash`, or null when they are lost, damaged or from another commit, window or version. */
export function readCheckpoint(blobs: BlobStore, hash: string, expected: CheckpointIdentity): AuditCheckpoint | null {
  try {
    const saved = JSON.parse(blobs.read(hash)) as AuditCheckpoint;
    const problem = problemWith(saved, expected);
    return problem ? rejectCheckpoint(problem) : saved;
  } catch (error) {
    return rejectCheckpoint(error);
  }
}

/**
 * The review a resumed audit asks and merges against: the quality results from before the audit began, as the same
 * objects throughout, plus anything the owner has accepted since.
 */
export function baselineReview(
  current: ArchitectureReviewData, { findings, patterns }: AuditBaseline, suppressions: Suppressions,
): ArchitectureReviewData {
  const known = new Set(findings.map((finding) => finding.key));
  const accepted = splitAccepted(current.semanticFindings ?? [], suppressions).accepted.filter(({ key }) => !known.has(key));
  return { ...current, semanticFindings: [...findings, ...accepted], patterns };
}

const JOURNAL_VERSION = 2;
const MAX_HEADER_BYTES = 2 * 1024 * 1024;
const MAX_SLOT_BYTES = 128 * 1024;

type SlotKind = 'map' | 'reader' | 'seams' | 'structure' | 'synthesis';

type PlannedSlot =
  | { readonly kind: 'reader'; readonly partId: string | null; readonly files: readonly { readonly path: string; readonly digest: string }[] }
  | { readonly kind: Exclude<SlotKind, 'reader'> };

/** Everything a Deep audit is asked with, frozen when it starts so that a retry asks the same. */
export interface AuditHeader {
  readonly commitSha: string;
  readonly windowDays: 7 | 30 | 90;
  readonly versions: {
    readonly scanner: number; readonly blueprint: number; readonly planner: number; readonly prompt: number; readonly verifier: number;
  };
  readonly routes: { readonly architect: StepSlotConfig; readonly reader: StepSlotConfig };
  readonly profile: { readonly sourceBytes: number; readonly promptBytes: number };
  /** In the order they run: map, Readers, seams, structure, synthesis. */
  readonly passes: readonly PlannedSlot[];
  readonly baseline: AuditBaseline;
  readonly priorIds: readonly string[];
  readonly changedPaths: readonly string[];
  readonly candidates: readonly ArchitectureCandidate[];
}

/** A Reader's or a final check's claims. */
export interface ClaimsReply extends QualityReviewReply {
  readonly receipts?: readonly string[];
  readonly priorVerdicts?: readonly { readonly id: string; readonly status: 'still_present' | 'resolved' | 'uncertain' }[];
}

interface SelectionReply {
  readonly keepFindings: readonly string[];
  readonly keepApproaches: readonly string[];
  readonly duplicates: readonly { readonly id: string; readonly into: string }[];
  readonly reject: readonly string[];
}

type SlotReply = ClaimsReply | SelectionReply | ParsedBlueprintResponse;

export interface SlotAnswer {
  /** What actually answered. */
  readonly route: StepSlotConfig;
  readonly reply: SlotReply;
}

const sortedKeys = (_: string, value: unknown): unknown => (value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);

/** The same text for the same value, however its objects were built. */
const canonical = (value: unknown): string => JSON.stringify(value, sortedKeys);
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const digestOf = (value: unknown): string => sha256(canonical(value));

/** A Reader is named by what it is given; the others by kind until the answers they build on exist. */
const plannedName = (pass: PlannedSlot, prompt: number): string => (pass.kind === 'reader'
  ? digestOf(['reader', pass.partId, pass.files.map(({ path, digest }) => [path, digest]), prompt]) : pass.kind);

const plannedNames = ({ passes, versions }: AuditHeader): string[] => passes.map((pass) => plannedName(pass, versions.prompt));

export const planIdOf = (header: AuditHeader): string =>
  digestOf({ version: JOURNAL_VERSION, header, planned: plannedNames(header) });

/**
 * What saved answers depend on. The rest of the header (earlier results, changes, candidates) is read back from the
 * journal, and so is the decision to draw the map, which a rescan may no longer find due once the map is saved.
 */
export const resumeIdentity = (header: AuditHeader): string => {
  const { commitSha, windowDays, versions, routes, profile } = header;
  return canonical({ commitSha, windowDays, versions, routes, profile, planned: plannedNames(header).filter((name) => name !== 'map') });
};

const UPSTREAM: Readonly<Record<Exclude<SlotKind, 'reader'>, readonly SlotKind[]>> = {
  map: [], seams: ['map', 'reader'], structure: ['map', 'reader'], synthesis: ['map', 'reader', 'seams', 'structure'],
};

/** The key of the slot at `index`, or null while an answer it builds on is missing. `answers` aligns with the passes. */
export function slotKey(header: AuditHeader, index: number, answers: readonly (SlotAnswer | undefined)[]): string | null {
  const pass = header.passes[index]!;
  if (pass.kind === 'reader') return plannedName(pass, header.versions.prompt);
  const needed = header.passes.flatMap((other, at) => (UPSTREAM[pass.kind].includes(other.kind) ? [answers[at]] : []));
  if (needed.includes(undefined)) return null;
  return digestOf([pass.kind, ...needed.map((answer) => digestOf(answer!.reply))]);
}

type Approach = QualityReviewReply['approaches'][number];

const approachOf = (approach: Approach): Approach => {
  const { id, category, title, rule, files, status, driftCount, driftingFiles, patternKind, implementations, interfaceFiles, usedBy, driftNote } = approach;
  // Absent optional fields stay absent once written as JSON.
  return { id, category, title, rule, files, status, driftCount, driftingFiles, patternKind, implementations, interfaceFiles, usedBy, driftNote } as Approach;
};

/** Only the named fields of a reply: never source or anything a verifier cached on it. */
function sanitized(kind: SlotKind, reply: SlotReply): SlotReply {
  if (kind === 'map') {
    const { systemSummary, parts, findings, tiers, roles, flows, journeys } = reply as ParsedBlueprintResponse;
    return { systemSummary, parts, findings, tiers, roles, flows, journeys };
  }
  if (kind === 'synthesis') {
    const { keepFindings, keepApproaches, duplicates, reject } = reply as SelectionReply;
    return { keepFindings, keepApproaches, duplicates: duplicates.map(({ id, into }) => ({ id, into })), reject };
  }
  const { findings, approaches, structureOnly, receipts, priorVerdicts } = reply as ClaimsReply;
  return {
    findings: findings.map(claimOf), approaches: approaches.map(approachOf),
    ...(structureOnly ? { structureOnly } : {}), ...(receipts ? { receipts } : {}),
    ...(priorVerdicts ? { priorVerdicts: priorVerdicts.map(({ id, status }) => ({ id, status })) } : {}),
  };
}

const LISTS: Readonly<Record<SlotKind, readonly string[]>> = {
  map: ['tiers', 'roles', 'flows', 'journeys'],
  reader: ['findings', 'approaches'], seams: ['findings', 'approaches'], structure: ['findings', 'approaches'],
  synthesis: ['keepFindings', 'keepApproaches', 'duplicates', 'reject'],
};

/** What a slot has to be to count for its place in the plan. */
export interface SlotPlace {
  readonly header: AuditHeader;
  readonly planId: string;
  readonly index: number;
  readonly key: string;
}

const routeFor = ({ routes }: AuditHeader, kind: SlotKind): StepSlotConfig => (kind === 'reader' ? routes.reader : routes.architect);
const ownedBy = (pass: PlannedSlot): string[] => (pass.kind === 'reader' ? pass.files.map((file) => file.path) : []);

function slotProblem({ route, reply }: SlotAnswer, { header, index }: SlotPlace): string | null {
  const pass = header.passes[index]!;
  const planned = routeFor(header, pass.kind);
  if (route?.runner !== planned.runner || route.model !== planned.model) return 'answered by another model';
  const fields = (reply ?? {}) as unknown as Record<string, unknown>;
  if (!LISTS[pass.kind].every((field) => Array.isArray(fields[field]))) return 'damaged reply';
  if (pass.kind !== 'reader') return null;
  const owned = new Set(ownedBy(pass));
  return (reply as ClaimsReply).findings.every((finding) => owned.has(finding.path)) ? null : 'a claim outside its files';
}

function bounded(text: string, limit: number): string {
  if (Buffer.byteLength(text) > limit) throw new Error(`A Deep audit journal entry is larger than ${limit} bytes.`);
  return text;
}

/** The stored text of one answer, and the answer as it will be read back. Throws on one that could not be restored. */
export function serializeSlot(place: SlotPlace, { route, reply }: SlotAnswer): { readonly content: string; readonly answer: SlotAnswer } {
  const { header, planId, index, key } = place;
  const pass = header.passes[index]!;
  const claimed = { route, reply: sanitized(pass.kind, reply) };
  const problem = slotProblem(claimed, place);
  if (problem) throw new Error(`A Deep audit answer cannot be saved: ${problem}.`);
  const content = bounded(JSON.stringify({
    version: JOURNAL_VERSION, planId, key, kind: pass.kind, coveredPaths: ownedBy(pass), ...claimed,
  }), MAX_SLOT_BYTES);
  const saved = JSON.parse(content) as SlotAnswer;
  return { content, answer: { route: saved.route, reply: saved.reply } };
}

/** The content of a journal blob, refused when it is oversized or no longer what its hash names. */
function journalBlob(blobs: BlobStore, hash: string, limit: number): unknown {
  const content = bounded(blobs.read(hash), limit);
  if (sha256(content) !== hash) throw new Error('A Deep audit journal entry no longer matches its hash.');
  return JSON.parse(content);
}

export function readSlot(blobs: BlobStore, hash: string, place: SlotPlace): SlotAnswer | null {
  try {
    const saved = journalBlob(blobs, hash, MAX_SLOT_BYTES) as SlotAnswer & {
      version: number; planId: string; key: string; kind: SlotKind; coveredPaths: string[];
    };
    const pass = place.header.passes[place.index]!;
    const expected = [JOURNAL_VERSION, place.planId, place.key, pass.kind, ownedBy(pass)];
    const found = [saved.version, saved.planId, saved.key, saved.kind, saved.coveredPaths];
    const problem = canonical(found) === canonical(expected) ? slotProblem(saved, place) : 'belongs to another place in the plan';
    return problem ? rejectCheckpoint(problem) : { route: saved.route, reply: saved.reply };
  } catch (error) {
    return rejectCheckpoint(error);
  }
}

export const serializeHeader = (header: AuditHeader): string =>
  bounded(JSON.stringify({ version: JOURNAL_VERSION, header }), MAX_HEADER_BYTES);

/** The frozen header at `hash`, or null when it is lost or no longer the one `planId` names. */
export function readHeader(blobs: BlobStore, hash: string, planId: string): AuditHeader | null {
  try {
    const saved = journalBlob(blobs, hash, MAX_HEADER_BYTES) as { version: number; header: AuditHeader };
    if (saved.version !== JOURNAL_VERSION || planIdOf(saved.header) !== planId) return rejectCheckpoint('damaged header');
    return saved.header;
  } catch (error) {
    return rejectCheckpoint(error);
  }
}
