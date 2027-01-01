import {
  ProblemError,
  describeProblem,
  parseSurfaceDetails,
  problem,
  problemToSurfaceCode,
  renderSurface,
  type ProblemPayload,
  type ProblemReason,
  type RenderedSurface,
} from '@relay-v3/contract';
import { RpcFailure } from './rpc';

/** The sentence for a failure that names no reason, by its category. */
const BY_CODE: Readonly<Record<RpcFailure['code'], ProblemReason>> = {
  invalid: 'page_out_of_date',
  notFound: 'not_available_here',
  conflict: 'something_went_wrong',
  failed: 'something_went_wrong',
};

/** What to tell the owner: the plain sentence, what to do next, and the raw system text for a collapsed "Technical details" line. */
export interface FailureNote {
  readonly message: string;
  readonly nextStep?: string;
  readonly details?: string;
}

/** The system's own text for a failure: only for matching against known causes or a collapsed details line, never shown as the message. */
export const rawTextOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/** Words a failure by its structured reason, else by its category, else a safe fallback; raw text rides only in `details`. */
export function describeFailure(failure: unknown): FailureNote {
  const raw = rawTextOf(failure);
  const { reason, params, detail } = problemOf(failure);
  const code = failure instanceof RpcFailure ? failure.code : 'failed';
  const found = describeProblem(reason ?? BY_CODE[code], params, detail ?? (raw === '' ? undefined : raw));
  return { message: `${found.title}. ${found.body}`, ...(found.nextStep === undefined ? {} : { nextStep: found.nextStep }), ...(found.details === undefined ? {} : { details: found.details }) };
}

function surfaceDetailParts(rawDetail: string | undefined): { readonly highlights?: readonly string[]; readonly detail?: string } {
  if (rawDetail === undefined) return {};
  const parsed = parseSurfaceDetails(rawDetail);
  const hasHighlights = parsed.highlights.length > 0;
  const fallback = hasHighlights ? (parsed.sentence.trim() || undefined) : rawDetail;
  const detail = parsed.details ?? fallback;
  return {
    ...(hasHighlights ? { highlights: parsed.highlights } : {}),
    ...(detail === undefined ? {} : { detail }),
  };
}

/** Renders any failure into the canonical `RenderedSurface` shape, extracting encoded highlights and keeping raw text in `details`. */
export function describeSurface(failure: unknown): RenderedSurface {
  const raw = rawTextOf(failure);
  const { reason, params, detail } = problemOf(failure);
  const code = failure instanceof RpcFailure ? failure.code : 'failed';
  // a ProblemError's own message is the worded copy, not system text to fold away
  const parts = surfaceDetailParts(detail ?? (failure instanceof ProblemError ? undefined : raw || undefined));
  return renderSurface({
    code: problemToSurfaceCode(reason ?? BY_CODE[code]),
    ...(params === undefined ? {} : { params }),
    ...parts,
  });
}

const problemOf = (failure: unknown): Partial<ProblemPayload> =>
  failure instanceof ProblemError ? failure.payload : failure instanceof RpcFailure && failure.problem !== undefined ? failure.problem : {};

/** A refusal a screen words itself: `explanation` is shown as it is. System text never goes here, it goes to `describeSurface` as thrown. */
export const ownProblem = (explanation: string): ProblemError => problem('something_went_wrong', { explanation });

/**
 * Only a plain `Error` a screen threw on purpose carries the owner's own words. Its subclasses are system text
 * (a `TypeError` from a dropped fetch, a `SyntaxError` from bad JSON, an `RpcFailure` from the wire) and are worded here.
 */
const ownWords = (failure: unknown): failure is Error => failure instanceof Error && Object.getPrototypeOf(failure) === Error.prototype;

/** What to tell the owner about a failure as one sentence, by reason or category, or a screen's own plain message as it is. */
export const messageOf = (failure: unknown): string => (ownWords(failure) ? failure.message : describeFailure(failure).message);
