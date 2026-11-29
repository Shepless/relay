import type { Item } from '../../shared/contracts/journal';
import { noteOf } from '../../shared/notes';

/** The notice Relay leaves in a chat where its agent was started fresh. */
export const FRESH_KIND = 'fresh_start';
/** The notice Relay leaves when a fresh start could not be made: nothing was closed, and why. */
export const FRESH_FAILED_KIND = 'fresh_failed';

/** One thing said in a chat, as its agent reads it back. */
export interface Said {
  /** When, as a date and time the agent can quote. */
  at: string;
  /** Who: the user, you (the agent, in an earlier session of this chat), Relay, or another agent by name. */
  who: string;
  text: string;
}

const CLIP = 1500;
const clip = (text: string) => (text.length > CLIP ? `${text.slice(0, CLIP)}… (cut: ${text.length} characters in all)` : text);

/** A chat's item as something that was said, or undefined when it is not (a step, a thought, a hidden item, a notice). */
function saidOf(item: Item): Omit<Said, 'at'> | undefined {
  const text = typeof item.payload.text === 'string' ? item.payload.text.trim() : '';
  if (item.hidden) {
    return undefined;
  }
  if (item.kind === 'user_message') {
    const source = typeof item.payload.source === 'string' ? item.payload.source : 'user';
    const from = typeof item.payload.from === 'string' ? item.payload.from : undefined;
    return text ? { who: source === 'user' || from === 'user' ? 'the user' : (from ?? 'Relay'), text } : undefined;
  }
  if (item.kind === 'assistant_message' || item.kind === 'summary') {
    return text ? { who: 'you', text } : undefined;
  }
  if (item.kind === 'question' && item.payload.questionKind !== 'permission') {
    const answer = item.payload.state === 'answered' ? ` The user answered: ${String(item.payload.answer ?? '')}` : item.payload.state === 'cancelled' ? ' The user set it aside.' : ' Not answered yet.';
    return { who: 'you', text: `(asked the user) ${String(item.payload.title ?? '')}${answer}` };
  }
  const note = noteOf(item);
  if (note) {
    const stands = note.state === 'open' ? 'waiting for the user' : note.state === 'done' ? `the user chose "${note.chose ?? ''}"${note.did ? `; ${note.did}` : ''}` : note.state === 'not_now' ? 'the user chose "Not now"' : 'no longer needed';
    return { who: 'Relay (a note to the user)', text: `${note.text} [${stands}]` };
  }
  return undefined;
}

/**
 * Earlier messages of a chat, for its own agent to read back (the `chat_history` tool): what the user wrote, what
 * the agent answered, its questions and their answers, and Relay's notes. With `search`, the messages that hold
 * every one of those words, newest first. Without, the latest messages before the agent was last started fresh (it
 * holds what came after), or the latest of all when it never was. At most `last` (20, never more than 40), each cut
 * to a readable length. Steps, thoughts and what Relay keeps unseen are never given.
 */
export function chatHistory(items: Item[], input: { search?: string; last?: number }): { messages: Said[]; of: number; note: string } {
  const last = Math.max(1, Math.min(40, input.last ?? 20));
  const ordered = [...items].sort((a, b) => a.ordinal - b.ordinal);
  const fresh = ordered.filter((item) => item.kind === 'notice' && item.payload.noticeKind === FRESH_KIND).at(-1);
  const words = (input.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const said = ordered.flatMap((item) => {
    const one = saidOf(item);
    return one ? [{ item, said: { at: new Date(item.createdAt).toISOString().slice(0, 16).replace('T', ' '), ...one } }] : [];
  });
  if (words.length) {
    const found = said.filter(({ said: one }) => words.every((word) => one.text.toLowerCase().includes(word)));
    return { messages: found.slice(-last).reverse().map(({ said: one }) => ({ ...one, text: clip(one.text) })), of: found.length, note: found.length ? `${found.length} message${found.length === 1 ? '' : 's'} of this chat hold${found.length === 1 ? 's' : ''} those words; the newest first.` : 'No message of this chat holds all of those words. Try fewer, or other, words.' };
  }
  const before = fresh ? said.filter(({ item }) => item.ordinal < fresh.ordinal) : said;
  return { messages: before.slice(-last).map(({ said: one }) => ({ ...one, text: clip(one.text) })), of: before.length, note: fresh ? `The last ${Math.min(last, before.length)} of ${before.length} messages before you were started fresh, oldest first. Search by words for anything earlier.` : `The last ${Math.min(last, before.length)} of ${before.length} messages of this chat, oldest first.` };
}
