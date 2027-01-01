// What went wrong, in the owner's words. Backed by the single canonical `owner-surface` registry so producers
// emit closed `ProblemReason` codes and never maintain duplicate prose.
import {
  AUDIT_REASONS,
  PROBLEM_REASONS,
  encodeSurfaceDetails,
  parseSurfaceDetails,
  problemToSurfaceCode,
  renderSurface,
  type AuditReason,
  type ProblemReason,
  type SurfaceParams,
} from './owner-surface';
import { anyOf, number, object, oneOf, optional, record, string, type Infer } from './schema';

export { AUDIT_REASONS, PROBLEM_REASONS, type AuditReason, type ProblemReason };

export type ProblemParams = SurfaceParams;

export interface ProblemDescription {
  readonly title: string;
  readonly body: string;
  readonly nextStep?: string;
  /** The exact technical text, for a collapsed "Technical details" line; never part of a sentence. */
  readonly details?: string;
}

export function describeProblem(reason: ProblemReason, params: ProblemParams = {}, detail?: string): ProblemDescription {
  const rendered = renderSurface({
    code: problemToSurfaceCode(reason),
    params,
    ...(detail === undefined ? {} : { detail }),
  });
  return {
    title: rendered.title,
    body: rendered.body,
    ...(rendered.nextStep === undefined ? {} : { nextStep: rendered.nextStep }),
    ...(rendered.details === null ? {} : { details: rendered.details }),
  };
}

/** A sentence followed by the raw text behind it, for places that keep a single string (a stored last error). */
export const withDetails = (sentence: string, detail?: string): string => encodeSurfaceDetails(sentence, detail);

/** The parts of a `withDetails` string; `details` is null when it carries none. */
export function splitDetails(value: string): { readonly sentence: string; readonly details: string | null } {
  const parsed = parseSurfaceDetails(value);
  return { sentence: parsed.sentence, details: parsed.details };
}

/** A reason with its named values and raw detail: what a producer throws and what rides on an error reply. */
export const problemPayload = object({
  reason: oneOf(PROBLEM_REASONS),
  params: optional(record(anyOf(string(), number()))),
  detail: optional(string()),
});
export type ProblemPayload = Infer<typeof problemPayload>;

/** Thrown where a failure has a known reason; the error gateway sends the reason, and `message` is the readable sentence. */
export class ProblemError extends Error {
  constructor(readonly payload: ProblemPayload) {
    const found = describeProblem(payload.reason, payload.params, payload.detail);
    super(`${found.title}. ${found.body}`);
    this.name = 'ProblemError';
  }
}

export const problem = (reason: ProblemReason, params?: ProblemParams, detail?: string): ProblemError =>
  new ProblemError({ reason, ...(params ? { params } : {}), ...(detail === undefined ? {} : { detail }) });
