// Zero-token nomination of places for the AI quality review to inspect. A candidate is never a verdict.
import { extname } from 'node:path';
import { countDecisions } from './complexity';
import { JS_EXTENSIONS } from './code-strip';

type CandidateKind =
  | 'tangled_function' | 'duplicate_logic' | 'dead_file' | 'thin_wrapper' | 'untested_hub'
  | 'widely_used' | 'recently_changed' | 'spot_check';

export interface ArchitectureCandidate {
  readonly kind: CandidateKind;
  readonly path: string;
  readonly partId: string;
  readonly detail: string;
  readonly linkedFiles: readonly string[];
}

export interface CandidateFile {
  readonly path: string; readonly partId: string; readonly lines: number;
  readonly importedByCount: number; readonly edits: number; readonly failedBuilds: number;
  /** Local files this one imports. */
  readonly importsCount: number;
  /** 1 plus the file's branch count. */
  readonly complexity: number;
  readonly hasMatchingTest: boolean;
}

/** What nomination keeps of one file, so file contents are not held for the whole scan. */
export interface SourceDigest {
  readonly functions: readonly { readonly name: string; readonly decisions: number }[];
  readonly blocks: readonly number[];
  /** Rust keeps unit tests in the file they test. */
  readonly inlineTests?: boolean;
}

const MAX_CANDIDATES = 40;
const QUOTAS: Readonly<Record<Exclude<CandidateKind, 'spot_check'>, number>> = {
  tangled_function: 8, duplicate_logic: 8, dead_file: 3, thin_wrapper: 2, untested_hub: 3, widely_used: 4, recently_changed: 4,
};
/** The sample grows past this when more parts are still unread. */
const MIN_SPOT_CHECKS = 8;
const MIN_TANGLED_DECISIONS = 10;
const MIN_HUB_CALLERS = 5;
const MIN_CHANGES = 2;
const MIN_SPOT_CHECK_LINES = 20;
const BLOCK_LINES = 6;
/** Keeps one window in four, chosen by content so copies keep the same ones. */
const BLOCK_SAMPLE = 4;
const MIN_SHARED_BLOCKS = 2;
/** A block or name in more files than this is convention, not a copy. */
const MAX_SHARING_FILES = 5;
const MAX_LINKED = 3;
const MAX_WRAPPER_LINES = 30;
const MAX_WRAPPER_COMPLEXITY = 2;
const LARGE_FILE_LINES = 250;

/** Only where using a file takes an explicit import of it; package-scoped and autoloaded languages would all look dead. */
const EXPLICIT_IMPORT_EXTENSIONS = new Set<string>([...JS_EXTENSIONS, '.vue', '.svelte', '.astro', '.py']);
/** Files a runtime, framework or tool loads by name or place, so nothing needs to import them. */
const ENTRY_NAMES = /^(?:\..*|(?:.*[-_.])?(?:main|index|app|cli|server|worker|mcp|entry|bootstrap|config|setup|preload)|sw|service-worker|client|mod|lib|manage|manifest|wsgi|asgi|conftest|__init__|__main__|page|layout|route|root|loading|error|global-error|not-found|default|template|sitemap|robots|opengraph-image|twitter-image|middleware|instrumentation)(?:\.[^.]+)?\.[^.]+$|\.(?:config|stories|setup)\.[^.]+$|^(?:settings|admin|apps|urls|models)\.py$/i;
const ENTRY_DIRS = /(?:^|\/)(?:migrations|scripts|bin|cmd|pages|routes|public|examples)\//i;
const BARREL_NAME = /(?:^|\/)(?:index|mod|lib|__init__)\.[^.]+$/;
const isEntrypoint = (path: string): boolean => ENTRY_DIRS.test(path) || ENTRY_NAMES.test(path.slice(path.lastIndexOf('/') + 1));

const COMMON_NAMES = new Set([
  'constructor', 'render', 'main', 'init', 'setup', 'index', 'default', 'handle', 'handler', 'toString', 'equals',
  'close', 'start', 'update', 'create', 'delete', 'value', 'execute', '__init__',
]);
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'foreach', 'when', 'match']);

const FUNCTION_HEADERS: readonly RegExp[] = [
  /\b(?:function\*?|def|fn|fun|func(?:\s*\([^)]*\))?)\s+([A-Za-z_]\w*)/,
  /\b(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)?|[A-Za-z_]\w*)\s*(?::[^=]+)?(?:=>|$)/,
  /^\s*(?:[\w<>[\],]+\s+)*([A-Za-z_]\w*)\s*\([^;]*(?:\)\s*(?::[^;={]+)?\{|\(\s*$)/,
];

function hashOf(text: string): number {
  let hash = 2_166_136_261;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16_777_619);
  return hash >>> 0;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** A body runs while lines stay indented past its header; a wrapped signature or opening brace does not end it. */
function bodyFrom(lines: readonly string[], start: number): string {
  const indent = indentOf(lines[start] ?? '');
  let end = start + 1;
  for (; end < lines.length; end += 1) {
    const line = lines[end] ?? '';
    if (line.trim() && indentOf(line) <= indent && !/^\s*[){]/.test(line)) break;
  }
  return lines.slice(start, end).join('\n');
}

function functionName(line: string): string | null {
  for (const header of FUNCTION_HEADERS) {
    const name = header.exec(line)?.[1];
    if (name && !NOT_NAMES.has(name)) return name;
  }
  return null;
}

function blockHashes(content: string): number[] {
  const lines = content.split('\n').map((line) => line.trim())
    .filter((line) => line.length > 3 && !/^(?:import\b|from\b|export \{|#include|using\b|\/\/|\/?\*|#)/.test(line));
  const hashes = new Set<number>();
  for (let i = 0; i + BLOCK_LINES <= lines.length; i += 1) {
    const hash = hashOf(lines.slice(i, i + BLOCK_LINES).join('\n'));
    // The high bits: FNV's low bits barely vary between similar windows.
    if ((hash >>> 16) % BLOCK_SAMPLE === 0) hashes.add(hash);
  }
  return [...hashes];
}

/** `cleaned` is `analysableCode` output (for function shapes); `content` is verbatim (for copied blocks). */
export function digestSource(path: string, content: string, cleaned: string): SourceDigest {
  const ext = extname(path);
  const lines = cleaned.split('\n');
  const functions = lines.flatMap((line, i) => {
    const name = functionName(line);
    return name ? [{ name, decisions: countDecisions(bodyFrom(lines, i), ext) }] : [];
  });
  return { functions, blocks: blockHashes(content), inlineTests: ext === '.rs' && content.includes('#[cfg(test)]') };
}

type Draft = Omit<ArchitectureCandidate, 'partId'> & { readonly score: number };

function tangled(files: readonly CandidateFile[], digests: ReadonlyMap<string, SourceDigest>): Draft[] {
  return files.flatMap((file) => {
    const worst = [...(digests.get(file.path)?.functions ?? [])].sort((a, b) => b.decisions - a.decisions)[0];
    if (!worst || worst.decisions < MIN_TANGLED_DECISIONS) return [];
    return [{ kind: 'tangled_function' as const, path: file.path, detail: `${worst.name} has ${worst.decisions} branches`, linkedFiles: [], score: worst.decisions }];
  });
}

function sharing<K>(files: readonly CandidateFile[], keysOf: (path: string) => Iterable<K>): Map<K, string[]> {
  const owners = new Map<K, string[]>();
  for (const { path } of files) {
    for (const key of new Set(keysOf(path))) {
      const list = owners.get(key);
      if (!list) owners.set(key, [path]);
      else if (list.length <= MAX_SHARING_FILES) list.push(path);
    }
  }
  for (const [key, list] of owners) if (list.length < 2 || list.length > MAX_SHARING_FILES) owners.delete(key);
  return owners;
}

function copiedBlocks(files: readonly CandidateFile[], digests: ReadonlyMap<string, SourceDigest>): Draft[] {
  const pairs = new Map<string, number>();
  for (const paths of sharing(files, (path) => digests.get(path)?.blocks ?? []).values()) {
    paths.forEach((a, i) => {
      for (const b of paths.slice(i + 1)) pairs.set(`${a}\0${b}`, (pairs.get(`${a}\0${b}`) ?? 0) + 1);
    });
  }
  return [...pairs].filter(([, shared]) => shared >= MIN_SHARED_BLOCKS).map(([key, shared]) => {
    const [path = '', other = ''] = key.split('\0');
    return { kind: 'duplicate_logic' as const, path, detail: 'Shares copied blocks of code', linkedFiles: [other], score: 100 + shared };
  });
}

function sameNames(files: readonly CandidateFile[], digests: ReadonlyMap<string, SourceDigest>): Draft[] {
  const owners = sharing(files, (path) => (digests.get(path)?.functions ?? []).map((f) => f.name)
    .filter((name) => name.length >= 5 && !COMMON_NAMES.has(name)));
  return [...owners].map(([name, [path = '', ...others]]) => ({
    kind: 'duplicate_logic' as const, path, detail: `${name} is defined in ${others.length + 1} files`,
    linkedFiles: others.slice(0, MAX_LINKED), score: others.length,
  }));
}

function deadFiles(files: readonly CandidateFile[]): Draft[] {
  return files.filter((f) => f.importedByCount === 0 && EXPLICIT_IMPORT_EXTENSIONS.has(extname(f.path)) && !isEntrypoint(f.path))
    .map((f) => ({ kind: 'dead_file', path: f.path, detail: 'No scanned file was found importing it', linkedFiles: [], score: f.lines }));
}

function thinWrappers(files: readonly CandidateFile[]): Draft[] {
  return files.filter((f) => f.importsCount === 1 && f.lines <= MAX_WRAPPER_LINES && f.complexity <= MAX_WRAPPER_COMPLEXITY && !isEntrypoint(f.path))
    .map((f) => ({ kind: 'thin_wrapper', path: f.path, detail: `${f.lines} lines around one import; may only pass calls through`, linkedFiles: [], score: -f.lines }));
}

/** No branches in a small or barrel file: re-exports, types or constants, with nothing to test. */
const hasNoLogic = (f: CandidateFile): boolean => f.complexity === 1 && (f.lines < LARGE_FILE_LINES || BARREL_NAME.test(f.path));

function untestedHubs(files: readonly CandidateFile[]): Draft[] {
  return files.filter((f) => !f.hasMatchingTest && !hasNoLogic(f) && (f.lines >= LARGE_FILE_LINES || f.importedByCount >= MIN_HUB_CALLERS)).map((f) => ({
    kind: 'untested_hub', path: f.path, detail: `No matching test file; ${f.lines} lines, used by ${f.importedByCount} files`,
    linkedFiles: [], score: f.lines * (1 + f.importedByCount),
  }));
}

function hubs(files: readonly CandidateFile[]): Draft[] {
  return files.filter((f) => f.importedByCount >= MIN_HUB_CALLERS).map((f) => ({
    kind: 'widely_used', path: f.path, detail: `Used by ${f.importedByCount} files`, linkedFiles: [], score: f.importedByCount,
  }));
}

function churned(files: readonly CandidateFile[]): Draft[] {
  return files.filter((f) => f.edits + f.failedBuilds >= MIN_CHANGES).map((f) => ({
    kind: 'recently_changed', path: f.path, detail: f.failedBuilds > 0 ? 'Repaired after failed tests recently' : `Changed ${f.edits} times recently`,
    linkedFiles: [], score: f.edits + f.failedBuilds,
  }));
}

/** Files no signal points at, in an order fixed by their paths, so the review also sees ordinary code. */
function spotChecks(files: readonly CandidateFile[], signalled: ReadonlySet<string>): Draft[] {
  return files.filter((f) => f.lines >= MIN_SPOT_CHECK_LINES && !signalled.has(f.path)).map((f) => ({
    kind: 'spot_check', path: f.path, detail: 'Ordinary file picked as a sample', linkedFiles: [], score: hashOf(f.path),
  }));
}

interface Nomination {
  readonly partOf: ReadonlyMap<string, string>;
  readonly chosen: Map<string, ArchitectureCandidate>;
  /** Parts that have something to nominate but no candidate yet; each has a place held for it while places last. */
  readonly unread: Set<string>;
}

function countByPart(chosen: ReadonlyMap<string, ArchitectureCandidate>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { partId } of chosen.values()) counts.set(partId, (counts.get(partId) ?? 0) + 1);
  return counts;
}

/** The part's next unused draft, unless taking it would use a place held for an unread part. */
function takeNext(queue: Draft[], partId: string, { chosen, unread }: Nomination): Draft | undefined {
  const room = MAX_CANDIDATES - chosen.size;
  if (room <= (unread.has(partId) ? 0 : unread.size)) {
    // Spare room never grows back, so this part is finished.
    queue.length = 0;
    return undefined;
  }
  let next = queue.shift();
  while (next && chosen.has(next.path)) next = queue.shift();
  return next;
}

/** Takes up to `quota` unused drafts, one per part in turn, starting with the parts nominated least so far. */
function takeAcrossParts(drafts: readonly Draft[], quota: number, nomination: Nomination): void {
  const { partOf, chosen, unread } = nomination;
  const queues = new Map<string, Draft[]>();
  for (const draft of [...drafts].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))) {
    const part = partOf.get(draft.path) ?? '';
    const queue = queues.get(part);
    if (queue) queue.push(draft);
    else queues.set(part, [draft]);
  }
  const nominated = countByPart(chosen);
  const order = [...queues].sort(([a], [b]) => (nominated.get(a) ?? 0) - (nominated.get(b) ?? 0) || a.localeCompare(b));
  let taken = 0;
  while (taken < quota && order.some(([, queue]) => queue.length > 0)) {
    for (const [partId, queue] of order) {
      const next = taken < quota ? takeNext(queue, partId, nomination) : undefined;
      if (!next) continue;
      chosen.set(next.path, { kind: next.kind, path: next.path, partId, detail: next.detail, linkedFiles: next.linkedFiles });
      unread.delete(partId);
      taken += 1;
    }
  }
}

/**
 * Up to 40 diverse places to inspect, at most one per file. `files` must hold product source only.
 * A `truncated` scan left importers unread, so it cannot tell which files are dead.
 */
export function nominateCandidates(
  files: readonly CandidateFile[], digests: ReadonlyMap<string, SourceDigest>, { truncated }: { readonly truncated: boolean },
): ArchitectureCandidate[] {
  const partOf = new Map(files.map((f) => [f.path, f.partId]));
  const partIdOf = (draft: Draft): string => partOf.get(draft.path) ?? '';
  const signals: readonly (readonly [keyof typeof QUOTAS, Draft[]])[] = [
    ['tangled_function', tangled(files, digests)],
    ['duplicate_logic', [...copiedBlocks(files, digests), ...sameNames(files, digests)]],
    ['dead_file', truncated ? [] : deadFiles(files)],
    ['thin_wrapper', thinWrappers(files)],
    ['untested_hub', untestedHubs(files)],
    ['widely_used', hubs(files)],
    ['recently_changed', churned(files)],
  ];
  const signalDrafts = signals.flatMap(([, drafts]) => drafts);
  const ordinary = spotChecks(files, new Set(signalDrafts.map((d) => d.path)));
  const nomination: Nomination = { partOf, chosen: new Map(), unread: new Set([...signalDrafts, ...ordinary].map(partIdOf)) };
  for (const [kind, drafts] of signals) takeAcrossParts(drafts, QUOTAS[kind], nomination);

  // A part whose every file has a signal, none within quota, is read through one of those under its true reason.
  const ordinaryParts = new Set(ordinary.map(partIdOf));
  const missed = signalDrafts.filter((d) => nomination.unread.has(partIdOf(d)) && !ordinaryParts.has(partIdOf(d)));
  takeAcrossParts([...ordinary, ...missed], Math.max(MIN_SPOT_CHECKS, nomination.unread.size), nomination);
  return [...nomination.chosen.values()];
}
