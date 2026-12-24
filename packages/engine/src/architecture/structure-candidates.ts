// Zero-token nomination of structural places: large mixed files, decisions repeated across files, reaches past a part's
// entrypoint. Like every candidate, a group is somewhere to look and never a verdict.
import { extname } from 'node:path';
import type { ArchitectureCandidate } from './candidates';
import { extractScriptContent, JS_EXTENSIONS, stripCommentsOnly } from './code-strip';
import { bodyFrom, closingBrace, functionName, indentOf } from './function-shapes';
import { SFC_EXTENSIONS } from './polyglot';

export interface StructureDigest {
  /** The largest function of each separate cluster in a large file; fewer than two is one job. */
  readonly clusters: readonly string[];
  /** Sorted literal variants of each thing the file switches or compares on. */
  readonly decisions: readonly (readonly string[])[];
}

export interface StructureFile {
  readonly path: string; readonly partId: string; readonly lines: number;
  /** 1 plus the file's branch count. */
  readonly complexity: number;
}

interface StructurePart { readonly id: string; readonly name: string; readonly path: string; }

const MAX_GROUPS = 8;
const MAX_PATHS = 3;
const LARGE_MIXED_LINES = 450;
/** Fewer branches per line than this is a table, a schema or a list of declarations. */
const MIN_BRANCH_DENSITY = 0.04;
const MIN_CLUSTER_LINES = 60;
const MAX_UNITS = 200;
/** An import more units than this share is plumbing, and joins nothing. */
const COMMON_IMPORT_SHARE = 0.6;
const MIN_VARIANTS = 3;
const MAX_VARIANTS = 8;
const MAX_DECISIONS_PER_FILE = 4;
const MIN_DECIDING_FILES = 3;
const MAX_POSTINGS = 8;

const COMMON_VARIANTS = new Set([
  'string', 'number', 'boolean', 'object', 'undefined', 'function', 'symbol', 'bigint', 'null', 'none', 'true', 'false', 'default',
]);
const JS_LIKE = new Set<string>([...JS_EXTENSIONS, ...SFC_EXTENSIONS]);
const GENERATED = /@generated\b|\bDO NOT EDIT\b/;

const words = (text: string): string[] => text.match(/[A-Za-z_$][\w$]*/g) ?? [];

function importedNames(code: string, ext: string): Set<string> {
  const clauses = JS_LIKE.has(ext)
    ? [...code.matchAll(/\bimport\s+(?!type\b)([\w$*\s{},]+?)\s+from\b/g)].map((m) => (m[1] ?? '').replace(/\btype\s+[\w$]+(?:\s+as\s+[\w$]+)?/g, ''))
    : ext === '.py' ? [...code.matchAll(/^(?:from\s+[\w.]+\s+)?import\s+(\([^)]*\)|[^\n]+)/gm)].map((m) => m[1] ?? '') : [];
  // `a as b` binds only `b`.
  return new Set(clauses.flatMap((clause) => words(clause.replace(/(?:[\w$]+|\*)\s+as\s+/g, ''))));
}

interface Unit { readonly name: string; readonly lines: number; readonly uses: ReadonlySet<string>; }

const CLASS_HEADER = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|impl)\b/;

/** Top-level functions, and the methods of a top-level class. */
function unitsOf(cleaned: string): Unit[] {
  const lines = cleaned.split('\n');
  const units: Unit[] = [];
  let inClass = false;
  let memberIndent: number | null = null;
  for (let i = 0; i < lines.length && units.length < MAX_UNITS; i += 1) {
    const line = lines[i] ?? '';
    const indent = indentOf(line);
    if (indent === 0 && /^[A-Za-z_]/.test(line)) {
      inClass = CLASS_HEADER.test(line);
      memberIndent = null;
    }
    const name = functionName(line);
    if (!name || (indent > 0 && !(inClass && indent === (memberIndent ?? indent)))) continue;
    if (indent > 0) memberIndent = indent;
    const body = bodyFrom(lines, i);
    units.push({ name, lines: body.split('\n').length, uses: new Set(words(body)) });
  }
  return units;
}

/** Joins units that call one another or share an import. */
function clusterUnits(units: readonly Unit[], imports: ReadonlySet<string>): { units: Unit[]; importing: boolean }[] {
  const parent = units.map((_, i) => i);
  const rootOf = (i: number): number => (parent[i] === i ? i : (parent[i] = rootOf(parent[i] ?? i)));
  const join = (a: number, b: number): void => { parent[rootOf(a)] = rootOf(b); };
  const users = new Map([...imports].map((name) => [name, units.flatMap((unit, i) => (unit.uses.has(name) ? [i] : []))]));
  const ceiling = Math.max(2, units.length * COMMON_IMPORT_SHARE);
  const own = [...users.values()].filter((list) => list.length > 0 && list.length <= ceiling);
  for (const [first = 0, ...rest] of own) for (const other of rest) join(first, other);
  const byName = new Map(units.map((unit, i) => [unit.name, i]));
  units.forEach((unit, i) => {
    for (const word of unit.uses) {
      const called = byName.get(word);
      if (called !== undefined) join(i, called);
    }
  });
  const importing = new Set(own.flat().map(rootOf));
  const clusters = new Map<number, Unit[]>();
  units.forEach((unit, i) => clusters.set(rootOf(i), [...(clusters.get(rootOf(i)) ?? []), unit]));
  return [...clusters].map(([root, members]) => ({ units: members, importing: importing.has(root) }));
}

const sizeOf = (units: readonly Unit[]): number => units.reduce((sum, unit) => sum + unit.lines, 0);

function clustersOf(code: string, cleaned: string, ext: string): string[] {
  return clusterUnits(unitsOf(cleaned), importedNames(code, ext))
    .filter((cluster) => cluster.importing && sizeOf(cluster.units) >= MIN_CLUSTER_LINES)
    .sort((a, b) => sizeOf(b.units) - sizeOf(a.units))
    .map((cluster) => [...cluster.units].sort((a, b) => b.lines - a.lines)[0]?.name ?? '');
}

const COMPARISON = /(?<!\btypeof\s+)(?<![\w$.])([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\s*(?:===|!==|==|!=)\s*(["'])([\w:./-]{2,40})\2/g;
const BRACE_SWITCH = /\b(?:switch|match)\s*\(?\s*([\w$]+(?:\??\.[\w$]+)*)(?:\(\))?\s*\)?\s*\{/g;
/** A `case` label, or a string arm of a Rust `match`. */
const CASE_LABEL = /\bcase\s+(["'])([\w:./-]{2,40})\1|(["'])([\w:./-]{2,40})\3\s*(?:=>|\|(?!\|))/g;

/** What is decided on, by its last name, so `slice.state` and `s.state` are one thing. */
const subjectOf = (expression: string): string => expression.replace(/\.as_str$/, '').split('.').at(-1)?.replace('?', '') ?? '';

function switchBlocks(code: string, ext: string): { subject: string; block: string }[] {
  if (ext !== '.py') {
    return [...code.matchAll(BRACE_SWITCH)].map((m) => {
      const open = m.index + m[0].length - 1;
      return { subject: subjectOf(m[1] ?? ''), block: code.slice(open, closingBrace(code, open)) };
    });
  }
  const lines = code.split('\n');
  return lines.flatMap((line, i) => {
    const subject = /^\s*match\s+([\w.]+)\s*:/.exec(line)?.[1];
    return subject ? [{ subject: subjectOf(subject), block: bodyFrom(lines, i) }] : [];
  });
}

function decisionsOf(code: string, ext: string): string[][] {
  const bySubject = new Map<string, Set<string>>();
  const add = (subject: string, variant: string): void => {
    if (COMMON_VARIANTS.has(variant.toLowerCase())) return;
    const variants = bySubject.get(subject);
    if (variants) variants.add(variant);
    else bySubject.set(subject, new Set([variant]));
  };
  for (const m of code.matchAll(COMPARISON)) add(subjectOf(m[1] ?? ''), m[3] ?? '');
  for (const { subject, block } of switchBlocks(code, ext)) {
    for (const m of block.matchAll(CASE_LABEL)) add(subject, m[2] ?? m[4] ?? '');
  }
  return [...bySubject.values()].filter((variants) => variants.size >= MIN_VARIANTS)
    .sort((a, b) => b.size - a.size).slice(0, MAX_DECISIONS_PER_FILE)
    .map((variants) => [...variants].sort().slice(0, MAX_VARIANTS));
}

/** `cleaned` is `analysableCode` output (for function shapes); literals are read from `content` less its comments. */
export function digestStructure(path: string, content: string, cleaned: string): StructureDigest {
  const ext = extname(path);
  if (GENERATED.test(content.slice(0, 500))) return { clusters: [], decisions: [] };
  // A template is prose: an apostrophe in it would open a string and hide the comments after it.
  const code = SFC_EXTENSIONS.has(ext) ? stripCommentsOnly(extractScriptContent(content, ext), '.ts') : stripCommentsOnly(content, ext);
  const large = content.split('\n').length >= LARGE_MIXED_LINES;
  return { clusters: large ? clustersOf(code, cleaned, ext) : [], decisions: decisionsOf(code, ext) };
}

type Group = ArchitectureCandidate & { readonly score: number };

function largeMixed(files: readonly StructureFile[], digests: ReadonlyMap<string, StructureDigest>): Group[] {
  return files.flatMap((file) => {
    const [first, second] = digests.get(file.path)?.clusters ?? [];
    const dense = (file.complexity - 1) / file.lines >= MIN_BRANCH_DENSITY;
    if (file.lines < LARGE_MIXED_LINES || !dense || !first || !second) return [];
    return [{
      kind: 'large_mixed_file' as const, path: file.path, partId: file.partId, linkedFiles: [], score: file.lines,
      detail: `${file.lines} lines with separate groups of functions around ${first} and ${second}`,
    }];
  });
}

/** Every choice of three, so files that handle most of the same variants still meet. */
function triples(variants: readonly string[]): string[] {
  return variants.flatMap((a, i) => variants.slice(i + 1).flatMap((b, j) => variants.slice(i + j + 2).map((c) => `${a}\0${b}\0${c}`)));
}

interface Decision { readonly paths: readonly string[]; readonly variants: ReadonlySet<string>; }

const overlap = <T>(a: Iterable<T>, b: ReadonlySet<T>): number => [...a].filter((item) => b.has(item)).length;

/** Widest first, dropping any that mostly repeats a wider one: two shared variants in two shared files. */
function distinctDecisions(decisions: readonly Decision[]): Decision[] {
  const kept: Decision[] = [];
  const widest = [...decisions].sort((a, b) => b.paths.length - a.paths.length || b.variants.size - a.variants.size
    || (a.paths[0] ?? '').localeCompare(b.paths[0] ?? ''));
  for (const next of widest) {
    const paths = new Set(next.paths);
    if (!kept.some((seen) => overlap(seen.variants, next.variants) >= 2 && overlap(seen.paths, paths) >= 2)) kept.push(next);
  }
  return kept;
}

function repeatedDecisions(files: readonly StructureFile[], digests: ReadonlyMap<string, StructureDigest>): Group[] {
  const postings = new Map<string, string[]>();
  for (const { path } of files) {
    for (const key of new Set((digests.get(path)?.decisions ?? []).flatMap(triples))) {
      const paths = postings.get(key);
      if (!paths) postings.set(key, [path]);
      else if (paths.length < MAX_POSTINGS) paths.push(path);
    }
  }
  // Triples shared by the very same files are one decision.
  const shared = new Map<string, Set<string>>();
  for (const [key, paths] of postings) {
    if (paths.length < MIN_DECIDING_FILES) continue;
    const joined = paths.join('\0');
    shared.set(joined, new Set([...(shared.get(joined) ?? []), ...key.split('\0')]));
  }
  const partOf = new Map(files.map((file) => [file.path, file.partId]));
  const decisions = [...shared].map(([joined, variants]) => ({ paths: joined.split('\0'), variants }));
  return distinctDecisions(decisions).map(({ paths, variants }) => {
    const [path = '', ...others] = paths;
    const named = [...variants].sort().slice(0, MAX_VARIANTS).join(', ');
    return {
      kind: 'repeated_decision' as const, path, partId: partOf.get(path) ?? '', linkedFiles: others.slice(0, MAX_PATHS - 1),
      detail: `${paths.length}${paths.length === MAX_POSTINGS ? ' or more' : ''} files each decide between ${named}`,
      score: paths.length * 100 + variants.size,
    };
  });
}

const BARREL = /^(?:index|mod|lib|__init__)\.[^./]+$/;
const isBarrel = (path: string): boolean => BARREL.test(path.slice(path.lastIndexOf('/') + 1));

/** The barrel at a part's root or `src/`. */
function entrypointOf(part: StructurePart, files: readonly StructureFile[]): string | undefined {
  const root = part.path === '.' ? '' : `${part.path}/`;
  return files.find((file) => file.partId === part.id && file.path.startsWith(root) && isBarrel(file.path)
    && /^(?:src\/)?[^/]+$/.test(file.path.slice(root.length)))?.path;
}

function boundaryReaches(
  files: readonly StructureFile[], parts: readonly StructurePart[], runtimeImports: ReadonlyMap<string, readonly string[]>,
): Group[] {
  const partOf = new Map(files.map((file) => [file.path, file.partId]));
  const entrypoints = new Map(parts.map((part) => [part.id, entrypointOf(part, files)]));
  const reaches = new Map<string, { from: string; to: string }[]>();
  for (const { path: from, partId } of files) {
    for (const to of runtimeImports.get(from) ?? []) {
      const target = partOf.get(to);
      if (target === undefined || target === partId || !entrypoints.get(target) || isBarrel(to)) continue;
      const list = reaches.get(target);
      if (list) list.push({ from, to });
      else reaches.set(target, [{ from, to }]);
    }
  }
  return parts.flatMap((part) => {
    const [first, ...rest] = reaches.get(part.id) ?? [];
    const entrypoint = entrypoints.get(part.id);
    if (!first || !entrypoint) return [];
    const importers = new Set([first, ...rest].map((reach) => reach.from)).size;
    return [{
      kind: 'boundary_reach' as const, path: first.from, partId: partOf.get(first.from) ?? '',
      linkedFiles: [first.to, entrypoint].slice(0, MAX_PATHS - 1), score: importers,
      detail: `${importers} ${importers === 1 ? 'file imports' : 'files import'} internal files of ${part.name}, past its entrypoint`,
    }];
  });
}

/** Up to 8 groups, taken from each signal in turn, strongest first. `files` must hold product source only. */
export function nominateStructure(input: {
  readonly files: readonly StructureFile[]; readonly parts: readonly StructurePart[];
  readonly digests: ReadonlyMap<string, StructureDigest>; readonly runtimeImports: ReadonlyMap<string, readonly string[]>;
}): ArchitectureCandidate[] {
  const files = [...input.files].sort((a, b) => a.path.localeCompare(b.path));
  const signals = [
    repeatedDecisions(files, input.digests),
    boundaryReaches(files, input.parts, input.runtimeImports),
    largeMixed(files, input.digests),
  ].map((groups) => groups.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.detail.localeCompare(b.detail)));
  return Array.from({ length: MAX_GROUPS }, (_, at) => signals.flatMap((groups) => groups.slice(at, at + 1))).flat()
    .slice(0, MAX_GROUPS).map(({ kind, path, partId, detail, linkedFiles }) => ({ kind, path, partId, detail, linkedFiles }));
}
