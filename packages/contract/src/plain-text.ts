// Turns Markdown prose into plain text without touching what must stay exact: code spans, quoted spans, paths,
// identifiers and names such as `__init__.py` or C#. Markers are removed only where they can be nothing but Markdown.

const OPEN = '\uE000';
const CLOSE = '\uE001';

/** A code span (its ticks dropped) or a quoted span (kept whole), whichever starts first. */
const LITERAL = /`+([^`]*)`+|("[^"\n]*"|“[^”\n]*”|(?<!\w)'(?!\s)[^'\n]*(?<!\s)'(?!\w))/g;
/** A lone lowercase `__name__` reads as a code name, not as bold. */
const DUNDER = /(?<![\w*])__[a-z0-9_]+__(?!\w)/g;
/** Not `handlers[0](x)`: a link's bracket never follows a name. */
const LINK = /(?<![\w\]])!?\[([^\]]*)\]\([^)]*\)/g;

/**
 * Paired `marker`s at word boundaries. A marker touching a path separator or a file extension, as in `src/**` or
 * `*.ts`, is part of a name.
 */
const paired = (marker: string): RegExp =>
  new RegExp(`(?<![\\w*~/\\\\.])${marker}(?![\\s/\\\\.])(.+?)(?<![\\s/\\\\])${marker}(?![\\w*~/\\\\]|\\.\\w)`, 'g');

const EMPHASIS = ['\\*\\*', '__', '~~', '\\*', '_'].map(paired);

/**
 * `markdown` as one line of plain text. `shape` may cut or tidy the prose while every literal is still set aside, so
 * punctuation inside one never ends a sentence.
 */
export function cleanPlainText(markdown: string, shape: (prose: string) => string = (prose) => prose): string {
  const literals: string[] = [];
  const keep = (literal: string): string => `${OPEN}${literals.push(literal) - 1}${CLOSE}`;
  let prose = markdown
    .replace(LITERAL, (_, code: string | undefined, quoted: string | undefined) => keep(code ?? quoted ?? ''))
    .replace(LINK, '$1')
    .replace(DUNDER, keep)
    .replace(/^[ \t]*(?:>[ \t]*)?(?:#{1,6}(?:[ \t]+|$))?/gm, '');
  for (const pattern of EMPHASIS) prose = prose.replace(pattern, '$1');
  return shape(prose.replace(/\s+/g, ' ').trim()).replace(new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g'), (_, index: string) => literals[Number(index)] ?? '');
}
