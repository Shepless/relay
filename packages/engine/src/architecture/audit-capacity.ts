// How much source one model route can be handed in a single prompt. A route that cannot be sized, or a file that cannot
// fit, is refused: source is never truncated.
import type { StepSlotConfig } from '@relay-v3/contract';

const KIB = 1024;
const DEFAULT_SOURCE_BYTES = 320 * KIB;
/** Only for a route whose window has room for it beside the overhead and the headroom. */
const LARGE_SOURCE_BYTES = 512 * KIB;
/** Kept free of the window for the runner, reasoning, the reply and one repair. */
const HEADROOM = 0.25;
/** Instructions, per-file framing and prior context, which are sent beside the source. */
const OVERHEAD_BYTES = 64 * KIB;
/** Deliberately below what code usually tokenizes at (3–4), so a token count is over-estimated. Not yet measured per route. */
const BYTES_PER_TOKEN = 2;

export type InputEnvelope =
  | { readonly ok: true; readonly sourceBytes: number; readonly promptBytes: number }
  | { readonly ok: false; readonly reason: string };

/**
 * The byte limits for `route`. `windowTokens` must be a context window the route's runner itself reported (ACP
 * `usage_update` `size`); null when it never has, which refuses the route rather than guess.
 */
export function inputEnvelope(route: Pick<StepSlotConfig, 'runner' | 'model'>, windowTokens: number | null): InputEnvelope {
  const name = `${route.runner}/${route.model}`.slice(0, 120);
  if (windowTokens === null || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) {
    return { ok: false, reason: `The context size of ${name} is not known, so Relay cannot tell how much source it can take.` };
  }
  const promptBytes = Math.floor(windowTokens * (1 - HEADROOM)) * BYTES_PER_TOKEN;
  const room = promptBytes - OVERHEAD_BYTES;
  if (room <= 0) return { ok: false, reason: `The context window of ${name} is too small for a Deep audit.` };
  return { ok: true, promptBytes, sourceBytes: room >= LARGE_SOURCE_BYTES ? LARGE_SOURCE_BYTES : Math.min(room, DEFAULT_SOURCE_BYTES) };
}

interface SizedFile { readonly path: string; readonly bytes: number }

/** Why a single one of `files` can never be sent within `sourceBytes`, or null when each can. */
export function oversizedFileProblem(files: readonly SizedFile[], sourceBytes: number): string | null {
  const file = files.find(({ bytes }) => !Number.isSafeInteger(bytes) || bytes < 0 || bytes > sourceBytes);
  return file ? `${file.path.slice(-120)} is too large to send whole to this model.` : null;
}

/** The last check before launch, on the fully rendered prompt: why it must not be sent, or null. */
export function promptProblem(envelope: InputEnvelope, prompt: string, files: readonly SizedFile[]): string | null {
  if (!envelope.ok) return envelope.reason;
  const oversized = oversizedFileProblem(files, envelope.sourceBytes);
  if (oversized) return oversized;
  if (files.reduce((sum, file) => sum + file.bytes, 0) > envelope.sourceBytes) return 'This group holds more source than the model can take at once.';
  return Buffer.byteLength(prompt) > envelope.promptBytes ? 'The finished prompt is larger than the model can safely take.' : null;
}
