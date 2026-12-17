const CODE_OPEN = '\uE000';
const CODE_CLOSE = '\uE001';

/** Runs of dots/ellipsis at the end collapse to one `…`; a single stop stays. */
function tidyEnd(text: string): string {
  return text.replace(/(?<![.,:;!?…\s])[.,:;!?…\s]+$/u, (tail) => tail.endsWith('..') || tail.endsWith('…') ? '…' : tail);
}

/**
 * A chat title as shown: inline Markdown syntax (headings, quotes, bold, italics, strikethrough, code ticks, links)
 * dropped, its words kept. Code span contents are literal (`__init__.py` stays as written). Display only; the
 * stored title is never rewritten.
 */
export function plainTitle(title: string): string {
  return cleanTitle(title, 'full');
}

type TitlePart = 'full' | 'sentence';

function cleanTitle(title: string, part: TitlePart): string {
  const code: string[] = [];
  const cleaned = title
    .replace(/`+([^`]*)`+/g, (_, body: string) => `${CODE_OPEN}${code.push(body) - 1}${CODE_CLOSE}`)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(?:>[ \t]*)?(?:#{1,6}(?:[ \t]+|$))?/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/(^|\W)_(?!\s)([^_]+?)_(?!\w)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  // Only prose punctuation can end a sentence or collapse into an ellipsis.
  const prose = part === 'sentence' ? cleaned.split(/(?<=[.!?…])\s+/, 1)[0] ?? '' : cleaned;
  return tidyEnd(prose).replace(new RegExp(`${CODE_OPEN}(\\d+)${CODE_CLOSE}`, 'g'), (_, index: string) => code[Number(index)] ?? '');
}

function meaningfulLine(markdown: string, part: TitlePart) {
  for (const match of markdown.matchAll(/[^\r\n]+/g)) {
    const text = cleanTitle(match[0], part);
    if (/[^\s#*_~.…>-]/u.test(text)) return { text, end: match.index + match[0].length };
  }
  return null;
}

export function displaySubject(markdown: string, fallback: string, limit = 80): string {
  const sentence = meaningfulLine(markdown, 'sentence')?.text ?? cleanTitle(fallback, 'sentence');
  if (sentence.length <= limit) return sentence;
  const prefix = sentence.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '');
  const cut = sentence[limit - 1] === ' ' ? prefix : prefix.replace(/\s+\S+$/, '');
  return cut.replace(/[\s.,:;!?…–—-]+$/u, '') + '…';
}

/** Keep the original Markdown intact when a shortened title would hide part of the first line. */
export function remainingMarkdown(markdown: string, subject: string): string {
  const first = meaningfulLine(markdown, 'full');
  return first?.text === subject ? markdown.slice(first.end).replace(/^(?:[ \t]*\r?\n)+/, '') : markdown;
}
