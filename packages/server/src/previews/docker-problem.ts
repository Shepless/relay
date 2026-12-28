// Words a failed Docker call for the owner; Docker's own text rides along as technical detail only.
import type { ProblemReason } from '@relay-v3/contract';
import { dockerTrouble } from '../updater/commands';
import { problemArgs } from '../ws/project-served';

/** The error code of each status Docker work is refused with on purpose (`Refusal`): its message is already written for the owner. */
export const REFUSAL_CODES = { 400: 'invalid', 403: 'invalid', 404: 'notFound', 409: 'conflict' } as const;

/** The error code of a sidecar's HTTP `status`: a deliberate refusal's own, else `failed`. */
export const refusalCodeOf = (status: number): 'invalid' | 'notFound' | 'conflict' | 'failed' =>
  status in REFUSAL_CODES ? REFUSAL_CODES[status as keyof typeof REFUSAL_CODES] : 'failed';

/** The reason for `error`: an unreachable or too-slow Docker when its text says so, else `otherwise`. */
export function dockerProblemArgs(error: unknown, otherwise: ProblemReason): ReturnType<typeof problemArgs> {
  const raw = error instanceof Error ? error.message : String(error);
  const trouble = dockerTrouble(raw);
  if (trouble?.kind === 'timeout') return problemArgs('docker_timed_out', { waited: trouble.waited }, raw);
  return problemArgs(trouble ? 'docker_not_running' : otherwise, undefined, raw);
}
