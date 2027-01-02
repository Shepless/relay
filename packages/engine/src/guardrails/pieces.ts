// Runs the lexical matcher over a file of any size, one window at a time.
import { StringDecoder } from 'node:string_decoder';
import { setImmediate } from 'node:timers/promises';
import type { GuardSide } from '../git/guard-input';
import { matchSource } from './match';

const WINDOW = 512 * 1024;
/** Read past what a window reports, so a call, import or comment starting near its end is still whole. */
const LOOKAHEAD = 64 * 1024;
/** Kept before what a window reports, so the words leading up to a call are still there. */
const LOOKBEHIND = 4 * 1024;
/**
 * A window grows to here to get past one enormous comment or string, then is cut wherever it is. The lexer's regular
 * expressions overflow their stack on a single literal somewhat larger than this.
 */
const MAX_WINDOW = 4 * 1024 * 1024;

type Source = ReturnType<typeof matchSource>;
/** One window: `occurrences` index into `tokens`, and lines and columns are those of the whole file. */
type Piece = Pick<Source, 'tokens' | 'occurrences' | 'shims'>;
type Point = { offset: number; line: number; column: number };

const before = (a: { line: number; column: number }, b: { line: number; column: number }) =>
  a.line < b.line || (a.line === b.line && a.column < b.column);

/**
 * Token starts the lexer can restart from: outside any comment, string or template substitution. Line starts are
 * preferred; a minified file has few, so any such token will do.
 */
function cuts(source: Source) {
  const tokens: Point[] = [];
  const lines: Point[] = [];
  let substitutions = 0;
  let line = 0;
  source.tokens.forEach((token, index) => {
    const position = source.positions[index]!;
    if (!substitutions) {
      tokens.push(position);
      if (position.line !== line) lines.push(position);
    }
    line = position.endLine;
    if (token.length < 2 || (token[0] !== '`' && token[0] !== '}')) return;
    const opens = token.endsWith('${');
    if (token[0] === '`' && opens) substitutions++;
    else if (token[0] === '}' && !opens) substitutions--;
  });
  return { tokens, lines };
}

/** The quote that reopens the string or template text a forced cut lands in, so its end is not read as a new start. */
function reopen(source: Source, offset: number) {
  const index = source.positions.findLastIndex(position => position.offset < offset);
  if (index < 0 || source.positions[index]!.endOffset <= offset) return '';
  const first = source.tokens[index]![0]!;
  if (first === '}') return '`';
  return /["'`]/.test(first) ? first : '';
}

/** Where this window stops reporting (`report`) and the next starts reading (`start`, with `prefix` put before it). */
function split(text: string, source: Source) {
  const { tokens, lines } = cuts(source);
  for (const points of [lines, tokens]) {
    const report = points.findLast(point => point.offset <= text.length - LOOKAHEAD);
    const start = report && points.findLast(point => point.offset <= report.offset - LOOKBEHIND);
    if (start?.offset) return { start, report: report!, prefix: '' };
  }
  if (text.length < MAX_WINDOW) return;
  const at = (offset: number): Point => {
    const rows = text.slice(0, offset).split(/\r\n?|\n/);
    return { offset, line: rows.length, column: rows.at(-1)!.length + 1 };
  };
  const start = at(text.length - LOOKAHEAD - LOOKBEHIND);
  return { start, report: at(text.length - LOOKAHEAD), prefix: reopen(source, start.offset) };
}

/** Match a file arriving in chunks. Each occurrence and shim comment is passed to `visit` exactly once. */
export async function matchPieces(path: string, chunks: AsyncIterable<Buffer> | Iterable<Buffer>,
  patterns: readonly string[], visit: (piece: Piece) => void) {
  const decoder = new StringDecoder('utf8');
  let text = '';
  // Lines before `text`, and characters of its first line that came before it.
  let lines = 0;
  let columns = 0;
  let from = { line: 1, column: 1 };
  let wanted = WINDOW;
  function place<T extends { line: number; column: number }>(item: T): T {
    return { ...item, line: lines + item.line, column: item.line === 1 ? columns + item.column : item.column };
  }
  function reportPiece(source: Source, until?: { line: number; column: number }) {
    const mine = (item: { line: number; column: number }) => !before(item, from) && (!until || before(item, until));
    visit({
      tokens: source.tokens,
      occurrences: source.occurrences.map(place).filter(mine),
      shims: source.shims.map(place).filter(mine),
    });
  }
  /** Report the front of `text` and drop it; false when more text is needed to cut safely. */
  async function advance() {
    await setImmediate();
    const source = matchSource(path, text, patterns);
    const cut = split(text, source);
    if (!cut) return false;
    const until = place(cut.report);
    reportPiece(source, until);
    from = until;
    const next = place(cut.start);
    lines = next.line - 1;
    columns = next.column - 1 - cut.prefix.length;
    text = cut.prefix + text.slice(cut.start.offset);
    return true;
  }
  async function drain() {
    while (text.length >= wanted) {
      wanted = await advance() ? WINDOW : wanted * 2;
    }
  }
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += WINDOW) {
      text += decoder.write(chunk.subarray(offset, offset + WINDOW));
      await drain();
    }
  }
  text += decoder.end();
  reportPiece(matchSource(path, text, patterns));
}

/** Match one side of a change, however large. Links, submodules and binary files have no text to match. */
export async function matchSide(path: string, side: GuardSide | null, patterns: readonly string[],
  visit: (piece: Piece) => void) {
  if (side?.mode !== '100644' && side?.mode !== '100755') return;
  if (side.large) {
    const chunks = await side.large.read();
    if (chunks) await matchPieces(path, chunks, patterns, visit);
  } else {
    if (!side.bytes) throw new Error('Missing guardrail input');
    if (!side.bytes.includes(0)) await matchPieces(path, [side.bytes], patterns, visit);
  }
}
