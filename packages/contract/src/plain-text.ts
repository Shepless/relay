// Turns Markdown prose into plain text without touching what must stay exact: code spans, quoted spans, paths,
// identifiers and names such as `__init__.py` or C#. Markers are removed only where they can be nothing but Markdown.

const OPEN = '\uE000';
const CLOSE = '\uE001';

/** A code span (its ticks dropped) or a quoted span (kept whole), whichever starts first. */
const LITERAL = /`+([^`]*)`+|("[^"\n]*"|“[^”\n]*”|(?<!\w)'(?!\s)[^'\n]*(?<!\s)'(?!\w))/g;
/** A one-case `__name__`, or any `__Name__` folder in a path, reads as a code name, not as bold. */
const DUNDER = /(?<!\w)__(?:[a-z0-9_]+|[A-Z0-9_]+|\w+(?=__[/\\]))__(?!\w)/g;
/** Not `handlers[0](x)`: a link's bracket never follows a name. */
const LINK = /(?<![\w\]])!?\[([^\]]*)\]\([^)]*\)/g;

/**
 * A pair of single markers at word boundaries, never half of a double one. A marker touching a path separator or a
 * file extension, as in `lib/*` or `*.ts`, is part of a name.
 */
const single = (marker: string, char: string): RegExp =>
  new RegExp(`(?<![\\w${char}/\\\\.])${marker}(?![\\s${char}/\\\\.])(.+?)(?<![\\s${char}/\\\\])${marker}(?![\\w${char}/\\\\]|\\.\\w)`, 'g');

/** What a double marker may wrap: `/etc/hosts` but not the globs `/dist/` or `/*.ts`; `.env` or `.github/`; or prose. */
const ROOTED = String.raw`[/\\][^\s*]+?(?<![/\\])(?!MARK[/\\])`;
const DOTTED = String.raw`\.(?:\S+?|.*?(?<![\s/\\]))`;
const PROSE = String.raw`(?![\s/\\.]).+?(?<!\s)`;
/** Opens at a word boundary or right after `**one**` and a slash; a marker between two separators (`src/**` + `/x`) never closes. */
const DOUBLE = String.raw`(?:(?<![\wCHAR/\\.])|(?<=[^\s/\\]MARK/))MARK(${ROOTED}|${DOTTED}|${PROSE})(?!(?<=[/\\])MARK[/\\])MARK(?![\wCHAR]|\.\w)`;
const double = (marker: string, char: string): RegExp => new RegExp(DOUBLE.replaceAll('MARK', marker).replaceAll('CHAR', char), 'g');

const EMPHASIS = [double('\\*\\*', '*'), double('__', '_'), double('~~', '~'), single('\\*', '*'), single('_', '_')];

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
