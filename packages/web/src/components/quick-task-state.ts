import { isDone, sliceStatusOf, type RpcInput } from '@relay-v3/contract';
import type { ViewValue } from '../transport/ws';

/** The pure side of quick tasks: what the launcher sends, and when and how one may become a milestone. */

export type QuickTask = ViewValue<'quickTasks'>['tasks'][number];
type QuickBuild = Extract<RpcInput<'pipeline.build'>, { target: 'quick' }>;

export const PROMOTE_WARNING = 'This stops the build and discards unfinished changes.';
export const NO_CHECK_WARNING = 'No project check is set up, so nothing will verify quick tasks before they are merged.';

/** The files typed into the hint field, separated by commas or new lines (a path may hold spaces). */
const hintsOf = (text: string): string[] => text.split(/[,\n]/).map((each) => each.trim()).filter((each) => each !== '');

/** A request and the key it goes out under. */
export type Attempt = QuickBuild & { readonly requestKey: string };

/**
 * The request for what is typed, or null while there is no intent. Sending the same words and files again keeps the last
 * attempt's key, so a retry after a lost reply cannot make a second task; anything edited is a new request with a new key.
 */
export function attemptFor(previous: Attempt | null, intent: string, hints: string, mint: () => string): Attempt | null {
  const words = intent.trim();
  if (words === '') return null;
  const fileHints = hintsOf(hints);
  const same = previous !== null && previous.intent === words && JSON.stringify(previous.fileHints ?? []) === JSON.stringify(fileHints);
  return { target: 'quick', intent: words, ...(fileHints.length > 0 ? { fileHints } : {}), requestKey: same ? previous.requestKey : mint() };
}

/** An unguessable request key; `crypto.randomUUID` is missing on a plain-http network address. */
export const mintKey = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * How `task` may join a new milestone: not at all once finished. A queued, building or held one must be stopped first,
 * which discards its unfinished work, so it carries `warning` to confirm.
 */
export function promotionOf(task: QuickTask): { readonly input: RpcInput<'roadmap.promote'>; readonly warning: string | null } | null {
  const status = sliceStatusOf(task);
  if (isDone(status)) return null;
  const stops = status.kind !== 'planned';
  return {
    input: { sliceId: task.sliceId, revision: task.revision, ...(stops ? { stopIfActive: true } : {}) },
    warning: stops ? PROMOTE_WARNING : null,
  };
}
