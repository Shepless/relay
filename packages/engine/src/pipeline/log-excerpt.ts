// Fits a failed command's output into a character budget by keeping what explains the failure: the lines around each
// failure marker, then the end of the log, rather than only the end (which a passing build step may have filled).

const ANSI = /\u001b\[[0-9;]*m/g;
/** A line that names a failure; case-sensitive so a passing run's "0 failed" or "no errors" stays quiet. */
const FAILURE = /\bFAIL(?:ED)?\b|[✗✖✘✕]|\b(?:Assertion|Syntax|Type|Reference|Range)Error\b|\bError:|\berror TS\d+|\bpanic:|\bTraceback\b|\bnpm ERR!|\b[Ee]xit code (?!0\b)/;
/**
 * A test runner's own verdict on what failed (vitest/jest, pytest, Go, Cargo, TAP, tsc, assertions). It outranks a bare
 * `Error:`, which a passing test of an error path prints too.
 */
export const VERDICT = /^\s*(?:\[[^\]\n]*\]\s*)?FAIL(?:ED)?\b|^\s*--- FAIL:|^\s*not ok \d|^test .+ \.\.\. FAILED\b|^\s*[✗✖✘✕×]\s|^\s*● .+›|^ERROR \S+\.py\b|^error\[E\d+\]|^thread '.*' .*panicked at|^panic:|\berror TS\d+|\bAssertionError\b/;
const CONTEXT_BEFORE = 2;
const CONTEXT_AFTER = 6;
/** Failure blocks kept, first ones first; the rest are omitted. */
const MAX_BLOCKS = 8;
/** A longer line (minified output, a serialised diff) is cut here, only when the output is over budget; a log of few lines may keep more of each (`cap`). */
const MAX_LINE = 300;
/** Highlight bounds when surfacing compact failure lines above technical details. */
const HIGHLIGHT_MAX_CHARS = 240;
/** Separators inserted by `excerptFailures` / `excerptWithVerdicts` that should never show as highlights. */
const EXCERPT_META = /^(?:… \d+ lines omitted …|Failures named during the run:)$/;
/** What one `… N lines omitted …` separator may cost; each block and the tail can be preceded by one. */
const GAP_CHARS = 32;

export const stripAnsi = (text: string): string => text.replace(ANSI, '');

/**
 * Extracts up to `max` compact, unique single-line failure highlights from ANSI-contaminated command output.
 * Prefers runner `VERDICT` lines, then broader `FAILURE` markers, and finally the first non-empty lines.
 */
export function extractHighlights(text: string, max = 5): string[] {
  if (max <= 0) return [];
  const candidates = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '' && !EXCERPT_META.test(line));
  const picked: string[] = [];
  const seen = new Set<string>();
  const take = (matcher: (line: string) => boolean): void => {
    for (const line of candidates) {
      if (picked.length >= max) return;
      if (!matcher(line)) continue;
      const bounded = line.length > HIGHLIGHT_MAX_CHARS ? `${line.slice(0, HIGHLIGHT_MAX_CHARS - 1)}…` : line;
      if (seen.has(bounded)) continue;
      seen.add(bounded);
      picked.push(bounded);
    }
  };
  take((line) => VERDICT.test(line));
  if (picked.length === 0) take((line) => FAILURE.test(line));
  if (picked.length === 0) take(() => true);
  return picked;
}

/**
 * `text` within `budget` characters: unchanged when it fits; otherwise the end of the log (a third of the budget), the
 * failure blocks (each marker line with its context, overlaps merged) and the rest of the budget back from the end,
 * with `… N lines omitted …` where lines were left out. Without a failure marker the start is kept instead of the blocks.
 */
export function excerptFailures(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const plain = stripAnsi(text);
  if (plain.length <= budget) return plain;
  // Separators get at most a quarter of a small budget (many failing checks share 4 KB), so lines always keep the rest.
  const room = budget - Math.min((MAX_BLOCKS + 2) * GAP_CHARS, Math.floor(budget / 4));
  const all = plain.split('\n');
  const tailRoom = Math.floor(room / 3);
  // Few lines share the room evenly, so one huge line (a minified bundle, a single-line report) is not cut to 300 characters;
  // otherwise a small budget cuts lines to what is left after the tail, so a failure line still fits beside it.
  // (-2: the `…` a cut line ends with and its newline, which `fill` counts too.)
  const cap = Math.max(1, Math.min(MAX_LINE, room - tailRoom - 2), Math.floor(room / all.length) - 2);
  const lines = all.map((line) => (line.length > cap ? `${line.slice(0, cap)}…` : line));
  const keep = new Array<boolean>(lines.length).fill(false);
  const backwards = lines.map((_, index) => lines.length - 1 - index);
  let left = room - fill(keep, lines, backwards, tailRoom);
  left -= fill(keep, lines, blocksOf(lines), left);
  fill(keep, lines, backwards, left);
  return render(keep, lines).slice(0, budget);
}

/**
 * `excerptFailures`, led by any of `verdicts` (failing lines seen while the run streamed) that the excerpt of `text`
 * no longer holds, in at most half the budget.
 */
export function excerptWithVerdicts(text: string, verdicts: readonly string[], budget: number): string {
  const excerpt = excerptFailures(text, budget);
  const missing = verdicts.filter((line) => !excerpt.includes(line));
  if (missing.length === 0) return excerpt;
  let header = 'Failures named during the run:';
  for (const line of missing) {
    if (header.length + line.length + 1 > budget / 2) break;
    header += `\n${line}`;
  }
  return `${header}\n\n${excerptFailures(text, budget - header.length - 2)}`;
}

/** Marks lines in `order` as kept until `budget` characters are used, skipping lines already kept; returns what it used. */
function fill(keep: boolean[], lines: readonly string[], order: Iterable<number>, budget: number): number {
  let used = 0;
  for (const index of order) {
    if (keep[index] === true) continue;
    const cost = (lines[index] ?? '').length + 1;
    if (used + cost > budget) break;
    keep[index] = true;
    used += cost;
  }
  return used;
}

/**
 * The line numbers of every runner verdict, then of the first failure blocks (those holding a verdict first), each
 * block's marker lines before its context (so a tight budget keeps the failure itself), or (with no failure at all) of
 * the start of the log.
 */
function blocksOf(lines: readonly string[]): number[] {
  const blocks: { from: number; to: number; markers: number[] }[] = [];
  lines.forEach((line, index) => {
    if (!FAILURE.test(line)) return;
    const from = Math.max(0, index - CONTEXT_BEFORE);
    const to = Math.min(lines.length, index + CONTEXT_AFTER + 1);
    const last = blocks.at(-1);
    if (last !== undefined && from <= last.to) {
      last.to = Math.max(last.to, to);
      last.markers.push(index);
    } else blocks.push({ from, to, markers: [index] });
  });
  if (blocks.length === 0) return lines.map((_, index) => index);
  const isVerdict = (index: number): boolean => VERDICT.test(lines[index] ?? '');
  const verdicts = blocks.flatMap(({ markers }) => markers.filter(isVerdict));
  const ranked = [...blocks].sort((a, b) => Number(b.markers.some(isVerdict)) - Number(a.markers.some(isVerdict)));
  return [...verdicts, ...ranked.slice(0, MAX_BLOCKS).flatMap(({ from, to, markers }) => {
    const marked = new Set(markers);
    return [...markers, ...Array.from({ length: to - from }, (_, offset) => from + offset).filter((index) => !marked.has(index))];
  })];
}

function render(keep: readonly boolean[], lines: readonly string[]): string {
  const out: string[] = [];
  let omitted = 0;
  keep.forEach((kept, index) => {
    if (!kept) {
      omitted += 1;
      return;
    }
    if (omitted > 0) out.push(`… ${omitted} lines omitted …`);
    omitted = 0;
    out.push(lines[index] ?? '');
  });
  if (omitted > 0) out.push(`… ${omitted} lines omitted …`);
  return out.join('\n');
}
