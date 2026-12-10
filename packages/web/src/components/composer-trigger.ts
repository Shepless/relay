// The message box's `@` mentions as plain text: where a mention is being typed, what picking one writes, and which
// picked ones a text still names. Pure, so the composer and the feed read mentions one way.
import type { RpcOutput } from '@relay-v3/contract';

/** A milestone or slice the owner can `@`-name, as `roadmap.search` offers it and a message keeps it. */
export type Mention = RpcOutput<'roadmap.search'>['candidates'][number];

/** A mention being typed: `query` is what follows its `@`, which sits at `from`; the caret is at `to`. */
interface MentionTrigger {
  readonly query: string;
  readonly from: number;
  readonly to: number;
}

/** The `@` opens only at the start of the text or after a space, so `a@b.c` is never a mention; a space closes it. */
export function mentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)@(\S*)$/.exec(before);
  if (match === null) return null;
  const query = match[1] ?? '';
  return { query, from: caret - query.length - 1, to: caret };
}

/** The roadmap item a mention names. */
export const mentionId = (mention: Mention): string => (mention.kind === 'slice' ? mention.sliceId : mention.milestoneId);

/** How a mention reads in the text: its code (`@M36`, `@M36/01`), or its title under a milestone without a code. */
const mentionLabel = (mention: Mention): string => `@${mention.code ?? mention.title}`;

/** The text with the typed `@query` replaced by `mention`'s label and one space, and where the caret goes after it. */
export function insertMention(text: string, trigger: MentionTrigger, mention: Mention): { readonly text: string; readonly caret: number } {
  const rest = text.slice(trigger.to);
  const label = mentionLabel(mention);
  // the caret lands past one space: the one already there, or the one added
  return { text: `${text.slice(0, trigger.from)}${label}${/^\s/.test(rest) ? '' : ' '}${rest}`, caret: trigger.from + label.length + 1 };
}

/** A run of text, or one mention's label in it. */
export type MentionSpan = string | { readonly mention: Mention; readonly label: string };

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `text` cut at each label of `mentions` it holds, standing as its own word: after the start or a space, and not running
 * on into a longer code, so `@M36` is never found inside `@M36/01`. A label two mentions share names the later one.
 */
export function mentionSpans(text: string, mentions: readonly Mention[]): readonly MentionSpan[] {
  const byLabel = new Map(mentions.map((mention) => [mentionLabel(mention), mention]));
  if (byLabel.size === 0) return text === '' ? [] : [text];
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length).map(escaped);
  const pattern = new RegExp(`(?<=^|\\s)(?:${labels.join('|')})(?![\\w/])`, 'g');
  const spans: MentionSpan[] = [];
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > at) spans.push(text.slice(at, match.index));
    spans.push({ mention: byLabel.get(match[0])!, label: match[0] });
    at = match.index + match[0].length;
  }
  if (at < text.length) spans.push(text.slice(at));
  return spans;
}

/** The mentions `text` still names, once each, in the order it names them: a label deleted or edited drops its mention. */
export function mentionsIn(text: string, mentions: readonly Mention[]): readonly Mention[] {
  const named = new Map<string, Mention>();
  for (const span of mentionSpans(text, mentions)) if (typeof span !== 'string') named.set(mentionId(span.mention), span.mention);
  return [...named.values()];
}

/**
 * `objective` followed by what its `@` mentions name, each with its canonical id: a bare `@M48` tells a playbook nothing,
 * so it reads the ids and titles instead. Unchanged when it names none.
 */
export function withReferences(objective: string, mentions: readonly Mention[]): string {
  if (mentions.length === 0) return objective;
  const lines = mentions.map((mention) => `- ${mention.kind} ${mention.code ?? '(no code)'} "${mention.title}": ${mentionId(mention)}`);
  return `${objective}\n\nReferenced roadmap items:\n${lines.join('\n')}`;
}
