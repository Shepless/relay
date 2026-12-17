/**
 * A chat title as shown: inline Markdown syntax (headings, quotes, bold, italics, strikethrough, code ticks, links)
 * dropped, its words kept. Display only; the stored title is never rewritten.
 */
export function plainTitle(title: string): string {
  return title
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:>[ \t]*)?(?:#{1,6}(?:[ \t]+|$))?/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/(^|\W)_(?!\s)([^_]+?)_(?!\w)/g, '$1$2')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?<![.,:;!?…\s])[.,:;!?…\s]+$/u, (tail) => tail.endsWith('..') || tail.endsWith('…') ? '…' : tail);
}

function meaningfulLine(markdown: string) {
  for (const match of markdown.matchAll(/[^\r\n]+/g)) {
    const text = plainTitle(match[0]);
    if (/[^\s#*_~.…>-]/u.test(text)) return { text, end: match.index + match[0].length };
  }
  return null;
}

export function displaySubject(markdown: string, fallback: string, limit = 80): string {
  const line = meaningfulLine(markdown)?.text ?? plainTitle(fallback);
  const sentence = line.split(/(?<=[.!?…])\s+/, 1)[0] ?? '';
  if (sentence.length <= limit) return sentence;
  const prefix = sentence.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '');
  const cut = sentence[limit - 1] === ' ' ? prefix : prefix.replace(/\s+\S+$/, '');
  return cut.replace(/[\s.,:;!?…–—-]+$/u, '') + '…';
}

/** Keep the original Markdown intact when a shortened title would hide part of the first line. */
export function remainingMarkdown(markdown: string, subject: string): string {
  const first = meaningfulLine(markdown);
  return first?.text === subject ? markdown.slice(first.end).replace(/^(?:[ \t]*\r?\n)+/, '') : markdown;
}
