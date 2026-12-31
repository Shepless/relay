import type { SubsystemOwner } from '@relay-v3/contract';
import type { readGuardInput } from '../git/guard-input';
import { matchSource } from './match';

type Input = Extract<Awaited<ReturnType<typeof readGuardInput>>, { complete: true }>;
type Source = ReturnType<typeof matchSource>;
type Rules = Map<string, SubsystemOwner[]>;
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
function migration(path: string) {
  const parts = path.split('/');
  const root = parts.findIndex(part => /^migrations?$/i.test(part));
  return root >= 0 && parts.slice(root + 1).some(part => /^v?\d+(?:[._-]|$)/i.test(part));
}

function text(side: Input['changes'][number]['after']) {
  if (!side || !regular(side.mode)) return '';
  if (!side.bytes) throw new Error('Missing guardrail input');
  return side.bytes.includes(0) ? '' : side.bytes.toString('utf8');
}

// Treat each protected span as one unit so two calls with a shared prefix
// cannot splice together. Keep nested hits independently and in source order.
function units(source: Source, outside: Rules) {
  const result: { key: string; hit?: Hit }[] = [];
  let cursor = 0;
  let remaining = 8 * 1024 * 1024;
  function context(end: number) {
    while (cursor < end) {
      const token = source.tokens[cursor++]!;
      if (token !== ';' && token !== ',') result.push({ key: 'token:' + token });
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
  if (!a.slice(start, end).some(unit => unit.hit) || !b.slice(start, stop).some(unit => unit.hit)) return kept;

  const { width, score } = alignmentScores(a, b, start, end, stop);
  traceMatches(score, width, index => keep(start + index));
  return kept;
}

function alignmentScores(a: ReturnType<typeof units>, b: ReturnType<typeof units>, start: number, end: number, stop: number) {
  // Bound the middle diff independently of Git's byte limit. Never grant an
  // allowance when the comparison cannot be completed.
  const width = stop - start + 1;
  const cells = width * (end - start + 1);
  if (cells > 2_000_000) throw new Error('Guardrail token comparison exceeds the check budget');
  const score = new Float64Array(cells);
  for (let i = start; i < end; i++) {
    const weight = a[i]!.hit ? 1 : end + 1;
    let k = (i - start + 1) * width;
    for (let j = start; j < stop; j++) {
      k++;
      score[k] = Math.max(score[k - 1]!, score[k - width]!,
        a[i]!.key === b[j]!.key ? score[k - width - 1]! + weight : 0);
    }
  }
  return { width, score };
}

function traceMatches(score: Float64Array, width: number, keep: (index: number) => void) {
  let k = score.length - 1;
  while (k >= width && k % width) {
    if (score[k] === score[k - width]) k -= width;
    else if (score[k] === score[k - 1]) k--;
    else {
      keep(k % width - 1);
      k -= width + 1;
    }
  }
}

function addRule(rules: Rules, pattern: string, owner: SubsystemOwner) {
  const group = rules.get(pattern);
  if (group) group.push(owner);
  else rules.set(pattern, [owner]);
}

function rulesFor(path: string, owners: readonly SubsystemOwner[]) {
  const outside = new Map<string, SubsystemOwner[]>();
  const pure = new Map<string, SubsystemOwner[]>();
  for (const owner of owners) {
    if (!owner.paths.some(p => p.endsWith('/') ? path.startsWith(p) : path === p)) {
      for (const pattern of owner.protectedPatterns) addRule(outside, pattern, owner);
    }
    const forbidden = owner.pureRoots.filter(root => path.startsWith(root.path)).flatMap(root => root.forbiddenPatterns);
    for (const pattern of new Set(forbidden)) addRule(pure, pattern, owner);
  }
  return { outside, pure };
}

function checkOccurrences(next: Source, before: Input['changes'][number]['before'],
  { outside, pure }: ReturnType<typeof rulesFor>, findings: Finding[]) {
  const { path } = next;
  const previous = before && next.occurrences.some(hit => outside.has(hit.pattern))
    ? matchSource(path, text(before), [...outside.keys()]) : undefined;
  const survived = previous?.occurrences.length ? survivors(previous, next, outside) : undefined;
  for (const hit of next.occurrences) {
    const { pattern, line, column } = hit;
    const outsideOwners = outside.get(pattern);
    if (outsideOwners && !survived?.has(hit)) {
      for (const { job, paths } of outsideOwners) findings.push({ rule: 'outside', path, line, column, pattern, job, paths });
    }
    for (const { job, paths } of pure.get(pattern) ?? []) {
      findings.push({ rule: 'pure', path, line, column, pattern, job, paths });
    }
  }
}

/**
 * Supply the destination HEAD → candidate diff and candidate Git modes for
 * every declared path and ancestor. Pure roots carry their literal I/O imports
 * and calls (e.g. fetch(, Date.now(), new Date(), Math.random()) as approved data.
 */
export function evaluateGuardrails(input: Input, owners: readonly SubsystemOwner[],
  modes: ReadonlyMap<string, string>, now: number): Finding[] {
  if (!Number.isFinite(now)) throw new Error('Invalid guardrail clock');
  const findings: Finding[] = [];
  for (const owner of owners) {
    for (const path of new Set([...owner.paths, ...owner.pureRoots.map(root => root.path)])) {
      if (!present(path, modes)) findings.push({ rule: 'owner', path, job: owner.job });
    }
  }
  for (const { path, before, after } of input.changes) {
    // --no-renames exposes a rename away as a deletion, including binary entries.
    if (before && migration(path)) findings.push({ rule: 'migration', path });
    const source = text(after);
    if (!source) continue;
    const rules = rulesFor(path, owners);
    const next = matchSource(path, source, [...rules.outside.keys(), ...rules.pure.keys()]);
    for (const shim of next.shims) {
      if (shim.expiresAt === null || shim.expiresAt <= now) findings.push({ rule: 'shim', path, ...shim });
    }
    checkOccurrences(next, before, rules, findings);
  }
  return findings;
}
