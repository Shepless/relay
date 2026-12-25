// What a Deep audit would read and cost, worked out from a scan of the pinned clean checkout before any model is
// started. The one gate for the UI, Lead, retries and automatic runs: nothing here calls a model or writes anything.
import type { ArchitectureWindowDays, RpcOutput, StepSlotConfig } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { architectureDeepRoutes } from '../routing/router';
import { inputEnvelope } from './audit-capacity';
import { baselineOf, resumeIdentity, type AuditHeader } from './audit-checkpoint';
import { AuditJournal } from './audit-journal';
import { AUTO_MAX_CHUNKS, HARD_MAX_CHUNKS, planDeepAudit, type PassKind } from './audit-plan';
import { BLUEPRINT_VERSION, mapSignature } from './blueprint';
import { isReviewVersionStale } from './freshness';
import { eligiblePaths } from './read-coverage';
import type { ArchitectureReviewData } from './review';
import { SCANNER_VERSION, type ArchitectureScanSnapshot } from './scanner';

export type DeepPlan = NonNullable<RpcOutput<'architecture.get'>['deepPlan']>;

/** One-run model picks; an omitted one inherits. */
export interface DeepOverrides {
  readonly architectModel?: StepSlotConfig | undefined;
  readonly readerModel?: StepSlotConfig | undefined;
}

type Sources = Omit<Parameters<typeof architectureDeepRoutes>[0], 'now'>;

/** Bumped when grouping, a Deep prompt or the checks on a reply change, so saved answers are asked again. */
const PLANNER_VERSION = 1;
const PROMPT_VERSION = 1;
const VERIFIER_VERSION = 1;
const MAX_REASON_CHARS = 240;
/** Readers running at once, before the project's own limit. */
const MAX_READERS_AT_ONCE = 3;

/** The newest window the route's runner itself reported; only recent turns are looked through, so this never scans history. */
const CONTEXT_WINDOW = `SELECT context_size AS size FROM (SELECT runner_kind, model_id, context_size FROM turns ORDER BY id DESC LIMIT 2000)
  WHERE runner_kind = ? AND model_id = ? AND context_size IS NOT NULL LIMIT 1`;

const windowOf = (conn: SqlConnection, { runner, model }: StepSlotConfig): number | null =>
  (conn.prepare(CONTEXT_WINDOW).get(runner, model) as { size: number } | undefined)?.size ?? null;

interface PreflightInput {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly windowDays: ArchitectureWindowDays;
  /** The scan of the clean checkout of the commit being audited. */
  readonly scan: ArchitectureScanSnapshot;
  readonly review: ArchitectureReviewData | null;
  /** Changed since the last review. */
  readonly changedPaths: readonly string[];
  readonly sources: Sources | null;
  readonly overrides: DeepOverrides;
  readonly parallelism: number;
  readonly now: number;
}

/** What the run works from when the plan can launch. */
export interface FrozenAudit {
  /** The pending audit's header when one can be resumed, else a new one. */
  readonly header: AuditHeader;
  /** The folder name of each Reader, by place in the header's passes; empty for any other pass. */
  readonly labels: readonly string[];
  /** Places already answered. */
  readonly saved: ReadonlySet<number>;
}

export interface Preflight {
  readonly plan: DeepPlan;
  readonly audit: FrozenAudit | null;
}

const clip = (reason: string): string => reason.slice(0, MAX_REASON_CHARS);

/** A plan that starts nothing, with whatever is already known about it. */
export function unplanned(state: 'blocked' | 'current', reason: string | null, known: Partial<DeepPlan> = {}): DeepPlan {
  return {
    planId: null, commitSha: null, files: 0, sourceBytes: 0, chunks: 0, savedChunks: 0, readerStarts: 0, architectStarts: 0,
    maxParallel: 0, maxChunks: HARD_MAX_CHUNKS, automaticMaxChunks: AUTO_MAX_CHUNKS, architect: null, reader: null,
    ...known, state, reason: reason === null ? null : clip(reason),
  };
}

const blocked = (reason: string, known: Partial<DeepPlan> = {}): Preflight => ({ plan: unplanned('blocked', reason, known), audit: null });

/** A complete audit of this very commit, which running again would only repeat. Older sampled Deep reviews never count. */
const isCurrent = ({ review, scan, overrides }: PreflightInput): boolean =>
  !overrides.architectModel && !overrides.readerModel && review?.deepAudit?.state === 'complete'
  && review.deepAudit.commitSha === scan.commitSha && !isReviewVersionStale(review);

/** The map is drawn when it is missing, out of date or was never checked for journeys. */
const isDeepMapDue = (scan: Pick<ArchitectureScanSnapshot, 'parts' | 'links'>, review: ArchitectureReviewData | null): boolean =>
  !review?.systemSummary || !review.roles?.length || review.journeys === undefined || review.mapSignature !== mapSignature(scan.parts, scan.links);

/** The header of a new audit of this scan. */
function newHeader(
  input: PreflightInput, routes: AuditHeader['routes'], profile: AuditHeader['profile'],
  passes: ReturnType<typeof planDeepAudit>['passes'], digests: ReadonlyMap<string, string>,
): AuditHeader {
  const { scan, review, windowDays, changedPaths } = input;
  const scanned = new Set(scan.files.map((file) => file.path));
  // An outdated review's results were never checked the way this one checks, so none is carried.
  const baseline = baselineOf(isReviewVersionStale(review) ? null : review);
  return {
    commitSha: scan.commitSha!, windowDays,
    versions: { scanner: SCANNER_VERSION, blueprint: BLUEPRINT_VERSION, planner: PLANNER_VERSION, prompt: PROMPT_VERSION, verifier: VERIFIER_VERSION },
    routes, profile,
    passes: passes.map((pass) => (pass.kind === 'reader'
      ? { kind: 'reader', partId: pass.partId, files: pass.files.map((path) => ({ path, digest: digests.get(path)! })) }
      : { kind: pass.kind })),
    baseline, priorIds: baseline.findings.map((finding) => finding.key),
    changedPaths: changedPaths.filter((path) => scanned.has(path)), candidates: scan.candidates,
  };
}

/** Why this scan cannot be audited in full, or null. */
function scanProblem({ scan }: PreflightInput): string | null {
  if (!scan.commitSha) return 'A Deep audit needs a committed version of the code.';
  if (scan.truncated) return 'This project is too large to list every file, so a Deep audit cannot cover all of it.';
  if ((scan.sourceMetrics?.vanished ?? 0) > 0) return 'Some files could not be read, so a Deep audit cannot cover all of them.';
  return null;
}

const readersOf = (passes: readonly { readonly kind: PassKind }[]): number[] =>
  passes.flatMap(({ kind }, index) => (kind === 'reader' ? [index] : []));

/** What the confirmation is bound to: the content, the models and what is still to be spent. */
const publicPlanId = (header: AuditHeader, readerStarts: number, architectStarts: number): string => createHash('sha256')
  .update(JSON.stringify([resumeIdentity(header), readerStarts, architectStarts, AUTO_MAX_CHUNKS, HARD_MAX_CHUNKS])).digest('hex');

export function preflightDeep(input: PreflightInput): Preflight {
  const { conn, blobs, scan, review, sources, overrides, now } = input;
  const eligible = eligiblePaths(scan.files);
  const metrics = new Map((scan.sourceMetrics?.files ?? []).map((file) => [file.path, file]));
  const sized = {
    commitSha: scan.commitSha, files: eligible.size, sourceBytes: [...eligible].reduce((sum, path) => sum + (metrics.get(path)?.bytes ?? 0), 0),
  };
  const problem = scanProblem(input);
  if (problem) return blocked(problem, sized);
  if (isCurrent(input)) {
    const { chunks } = review!.deepAudit!;
    return { plan: unplanned('current', null, { ...sized, chunks, savedChunks: chunks }), audit: null };
  }
  if (!sources) return blocked('Architecture AI review is not configured on this engine.', sized);
  const pair = architectureDeepRoutes({ ...sources, now }, overrides);
  if (pair.kind === 'unavailable') return blocked(pair.reason, sized);
  const routes = { architect: pair.architect, reader: pair.reader };
  const known = { ...sized, architect: routes.architect, reader: routes.reader };

  const envelope = inputEnvelope(routes.reader, windowOf(conn, routes.reader));
  const planned = planDeepAudit({
    files: scan.files.map((file) => ({ path: file.path, partId: file.partId, bytes: metrics.get(file.path)?.bytes ?? 0 })),
    parts: scan.parts, envelope, mapDue: isDeepMapDue(scan, review),
  });
  if (planned.state === 'empty') return blocked('This project has no eligible source files to audit.', known);
  if (planned.state === 'blocked') return blocked(planned.reason, { ...known, chunks: planned.chunks });
  // The planner only answers `ready` or `confirm` for a usable envelope.
  if (!envelope.ok) return blocked(envelope.reason, known);

  const current = newHeader(input, routes, { sourceBytes: envelope.sourceBytes, promptBytes: envelope.promptBytes }, planned.passes,
    new Map([...metrics].map(([path, file]) => [path, file.digest])));
  const pending = AuditJournal.peek({ conn, blobs }, current);
  const header = pending?.header ?? current;
  const saved = new Set(header.passes.flatMap((_, index) => (pending?.answer(index) ? [index] : [])));
  const labelByFirstPath = new Map(planned.passes.flatMap((pass) => (pass.kind === 'reader' ? [[pass.files[0]!, pass.label] as const] : [])));
  const labels = header.passes.map((pass) => (pass.kind === 'reader' ? labelByFirstPath.get(pass.files[0]!.path) ?? 'the code' : ''));
  const readers = readersOf(header.passes);
  const savedChunks = readers.filter((index) => saved.has(index)).length;
  const readerStarts = readers.length - savedChunks;
  const architectStarts = header.passes.length - readers.length - (saved.size - savedChunks);
  const plan: DeepPlan = {
    ...unplanned('current', null, known),
    state: planned.state, planId: publicPlanId(header, readerStarts, architectStarts), chunks: readers.length, savedChunks,
    readerStarts, architectStarts, maxParallel: Math.max(1, Math.min(MAX_READERS_AT_ONCE, input.parallelism)),
  };
  return { plan, audit: { header, labels, saved } };
}
