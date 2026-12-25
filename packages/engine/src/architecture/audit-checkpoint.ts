// The one blob a partly finished Deep audit leaves behind: the verified answers of its finished passes and what the
// quality results were before it began, so a retry runs only the missing passes and merges exactly as one clean run would.
import type { BlobStore } from '@relay-v3/storage';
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
