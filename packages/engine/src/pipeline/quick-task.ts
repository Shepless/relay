// What a standalone quick task is made from: its one-line intent, the files named with it, and the retry key that stops
// a repeated request from creating it twice. Pure checks; `PipelineCoordinator` does the writing.
import { cleanPlainText, isId, type SliceId } from '@relay-v3/contract';
import { createHash, randomUUID } from 'node:crypto';

const INTENT_BYTES = 1_500;
const HINT_COUNT = 12;
const HINT_BYTES = 1_024;
const TITLE_CHARS = 72;

/** The intent as it is kept: trimmed plain text, never blank and never more than `INTENT_BYTES`. */
export function quickIntent(intent: string): string {
  const kept = intent.trim();
  if (kept === '') throw new Error('A quick task needs an intent: say in a sentence what to change');
  if (Buffer.byteLength(kept) > INTENT_BYTES) throw new Error(`A quick task's intent is at most ${INTENT_BYTES} bytes: plan larger work as a slice`);
  return kept;
}

const CONTROL = /\p{Cc}/u;
/** Rooted (`/x`, `\x`, `\\host\share`) or on a drive (`C:`). */
const ABSOLUTE = /^([\\/]|[a-z]:)/i;

function unsafe(hint: string): boolean {
  return hint === '' || CONTROL.test(hint) || ABSOLUTE.test(hint) || hint.split(/[\\/]/).includes('..');
}

/** The files named with a quick task: relative paths inside the project, bounded in number and size. */
export function quickFileHints(hints: readonly string[] = []): string[] {
  if (hints.length > HINT_COUNT) throw new Error(`A quick task names at most ${HINT_COUNT} files`);
  const kept = hints.map((hint) => hint.trim());
  if (Buffer.byteLength(kept.join('')) > HINT_BYTES) throw new Error(`A quick task's file hints are at most ${HINT_BYTES} bytes together`);
  const bad = kept.find(unsafe);
  if (bad !== undefined) throw new Error(`File hint ${JSON.stringify(bad)} must be a relative path inside the project, with no ".."`);
  return kept;
}

/** One Markdown line as plain text, cut at a word to fit a card; empty when nothing but marks is left. */
function cardTitle(markdown: string): string {
  // `cleanPlainText` leaves list bullets, which a title does not want.
  const line = cleanPlainText(markdown).replace(/^[-*+] /, '');
  if (line.length <= TITLE_CHARS) return line;
  const cut = line.slice(0, TITLE_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : TITLE_CHARS)}…`;
}

/** The given `title`, else the intent's first line. */
export function quickTitle(intent: string, title = ''): string {
  return cardTitle(title) || cardTitle(intent.split('\n').find((each) => each.trim() !== '') ?? '') || 'Quick task';
}

/** A canonical UUID derived from `seed`: the same seed always gives the same id, so a retried request finds what it made. */
export function derivedUuid(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
}

/** The new task's id: the same for every retry of one `requestKey`, so the slice itself records that the request was served. */
export function quickTaskId(requestKey: string | undefined): SliceId {
  const id = requestKey === undefined ? randomUUID() : derivedUuid(`quick-task:${requestKey}`);
  if (!isId('slice', id)) throw new Error(`Quick task id ${id} is not canonical`);
  return id;
}
