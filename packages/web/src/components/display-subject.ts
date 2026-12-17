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

function firstSentence(markdown: string) {
  for (const match of markdown.matchAll(/[^\r\n]+/g)) {
    const text = cleanTitle(match[0], 'sentence');
    if (/[^\s#*_~.…>-]/u.test(text)) return text;
  }
  return null;
}

export function displaySubject(markdown: string, fallback: string, limit = 80): string {
  const sentence = firstSentence(markdown) ?? cleanTitle(fallback, 'sentence');
  if (sentence.length <= limit) return sentence;
  const prefix = sentence.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '');
  const cut = sentence[limit - 1] === ' ' ? prefix : prefix.replace(/\s+\S+$/, '');
  return cut.replace(/[\s.,:;!?…–—-]+$/u, '') + '…';
}

const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const OTHER_BLOCK = /^ {0,3}(?:>|~~~|`{3}|(?:[-*+]|1[.)])(?:[ \t]|$))/;

function tableCells(row: string): string[] {
  return row.trim().replace(/^\||\|$/g, '').split('|');
}

function openingText(lines: string[]): string {
  const [header, delimiter] = lines;
  // A delimiter needs a pipe or an alignment marker to distinguish it from a Setext heading.
  if (header !== undefined && delimiter !== undefined && /^ {0,3}[:|-]/.test(delimiter) && /[:|]/.test(delimiter)) {
    const cells = tableCells(delimiter);
    const headerCells = tableCells(header.replace(/\\[\\|]/g, 'x'));
    if (cells.length === headerCells.length && cells.every((cell) => /^:?-+:?$/.test(cell.trim()))) return '';
  }
  return lines.join(' ');
}

/** Soft breaks can fall inside emphasis or links. Join them only for display and keep source offsets for slicing. */
function openingBlock(markdown: string) {
  const lines: string[] = [];
  let end = 0;
  for (const match of markdown.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const line = match[0].trimEnd();
    if (!line) {
      if (lines.length) break;
      continue;
    }
    if (OTHER_BLOCK.test(line) || (!lines.length && /^(?:    |\t)/.test(line))) break;
    const heading = HEADING.test(line);
    if (heading && lines.length) break;
    end = match.index + match[0].length;
    if (lines.length && /^ {0,3}(?:=+|-+)$/.test(line)) break;
    if (heading) {
      lines.push(line.replace(/[ \t]+#+$/, ''));
      break;
    }
    lines.push(line);
  }
  const text = openingText(lines);
  return {
    text,
    // A shortened title leaves the whole block for Markdown rendering.
    remaining(subject: string) {
      return text && plainTitle(text) === subject ? markdown.slice(end).replace(/^(?:[ \t]*\r?\n)+/, '') : markdown;
    },
  };
}

export function playbookObjective(markdown: string, fallback: string) {
  const block = openingBlock(markdown);
  const title = displaySubject(block.text, fallback);
  return { title, body: block.remaining(title) };
}

export function remainingMarkdown(markdown: string, subject: string): string {
  return openingBlock(markdown).remaining(subject);
}
