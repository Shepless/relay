import type { SubsystemOwner } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import type { GuardChange } from '../git/guard-input';
import { matchSource } from './match';
import { matchSide } from './pieces';
import { rulesFor, type Rules } from './rules';

type Input = { changes: readonly GuardChange[] };
const MAX_FINDINGS = 1024;
/** Tokens of a span that tell two calls apart in a file compared in pieces. */
const KEY_TOKENS = 64;
type Source = ReturnType<typeof matchSource>;
type Hit = Source['occurrences'][number];
type Finding =
  | { rule: 'migration'; path: string }
  | { rule: 'owner'; path: string; job: string }
  | { rule: 'shim'; path: string; line: number; column: number; marker: string; expiresAt: number | null }
  | { rule: 'outside' | 'pure'; path: string; line: number; column: number; pattern: string; job: string; paths: readonly string[] };

function regular(mode: string | undefined) {
  return mode === '100644' || mode === '100755';
}

// Exact, slashless Git tree keys. Never resolve links or consult a working copy.
function present(path: string, modes: ReadonlyMap<string, string>) {
  const parts = path.split('/');
  const leaf = parts.pop();
  let parent = '';
  for (const part of parts) {
    parent += part;
    if (modes.get(parent) !== '040000') return false;
    parent += '/';
  }
  return !leaf || regular(modes.get(path));
}

// Below a migration(s) directory at any depth, a file or ancestor folder starts
// with digits (optional V prefix), followed by end, dot, underscore or hyphen.
// Test files (name.test.ext, name.spec.ext) are not migrations.
function migration(path: string) {
  if (/\.(?:test|spec)\.[^./]+$/i.test(path)) return false;
  const parts = path.split('/');
  const root = parts.findIndex(part => /^migrations?$/i.test(part));
  return root >= 0 && parts.slice(root + 1).some(part => /^v?\d+(?:[._-]|$)/i.test(part));
}

function text(side: GuardChange['after']) {
  if (!side || !regular(side.mode) || side.large) return '';
  if (!side.bytes) throw new Error('Missing guardrail input');
  return side.bytes.includes(0) ? '' : side.bytes.toString('utf8');
}

// Treat each protected span as one unit so two calls with a shared prefix
// cannot splice together. Keep nested hits independently and in source order.
// A `;` directly inside parentheses is a loop-header slot; any other `;`,
// including one in a block nested inside a call's parentheses, ends a statement.
const openers: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
function units(source: Source, outside: Rules) {
  const result: { key: string; hit?: Hit; terminator?: true }[] = [];
  const header: boolean[] = [];
  const stack: string[] = [];
  for (const token of source.tokens) {
    const opener = openers[token];
    if (opener && stack.at(-1) === opener) stack.pop();
    header.push(stack.at(-1) === '(');
    if (token === '(' || token === '[' || token === '{') stack.push(token);
  }
  let cursor = 0;
  let remaining = 8 * 1024 * 1024;
  function context(end: number) {
    while (cursor < end) {
      const token = source.tokens[cursor];
      result.push(token === ';' && !header[cursor] ? { key: 'token:;', terminator: true } : { key: 'token:' + token });
      cursor++;
    }
  }
  for (const hit of source.occurrences) {
    if (!outside.has(hit.pattern)) continue;
    context(hit.start);
    const key = JSON.stringify([hit.pattern, source.tokens.slice(hit.start, hit.end)]);
    remaining -= key.length;
    if (remaining < 0) throw new Error('Guardrail nested spans exceed the check budget');
    result.push({ key, hit });
    cursor = Math.max(cursor, hit.end);
  }
  context(source.tokens.length);
  return result;
}

// Prefer surviving context over matching a call across a move, even when
// the call crosses just one identifier. Equal spans pair at most once.
function survivors(before: Source, after: Source, outside: Rules) {
  const a = units(before, outside);
  const b = units(after, outside);
  const kept = new Set<Hit>();
  function keep(index: number) {
    const hit = b[index]!.hit;
    if (hit) kept.add(hit);
  }
  let start = 0;
  let end = a.length;
  let stop = b.length;
  while (start < Math.min(end, stop) && a[start]!.key === b[start]!.key) {
    keep(start);
    start++;
  }
  while (end > start && stop > start && a[end - 1]!.key === b[stop - 1]!.key) {
    keep(--stop);
    end--;
  }
  // Unrelated edits can span a large file. Only align a middle region
  // when there are protected occurrences left on both sides to compare.
  const oldUnits = a.slice(start, end);
  const newUnits = b.slice(start, stop);
  if (oldUnits.some(unit => unit.hit) && newUnits.some(unit => unit.hit)) {
    align(oldUnits, newUnits, index => keep(start + index));
  }
  return kept;
}

type Units = ReturnType<typeof units>;

// A delimiter between two protected calls can go away with either call, and a
// statement terminator never outweighs a surviving statement. Structural
// separators (loop headers, array slots) anchor the span like identifiers.
function cost(units: Units, index: number, context: number) {
  const unit = units[index]!;
  if (unit.hit) return 2;
  if (unit.terminator) return 1;
  if ((unit.key === 'token:;' || unit.key === 'token:,') && units[index - 1]?.hit && units[index + 1]?.hit) return 1;
  return context;
}

// Widen the diagonal band until no path leaving it can tie the best edit cost.
// Store only traceback directions and two rows of costs.
function align(a: Units, b: Units, keep: (index: number) => void) {
  const context = 2 * (a.length + b.length) + 1;
  const limit = Math.max(a.length, b.length);
  let radius = Math.max(4, Math.abs(a.length - b.length));
  for (;;) {
    const width = Math.min(b.length + 1, 2 * radius + 1);
    const cells = width * (a.length + 1);
    if (cells > 2_000_000) throw new Error('Guardrail token comparison exceeds the check budget');
    const directions = new Uint8Array(cells);
    let previous = new Float64Array(width);
    let row = new Float64Array(width);
    let boundary = Infinity;
    function scoreRow(i: number) {
      const left = Math.max(0, i - radius);
      const offset = left - Math.max(0, i - 1 - radius);
      const right = Math.min(b.length, i + radius);
      for (let j = left; j <= right; j++) {
        const k = j - left;
        if (i + j === 0) {
          row[k] = 0;
          continue;
        }
        const remove = i && j < i + radius ? previous[k + offset]! + cost(a, i - 1, context) : Infinity;
        const insert = k ? row[k - 1]! + cost(b, j - 1, context) : Infinity;
        const match = Math.min(i, j) && a[i - 1]!.key === b[j - 1]!.key ? previous[k + offset - 1]! : Infinity;
        const best = Math.min(remove, insert, match);
        row[k] = best;
        directions[i * width + k] = best === remove ? 1 : best === insert ? 2 : 0;
        if (Math.abs(i - j) === radius) boundary = Math.min(boundary, best);
      }
    }
    for (let i = 0; i <= a.length; i++) {
      scoreRow(i);
      [previous, row] = [row, previous];
    }
    const total = previous[b.length - Math.max(0, a.length - radius)]!;
    if (radius >= limit || total <= boundary) {
      traceMatches(directions, width, radius, a.length, b.length, keep);
      return;
    }
    radius = Math.min(limit, radius * 2);
  }
}

function traceMatches(directions: Uint8Array, width: number, radius: number, i: number, j: number,
  keep: (index: number) => void) {
  while (i && j) {
    const direction = directions[i * width + j - Math.max(0, i - radius)];
    if (direction === 1) i--;
    else if (direction === 2) j--;
    else {
      keep(--j);
      i--;
    }
  }
}

function checkOccurrences(next: Source, before: GuardChange['before'],
  { outside, pure }: ReturnType<typeof rulesFor>, report: (finding: Finding) => void) {
  const { path } = next;
  const previous = before && next.occurrences.some(hit => outside.has(hit.pattern))
    ? matchSource(path, text(before), [...outside.keys()]) : undefined;
  const survived = previous?.occurrences.length ? survivors(previous, next, outside) : undefined;
  for (const hit of next.occurrences) {
    const { pattern, line, column } = hit;
    const outsideOwners = outside.get(pattern);
    if (outsideOwners && !survived?.has(hit)) {
      for (const { job, paths } of outsideOwners) report({ rule: 'outside', path, line, column, pattern, job, paths });
    }
    for (const { job, paths } of pure.get(pattern) ?? []) {
      report({ rule: 'pure', path, line, column, pattern, job, paths });
    }
  }
}

/**
 * The same rules for a file too large to compare token by token: both versions are read in pieces, and an outside
 * use survives when the old file held the same call or import, wherever it was.
 */
async function checkLarge({ path, before, after }: GuardChange, { outside, pure }: ReturnType<typeof rulesFor>, now: number,
  report: (finding: Finding) => void, progress: () => void) {
  const patterns = [...outside.keys(), ...pure.keys()];
  const known = new Map<string, number>();
  const key = (tokens: readonly string[], { pattern, start, end }: Hit) => createHash('sha256')
    .update(JSON.stringify([pattern, end - start, tokens.slice(start, Math.min(end, start + KEY_TOKENS))])).digest('base64');
  if (outside.size) {
    await matchSide(path, before, [...outside.keys()], ({ tokens, occurrences }) => {
      progress();
      for (const hit of occurrences) {
        const span = key(tokens, hit);
        known.set(span, (known.get(span) ?? 0) + 1);
      }
    });
  }
  function survived(tokens: readonly string[], hit: Hit) {
    const span = key(tokens, hit);
    const left = known.get(span);
    if (left) known.set(span, left - 1);
    return !!left;
  }
  await matchSide(path, after, patterns, ({ tokens, occurrences, shims }) => {
    progress();
    for (const shim of shims) {
      if (shim.expiresAt === null || shim.expiresAt <= now) report({ rule: 'shim', path, ...shim });
    }
    for (const hit of occurrences) {
      const { pattern, line, column } = hit;
      const outsideOwners = outside.get(pattern);
      if (outsideOwners && !survived(tokens, hit)) {
        for (const { job, paths } of outsideOwners) report({ rule: 'outside', path, line, column, pattern, job, paths });
      }
      for (const { job, paths } of pure.get(pattern) ?? []) report({ rule: 'pure', path, line, column, pattern, job, paths });
    }
  });
}

/**
 * Supply the destination HEAD → candidate diff and candidate Git modes for
 * every declared path and ancestor. Pure roots carry their literal I/O imports
 * and calls (e.g. fetch(, Date.now(), new Date(), Math.random()) as approved data.
 */
export function createGuardrailEvaluator(owners: readonly SubsystemOwner[],
  modes: ReadonlyMap<string, string>, now: number, progress: () => void = () => {}) {
  if (!Number.isFinite(now)) throw new Error('Invalid guardrail clock');
  const findings: Finding[] = [];
  let omitted = 0;
  function report(finding: Finding) {
    if (findings.length < MAX_FINDINGS) findings.push(finding);
    else omitted++;
  }
  for (const owner of owners) {
    for (const path of new Set([...owner.paths, ...owner.pureRoots.map(root => root.path)])) {
      if (!present(path, modes)) report({ rule: 'owner', path, job: owner.job });
    }
  }
  /** Returns a promise only for a file that has to be read in pieces; await it before the next change. */
  function checkChange(change: GuardChange): void | Promise<void> {
    const { path, before, after } = change;
    // --no-renames exposes a rename away as a deletion, including binary entries.
    if (before && migration(path)) report({ rule: 'migration', path });
    // Oversized files that are not source code are assets: only their path and mode are checked.
    if (after && regular(after.mode) && (after.large ? after.large.source : before?.large)) {
      return checkLarge(change, rulesFor(path, owners), now, report, progress);
    }
    const source = text(after);
    if (!source) return;
    const rules = rulesFor(path, owners);
    const next = matchSource(path, source, [...rules.outside.keys(), ...rules.pure.keys()]);
    for (const shim of next.shims) {
      if (shim.expiresAt === null || shim.expiresAt <= now) report({ rule: 'shim', path, ...shim });
    }
    checkOccurrences(next, before, rules, report);
  }
  /** `omitted` counts violations found beyond the ones listed. */
  return { checkChange, findings, omitted: () => omitted };
}

export function evaluateGuardrails(input: Input, owners: readonly SubsystemOwner[],
  modes: ReadonlyMap<string, string>, now: number): Finding[] {
  const { checkChange, findings } = createGuardrailEvaluator(owners, modes, now);
  for (const change of input.changes) {
    if (checkChange(change)) throw new Error('A file read in pieces needs createGuardrailEvaluator');
  }
  return findings;
}
