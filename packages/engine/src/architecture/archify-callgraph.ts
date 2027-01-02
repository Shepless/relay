// Pure multi-hop AST import & symbol call-chain tracer over extracted code-analysis facts.
import { isNoisePath } from './archify-normalize';

export interface CallIndexImport {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly symbols?: readonly string[];
}

export interface CallIndexFunction {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
}

export interface RawCallIndex {
  readonly imports: readonly CallIndexImport[];
  readonly functions: readonly CallIndexFunction[];
}

interface TracedHop {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly symbols: readonly string[];
  readonly direction: 'out' | 'in';
  readonly depth: number;
}

export interface CallChainTrace {
  readonly seedFiles: readonly string[];
  readonly chainFiles: readonly { readonly file: string; readonly line: number; readonly reason: string }[];
  readonly hops: readonly TracedHop[];
  readonly matchedFunctions: readonly CallIndexFunction[];
  /** Files with a matching function name that ranked too low to be followed. */
  readonly unfollowedMatches: readonly string[];
}

export interface CallGraphIndex {
  readonly outgoing: ReadonlyMap<string, readonly CallIndexImport[]>;
  readonly incoming: ReadonlyMap<string, readonly CallIndexImport[]>;
  readonly functionsByFile: ReadonlyMap<string, readonly CallIndexFunction[]>;
  readonly allFunctions: readonly CallIndexFunction[];
}

function pushMap<T>(map: Map<string, T[]>, key: string, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

export function buildCallGraphIndex(raw: RawCallIndex | undefined): CallGraphIndex {
  const outgoing = new Map<string, CallIndexImport[]>();
  const incoming = new Map<string, CallIndexImport[]>();
  const functionsByFile = new Map<string, CallIndexFunction[]>();
  const allFunctions: CallIndexFunction[] = [];

  for (const imp of raw?.imports ?? []) {
    if (isNoisePath(imp.from) || isNoisePath(imp.to)) continue;
    pushMap(outgoing, imp.from, imp);
    pushMap(incoming, imp.to, imp);
  }
  for (const fn of raw?.functions ?? []) {
    if (isNoisePath(fn.file)) continue;
    allFunctions.push(fn);
    pushMap(functionsByFile, fn.file, fn);
  }
  return { outgoing, incoming, functionsByFile, allFunctions };
}

const MAX_MATCHES = 8;
const MAX_LISTED_HOPS = 24;

function scoreFunctionName(fn: CallIndexFunction, tokens: readonly string[]): number {
  const lower = fn.name.toLowerCase();
  let score = 0;
  for (const t of tokens) {
    if (lower === t) score += t.length * 4;
    else if (lower.includes(t)) score += t.length * 2;
  }
  return score;
}

function findMatchingFunctions(
  index: CallGraphIndex,
  tokens: readonly string[],
): CallIndexFunction[] {
  if (!tokens.length) return [];
  return index.allFunctions
    .map((fn) => ({ fn, score: scoreFunctionName(fn, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.fn.file.localeCompare(b.fn.file))
    .map((x) => x.fn);
}

function walkDirection(
  seeds: readonly string[],
  adjacency: ReadonlyMap<string, readonly CallIndexImport[]>,
  direction: 'out' | 'in',
  maxDepth: number,
  maxHops: number,
): TracedHop[] {
  const hops: TracedHop[] = [];
  const visited = new Set<string>(seeds);
  const queue: { file: string; depth: number }[] = seeds.map((file) => ({ file, depth: 0 }));

  while (queue.length > 0 && hops.length < maxHops) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    const edges = adjacency.get(cur.file) ?? [];
    for (const imp of edges) {
      if (hops.length >= maxHops) break;
      const nextFile = direction === 'out' ? imp.to : imp.from;
      hops.push({
        from: imp.from,
        to: imp.to,
        line: imp.line,
        symbols: imp.symbols ?? [],
        direction,
        depth: cur.depth + 1,
      });
      if (!visited.has(nextFile)) {
        visited.add(nextFile);
        queue.push({ file: nextFile, depth: cur.depth + 1 });
      }
    }
  }
  return hops;
}

/**
 * Traces both outgoing dependencies and incoming callers 2–3 hops from seed files and matching functions
 * so Q&A Explainers and Stage-2 concern checks follow real AST execution chains across packages.
 */
export function traceCallChains(
  index: CallGraphIndex,
  seedFiles: readonly { readonly file: string; readonly line: number }[],
  questionTokens: readonly string[],
  options: { readonly maxDepth?: number; readonly maxFiles?: number } = {},
): CallChainTrace {
  const maxDepth = options.maxDepth ?? 2;
  const maxFiles = options.maxFiles ?? 16;
  const ranked = findMatchingFunctions(index, questionTokens);
  const matchedFunctions = ranked.slice(0, MAX_MATCHES);
  const followed = new Set(matchedFunctions.map((fn) => fn.file));
  const unfollowedMatches = [...new Set(ranked.slice(MAX_MATCHES).map((fn) => fn.file))].filter((file) => !followed.has(file));
  const seeds = [...new Set([...seedFiles.map((s) => s.file), ...matchedFunctions.map((f) => f.file)])].slice(0, 8);

  const outHops = walkDirection(seeds, index.outgoing, 'out', maxDepth, MAX_LISTED_HOPS);
  const inHops = walkDirection(seeds, index.incoming, 'in', maxDepth, MAX_LISTED_HOPS);
  const hops = [...inHops, ...outHops];

  const chainFiles: { file: string; line: number; reason: string }[] = [];
  const seen = new Set<string>();
  const add = (file: string, line: number, reason: string) => {
    if (!file || seen.has(file) || chainFiles.length >= maxFiles) return;
    seen.add(file);
    chainFiles.push({ file, line, reason });
  };

  for (const s of seedFiles) add(s.file, s.line, 'direct match');
  for (const fn of matchedFunctions) add(fn.file, fn.line, `defines ${fn.name}`);
  for (const h of inHops) add(h.from, h.line, `calls into ${h.to}`);
  for (const h of outHops) add(h.to, 1, `called by ${h.from}:${h.line}`);

  return { seedFiles: seeds, chainFiles, hops, matchedFunctions, unfollowedMatches };
}

export function formatCallChainSummary(trace: CallChainTrace): string {
  if (!trace.hops.length && !trace.matchedFunctions.length) return '';
  const lines: string[] = [];
  if (trace.matchedFunctions.length) {
    lines.push('Matched symbols:');
    for (const fn of trace.matchedFunctions.slice(0, MAX_MATCHES)) {
      lines.push(`- ${fn.name} (${fn.file}:${fn.line})`);
    }
    const unlisted = trace.matchedFunctions.length - MAX_MATCHES;
    if (unlisted > 0) lines.push(`(+${unlisted} more matched symbols not listed)`);
  }
  if (trace.hops.length) {
    lines.push(`Verified AST import & call hops (up to ${MAX_LISTED_HOPS}, so this may not be every one):`);
    const seenEdge = new Set<string>();
    for (const hop of trace.hops) {
      const key = `${hop.from}->${hop.to}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      const syms = hop.symbols.length ? ` [${hop.symbols.slice(0, 4).join(', ')}]` : '';
      lines.push(`- ${hop.from}:${hop.line} -> ${hop.to}${syms}`);
      if (seenEdge.size >= MAX_LISTED_HOPS) break;
    }
  }
  return lines.join('\n');
}
