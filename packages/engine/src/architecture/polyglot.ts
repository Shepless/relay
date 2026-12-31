// Polyglot language registry, comment/string stripping, complexity measurement, workspace part discovery,
// and 18+ language local-import extraction for the zero-token architecture scanner.
import { createHash } from 'node:crypto';
import { extname, posix } from 'node:path';
import { extractScriptContent, JS_EXTENSIONS, referenceMask } from './code-strip';
import { collectImportTargets, loadAliasConfigs, readJsonc, resolvePathAlias, type AliasConfig } from './tsconfig-paths';

export const SFC_EXTENSIONS = new Set(['.vue', '.svelte', '.astro']);
const JVM_EXTENSIONS = new Set(['.java', '.kt', '.kts', '.scala']);
const C_EXTENSIONS = new Set(['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx']);
const ELIXIR_EXTENSIONS = new Set(['.ex', '.exs']);
const SHELL_EXTENSIONS = new Set(['.sh', '.bash']);

const SOURCE_EXTENSIONS = new Set<string>([
  ...JS_EXTENSIONS, ...SFC_EXTENSIONS,
  '.py', '.go', '.rs',
  ...JVM_EXTENSIONS, ...C_EXTENSIONS,
  '.cs', '.swift', '.dart', '.rb', '.php',
  ...ELIXIR_EXTENSIONS, '.lua', ...SHELL_EXTENSIONS,
]);

export const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', '.next', '.turbo',
  'coverage', '__pycache__', '.venv', 'venv', 'vendor', 'third_party', '.relay-v3', 'fixtures',
  '.dart_tool', '.nuxt', '.svelte-kit', '.gradle', '.build', 'Pods', 'DerivedData', 'obj',
]);

export { discoverParts, type DiscoveredPart } from './workspace-discovery';
import { ancestors, type TreeReader, type DiscoveredPart } from './workspace-discovery';

const TEST_AND_GENERATED_PATTERNS = [
  /\.d\.[mc]?ts$/, /\.min\.js$/, /\.(?:test|spec|generated|fixture)\.[^.]+$/, /^(?:fixture|fake-wire)\.[^.]+$/,
  /-fixture\.[^.]+$/, /_test\.(?:go|py|rs|dart|rb|exs|c|cc|cpp|sh|lua)$/, /^test_.*\.py$/,
  /_spec\.(?:rb|lua)$/, /(?:Tests?|Spec|Suite)\.(?:java|kt|scala|cs|swift|php)$/,
  /_generated\.[^.]+$/, /\.pb\.[^.]+$/, /_pb2\.py$/, /\.g\.dart$/, /\.freezed\.dart$/, /\.designer\.cs$/i,
];

const isIgnoredSourceFile = (name: string): boolean => TEST_AND_GENERATED_PATTERNS.some((p) => p.test(name));
export const isSourceExtension = (name: string): boolean => SOURCE_EXTENSIONS.has(extname(name));
export const isSupportedSource = (name: string): boolean => SOURCE_EXTENSIONS.has(extname(name)) && !isIgnoredSourceFile(name);

const TEST_DIR = /(?:^|\/)(?:__tests__|__mocks__|tests?|specs?|testdata)\//i;
/** .NET keeps tests in a sibling project, `MyApp.Tests/`. */
const DOTNET_TEST_DIR = /[^/]\.(?:Unit|Integration)?Tests?\//;
const TEST_NAME = /^test_(?=.*\.py$)|(?:\.(?:test|spec)|_test|_spec|(?<=[a-z0-9])(?:Tests?|Spec|Suite))(?=\.[^.]+$)/;
const stemOf = (name: string): string => name.slice(0, name.length - extname(name).length);
/** A test or test fixture, by its folder or its name. */
export const isTestPath = (path: string): boolean => {
  const testNamed = TEST_NAME.test(path.slice(path.lastIndexOf('/') + 1));
  return testNamed || TEST_DIR.test(path);
};
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1);

/** Whether a product file has a test named after it, beside it or in a test folder. */
export function testMatcher(paths: readonly string[]): (path: string) => boolean {
  const beside = new Set<string>();
  const inTestDirs = new Set<string>();
  for (const path of paths) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const testNamed = TEST_NAME.test(name);
    const inTestDir = TEST_DIR.test(path) || (testNamed && DOTNET_TEST_DIR.test(path));
    if (!inTestDir && !testNamed) continue;
    // `store.integration.test.ts` is a test of `store` too.
    const stem = stemOf(name.replace(TEST_NAME, ''));
    for (const subject of [stem, stem.split('.')[0] ?? stem]) {
      if (inTestDir) inTestDirs.add(subject);
      else beside.add(`${dirOf(path)}${subject}`);
    }
  }
  return (path) => {
    const stem = stemOf(path.slice(path.lastIndexOf('/') + 1));
    return beside.has(`${dirOf(path)}${stem}`) || inTestDirs.has(stem);
  };
}
const DATA_LINE = /^[\s\d.,:;"'`[\]{}()+-]*$/;
const NUMBER_LITERAL = /\b(?:0x[\da-f]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)\b/gi;

/** Tables, weights and bundles: mostly bare literals, or lines far too long to be hand-written. */
function isDataContent(content: string): boolean {
  const lines = content.split('\n');
  if (content.length / lines.length > 300) return true;
  if (lines.length < 100) return false;
  const literal = lines.filter((line) => DATA_LINE.test(line.replace(NUMBER_LITERAL, '0').replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, '""'))).length;
  return literal / lines.length > 0.7;
}

/** Code the owner maintains as product: only this can raise a finding or be nominated for review. */
export const isProductSource = (path: string, content: string): boolean => !TEST_DIR.test(path) && !isDataContent(content);

// null records a collision. Never choose a file based on tree enumeration order.
type Index = Map<string, string | null>;
function indexUnique(index: Index, key: string, path: string) {
  const previous = index.get(key);
  index.set(key, previous === undefined || previous === path ? path : null);
}

function indexSuffixes(index: Index, stem: string, path: string) {
  for (let i = 0; i < stem.length;) {
    indexUnique(index, stem.slice(i), path);
    const slash = stem.indexOf('/', i);
    if (slash < 0) break;
    i = slash + 1;
  }
}

function readPhpPrefixes(tree: TreeReader) {
  const json = readJsonc(tree, 'composer.json') as {
    autoload?: { 'psr-4'?: Record<string, unknown> };
    'autoload-dev'?: { 'psr-4'?: Record<string, unknown> };
  } | null;
  const prefixes = new Map<string, string[]>();
  for (const [key, value] of Object.entries({ ...json?.['autoload-dev']?.['psr-4'], ...json?.autoload?.['psr-4'] })) {
    prefixes.set(key, (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string'));
  }
  return prefixes;
}

function packageEntries(pkg: Record<string, unknown>) {
  const entries = new Map<string, string | null>();
  const exports = pkg.exports;
  function addExport(key: string, value: unknown) {
    const targets = new Set(collectImportTargets(value).filter(target => !target.split('/').includes('..')));
    if (targets.size) entries.set(key, targets.size === 1 ? [...targets][0]! : null);
  }
  if (exports === undefined) {
    const main = pkg.module ?? pkg.main;
    if (typeof main === 'string' && main) entries.set('.', main);
  } else if (exports && typeof exports === 'object' && Object.keys(exports).some(key => key.startsWith('.'))) {
    for (const [key, value] of Object.entries(exports)) {
      if (key === '.' || key.startsWith('./')) addExport(key, value);
    }
  } else addExport('.', exports);
  return { entries, restricted: exports !== undefined };
}

function workspaceIndex(tree: TreeReader, parts: readonly DiscoveredPart[]) {
  const packages: Index = new Map();
  const manifests = new Map<string, ReturnType<typeof packageEntries>>();
  const crates: Index = new Map();
  for (const part of parts) {
    if (!part.packageName) continue;
    const dir = part.path;
    if (tree.paths.has(posix.join(dir, 'Cargo.toml'))) indexUnique(crates, part.packageName.replaceAll('-', '_'), dir);
    const pkg = readJsonc(tree, posix.join(dir, 'package.json'));
    if (!pkg) continue;
    indexUnique(packages, part.packageName, dir);
    manifests.set(dir, packageEntries(pkg));
  }
  return { packages, manifests, crates };
}

function goIndex(tree: TreeReader) {
  const goModules = new Map<string, string>();
  const goRoots: Index = new Map();
  for (const path of tree.paths) {
    if (posix.basename(path) !== 'go.mod') continue;
    const name = /^module\s+(\S+)/m.exec(tree.readText(path) ?? '')?.[1];
    if (!name) continue;
    const dir = dirOf(path).slice(0, -1);
    goModules.set(dir, name);
    indexUnique(goRoots, name, dir);
  }
  return { goModules, goRoots };
}

export function buildResolverContext(tree: TreeReader, files: readonly string[], parts: readonly DiscoveredPart[],
  byFile: ReadonlyMap<string, DiscoveredPart>, includeRoots: readonly string[] | ((path: string, angle: boolean) => readonly string[]) = []) {
  const fileSet = new Set(files);
  const aliasConfigs: ReadonlyMap<string, AliasConfig> = loadAliasConfigs(tree);
  const goPackages: Index = new Map();
  const swift: Index = new Map();
  const jvm: Index = new Map();
  for (const file of files) {
    const ext = extname(file);
    if (ext === '.go') indexUnique(goPackages, posix.dirname(file), file);
    if (ext === '.swift') {
      const name = /^Sources\/([^/]+)\//.exec(file)?.[1];
      if (name) indexUnique(swift, 'Sources/' + name, file);
    }
    if (JVM_EXTENSIONS.has(ext)) indexSuffixes(jvm, stemOf(file), file);
  }
  return {
    fileSet, byFile, goPackages, swift, jvm, includeRoots,
    ...workspaceIndex(tree, parts), ...goIndex(tree),
    aliasConfigs,
    dartPackageName: /^\s*name:\s*['"]?([\w-]+)/m.exec(tree.readText('pubspec.yaml') ?? '')?.[1],
    phpPrefixes: readPhpPrefixes(tree),
  };
}

type Context = ReturnType<typeof buildResolverContext>;

function resolveJsCandidate(base: string, fileSet: ReadonlySet<string>): string | null {
  const normalized = posix.normalize(base).replace(/^\.\//, '');
  if (fileSet.has(normalized)) return normalized;
  const stem = normalized.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
  for (const ext of [...JS_EXTENSIONS, ...SFC_EXTENSIONS]) {
    if (fileSet.has(`${normalized}${ext}`)) return `${normalized}${ext}`;
    if (fileSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
  }
  for (const ext of JS_EXTENSIONS) {
    if (fileSet.has(`${normalized}/index${ext}`)) return `${normalized}/index${ext}`;
  }
  return null;
}

function isTypeOnlyClause(typeKeyword: string | undefined, clause: string): boolean {
  if (typeKeyword) return true;
  const trimmed = clause.trim();
  const braceOnly = /^\{([^}]*)\}$/.exec(trimmed);
  if (!braceOnly?.[1]) return false;
  const items = braceOnly[1].split(',').map((s) => s.trim()).filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

function resolveWithSuffix(base: string, suffixes: readonly string[], fileSet: ReadonlySet<string>): string | null {
  const clean = posix.normalize(base).replace(/^\.\//, '');
  for (const s of suffixes) if (fileSet.has(`${clean}${s}`)) return `${clean}${s}`;
  return null;
}

const ambiguous = { resolution: 'ambiguous' } as const;
const external = { resolution: 'external' } as const;
const dynamic = { resolution: 'dynamic' } as const;
const unsupported = { resolution: 'unsupported' } as const;
type Target = string | null | undefined | { targetRoot: string; targetPath?: string }
  | typeof ambiguous | typeof external | typeof dynamic | typeof unsupported;

function lookup(index: Index, key: string): Target {
  const value = index.get(key);
  return value === null ? ambiguous : value;
}

function resolveJs(path: string, spec: string, ctx: Context): Target {
  const candidate = (base: string) => resolveJsCandidate(base, ctx.fileSet);
  if (/^\.\.?\//.test(spec)) return candidate(posix.join(posix.dirname(path), spec));
  const alias = resolvePathAlias(path, spec, ctx.aliasConfigs, candidate);
  if (alias) return alias;
  const name = spec.split('/', spec.startsWith('@') ? 2 : 1).join('/');
  const dir = ctx.packages.get(name);
  if (dir === null) return ambiguous;
  if (!dir) return external;
  return resolvePackageEntry(dir, spec.slice(name.length + 1), ctx, candidate);
}

function resolvePackageEntry(dir: string, sub: string, ctx: Context, candidate: (base: string) => string | null): Target {
  const manifest = ctx.manifests.get(dir)!;
  const entry = manifest.entries.get(sub ? './' + sub : '.');
  if (entry === null) return { targetRoot: dir };
  if (entry) return candidate(posix.join(dir, entry)) ?? { targetRoot: dir };
  if (manifest.restricted) return unsupported;
  if (sub) return candidate(posix.join(dir, sub));
  return candidate(posix.join(dir, 'src/index')) ?? candidate(dir) ?? { targetRoot: dir };
}

function goRoot(directory: string, ctx: Context) {
  for (const dir of ancestors(directory === '.' ? '' : directory)) if (ctx.goModules.has(dir)) return dir;
  return undefined;
}

function packageTarget(packages: Index, targetRoot: string): Target {
  const file = packages.get(targetRoot);
  if (file === undefined) return null;
  return file ? { targetRoot, targetPath: file } : { targetRoot };
}

function resolveGo(path: string, spec: string, ctx: Context): Target {
  for (const prefix of ancestors(spec)) {
    let root = ctx.goRoots.get(prefix);
    if (root === undefined) continue;
    if (root === null) {
      root = goRoot(posix.dirname(path), ctx);
      if (root === undefined || ctx.goModules.get(root) !== prefix) return ambiguous;
    }
    const targetRoot = posix.join(root, spec.slice(prefix.length + 1));
    return goRoot(targetRoot, ctx) === root ? packageTarget(ctx.goPackages, targetRoot) : null;
  }
  return external;
}

function resolveHeader(path: string, spec: string, angle: boolean, ctx: Context): Target {
  if (posix.isAbsolute(spec)) return external;
  if (!angle) {
    const local = posix.join(posix.dirname(path), spec);
    if (ctx.fileSet.has(local)) return local;
  }
  const roots = typeof ctx.includeRoots === 'function' ? ctx.includeRoots(path, angle) : ctx.includeRoots;
  for (const root of roots) {
    const file = posix.join(root, spec);
    if (ctx.fileSet.has(file)) return file;
  }
  return angle ? external : null;
}

function resolvePhp(name: string, ctx: Context): Target {
  const parts = name.split('\\');
  for (let n = parts.length - 1; n >= 0; n--) {
    const prefix = n ? parts.slice(0, n).join('\\') + '\\' : '';
    const dirs = ctx.phpPrefixes.get(prefix);
    if (!dirs) continue;
    for (const dir of dirs) {
      const path = posix.join(dir, parts.slice(n).join('/') + '.php');
      if (ctx.fileSet.has(path)) return path;
    }
  }
  return null;
}

type AddSite = (offset: number, length: number, target: Target, typeOnly?: boolean, deferred?: boolean, binding?: [number, number], fromModule?: string) => void;

function pythonResolver(path: string, ctx: Context) {
  const part = ctx.byFile.get(path)?.path;
  const roots = part && part !== '.' ? [part + '/src', part, 'src', ''] : ['src', ''];
  const resolve = (base: string) => resolveWithSuffix(base, ['.py', '/__init__.py'], ctx.fileSet);
  return (from: string, name: string) => {
    const level = /^\.*/.exec(from)![0].length;
    const bases = level ? [posix.join(posix.dirname(path), '../'.repeat(level - 1))] : roots;
    for (const root of bases) {
      const base = posix.join(root, from.slice(level).replaceAll('.', '/'));
      const hit = resolve(posix.join(base, name.replaceAll('.', '/'))) ?? (from ? resolve(base) : null);
      if (hit) return hit;
    }
    return null;
  };
}

function pythonImports(path: string, mask: string, ctx: Context, addSite: AddSite) {
  const resolve = pythonResolver(path, ctx);
  const guards: { indent: number; type: boolean }[] = [];
  function trackScope(m: RegExpExecArray) {
    const indent = m[0].length - m[0].trimStart().length;
    while (guards.length && guards.at(-1)!.indent >= indent && !m[0].trimStart().startsWith(')')) guards.pop();
    if (m[1] || m[2]) guards.push({ indent, type: !!m[1] || guards.at(-1)?.type === true });
  }
  const imports = /^[ \t]*(?:(if\s+(?:\w+\.)?TYPE_CHECKING\s*:)|((?:async\s+)?def\s+)|(?:from\s+([\w.]+)\s+)?import\s+(\([^)]*\)|[^\r\n;]+)|\S)/dgm;
  for (const m of mask.matchAll(imports)) {
    trackScope(m);
    if (!m[4]) continue;
    const from = m[3] ?? '';
    for (const item of m[4].matchAll(/([\w.]+|\*)(?:\s+as\s+\w+)?/g)) {
      const name = item[1]!;
      addSite(m.indices![4]![0] + item.index, name.length, resolve(from, name), guards.at(-1)?.type, guards.length > 0, undefined, from);
    }
  }
}

function rustModule(base: string, ctx: Context) {
  return resolveWithSuffix(base, ['.rs', '/mod.rs'], ctx.fileSet);
}

function rustTarget(parts: string[], root: string, current: string, ctx: Context): Target {
  const first = parts.shift()!;
  const crate = ctx.crates.get(first);
  if (crate === null) return ambiguous;
  if (first === 'std') return external;
  const floor = crate ? posix.join(crate, 'src') : root;
  let base = floor;
  if (first === 'self') base = current;
  else if (first === 'super') base = posix.dirname(current);
  else if (!crate && first !== 'crate') base = posix.join(root, first);
  while (parts[0] === 'super') { base = posix.dirname(base); parts.shift(); }
  if (floor !== '.' && base !== floor && !base.startsWith(floor + '/')) return null;
  return rustLeaf(base, floor, parts, ctx, !!crate);
}

function rustLeaf(base: string, floor: string, parts: string[], ctx: Context, namedCrate: boolean) {
  if (parts.at(-1) === 'self' || parts.at(-1) === '*') parts.pop();
  const full = posix.join(base, parts.join('/'));
  if (full !== floor) {
    const hit = rustModule(full, ctx);
    if (hit) return hit;
  }
  // A final identifier can name an item exported by the containing module.
  const parent = parts.length ? posix.dirname(full) : full;
  if (parent === floor) return namedCrate ? rustModule(posix.join(floor, 'lib'), ctx) : null;
  return parts.length ? rustModule(parent, ctx) : null;
}

function rustImports(path: string, mask: string, ctx: Context, addSite: AddSite) {
  const src = path.lastIndexOf('/src/');
  const root = src >= 0 ? path.slice(0, src + 4) : path.startsWith('src/') ? 'src' : posix.dirname(path);
  const current = /(?:^|\/)(?:lib|main|mod)\.rs$/.test(path) ? posix.dirname(path) : stemOf(path);
  for (const m of mask.matchAll(/\bmod\s+(\w+)\s*;/dg)) {
    addSite(m.indices![1]![0], m[1]!.length, rustModule(posix.join(current, m[1]!), ctx), false, true);
  }
  for (const m of mask.matchAll(/\buse\s+([^;]+);/dg)) {
    const stack: string[] = [];
    for (const token of m[1]!.matchAll(/([\w*]+(?:\s*::\s*[\w*]+)*)(?:\s+as\s+\w+)?(\s*::\s*\{)?|[{}]/g)) {
      if (!token[1]) {
        if (token[0] === '}') stack.pop();
        else stack.push('');
        continue;
      }
      const segment = token[1].replace(/\s/g, '');
      if (token[2]) { stack.push(segment); continue; }
      const parts = [...stack, segment].filter(Boolean).join('::').split('::');
      addSite(m.indices![1]![0] + token.index, token[1].length, rustTarget(parts, root, current, ctx));
    }
  }
}

function jsBinding(m: RegExpExecArray): [number, number] | undefined {
  const clause = m[2]?.trim();
  const alias = clause && /^(?:\*\s+as\s+)?([\w$]+)$/.exec(clause)?.[1];
  if (!alias || !clause || !m[0].startsWith('import')) return;
  const at = m.indices![2]![0] + clause.lastIndexOf(alias);
  return [at, at + alias.length];
}

function jsImports(mask: string, source: string, resolve: (spec: string) => Target, addSite: AddSite) {
  const declarations = /\b(?:import|export)\s*(?:(type\s+)?((?:[\w$]+(?:\s*,\s*)?)?(?:\{[^}]*\}|\*\s*(?:as\s+[\w$]+)?)?)\s*from\s*)?['"]([^'"\r\n]+)['"]/dg;
  for (const m of mask.matchAll(declarations)) {
    const span = m.indices![3]!;
    addSite(span[0], m[3]!.length, resolve(source.slice(...span)), isTypeOnlyClause(m[1], m[2] ?? ''),
      false, jsBinding(m));
  }
  for (const m of mask.matchAll(/\b(import|require)\s*\(\s*(?:['"]([^'"\r\n]+)['"]\s*\)|([^)]*)\))/dg)) {
    const span = m.indices![2] ?? m.indices![3]!;
    const type = m[1] === 'import' && (/\btypeof\s+$/.test(mask.slice(Math.max(0, m.index - 32), m.index))
      || /^\s*\.\s*(?!(?:then|catch|finally)\b)\w/.test(mask.slice(m.index + m[0].length)));
    addSite(span[0], span[1] - span[0], m[2] ? resolve(source.slice(...span)) : dynamic, type);
  }
}

function goImports(mask: string, source: string, resolve: (spec: string) => Target, addSite: AddSite) {
  for (const m of mask.matchAll(/\bimport\s*(\([^)]*\)|(?:[\w.]+\s+)?"[^"]+")/dg)) {
    const base = m.indices![1]![0];
    for (const item of m[1]!.matchAll(/(?:([\w.]+)\s+)?"([^"]+)"/dg)) {
      const alias = item.indices![1];
      const [start, end] = item.indices![2]!;
      addSite(base + start, end - start, resolve(source.slice(base + start, base + end)), false, false,
        alias && [base + alias[0], base + alias[1]]);
    }
  }
}

function lineLookup(source: string) {
  const starts = [0];
  for (const m of source.matchAll(/\r\n?|\n/g)) starts.push(m.index + m[0].length);
  return (offset: number) => {
    let low = 0;
    let high = starts.length;
    while (high - low > 1) {
      const mid = (low + high) >>> 1;
      if (starts[mid]! <= offset) low = mid;
      else high = mid;
    }
    return { line: low + 1, column: offset - starts[low]! + 1 };
  };
}

type Position = ReturnType<ReturnType<typeof lineLookup>>;
interface Site {
  blob: string | null;
  siteId: string;
  path: string;
  start: Position;
  end: Position;
  literal: string;
  fromModule?: string;
  binding?: string;
  bindingStart?: Position;
  bindingEnd?: Position;
  syntax: 'known' | 'generic';
  typeOnly: boolean;
  deferred: boolean;
  resolution: 'resolved' | 'unresolved' | 'external' | 'ambiguous' | 'dynamic' | 'unsupported';
  targetPath?: string;
  targetRoot?: string;
}

function destination(target: Target): Pick<Site, 'resolution' | 'targetPath' | 'targetRoot'> {
  if (target == null) return { resolution: 'unresolved' };
  if (typeof target === 'object') return 'resolution' in target ? target : { resolution: 'resolved', ...target };
  return { resolution: 'resolved', targetPath: target };
}

/** Keep only names and sites until all C# and Elixir declarations are available. */
export function resolveDeferredRefs(sites: Site[], declarations: Index) {
  return sites.map(site => ({
    ...site, ...destination(lookup(declarations, declarationKey(site.path, site.literal))),
  }));
}

function declarationKey(path: string, name: string) {
  return (extname(path) === '.cs' ? 'cs:' : 'ex:') + name;
}

export function collectDeclarations(path: string, names: readonly string[], declarations: Index) {
  for (const name of names) indexUnique(declarations, declarationKey(path, name), path);
}

type Match = (re: RegExp, resolve: (spec: string) => Target) => void;

function literalImports(path: string, ext: string, ctx: Context, match: Match) {
  const dir = posix.dirname(path);
  const exact = (file: string) => ctx.fileSet.has(file) ? file : null;
  const local = (spec: string) => exact(posix.join(dir, spec));
  if (C_EXTENSIONS.has(ext)) {
    match(/^\s*#\s*include\s*"([^"\r\n]+)"/dgm, spec => resolveHeader(path, spec, false, ctx));
    match(/^\s*#\s*include\s*<([^>\r\n]+)>/dgm, spec => resolveHeader(path, spec, true, ctx));
  } else if (JVM_EXTENSIONS.has(ext)) {
    match(/^\s*import\s+(?:static\s+)?([\w.]+)/dgm, spec => lookup(ctx.jvm, spec.replaceAll('.', '/')));
  } else if (ext === '.swift') {
    match(/^\s*import\s+(\w+)/dgm, spec => packageTarget(ctx.swift, 'Sources/' + spec));
  } else if (ext === '.dart') {
    const prefix = 'package:' + ctx.dartPackageName + '/';
    match(/^\s*(?:import|export|part)\s+['"]([^'"]+)['"]/dgm, spec =>
      ctx.dartPackageName && spec.startsWith(prefix) ? exact('lib/' + spec.slice(prefix.length))
        : /^(?:package|dart):/.test(spec) ? external : local(spec));
  } else if (ext === '.rb') {
    match(/^\s*require_relative\s+['"]([^'"]+)['"]/dgm, spec => local(spec.replace(/\.rb$/, '') + '.rb'));
    match(/^\s*require\s+['"]([^'"]+)['"]/dgm, spec => {
      const file = spec.replace(/\.rb$/, '') + '.rb';
      return exact(file) ?? exact('lib/' + file);
    });
  } else if (ext === '.php') {
    match(/^\s*use\s+([\w\\]+)/dgm, name => resolvePhp(name, ctx));
    match(/\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/dg, local);
  } else if (ext === '.lua') {
    match(/\brequire\s*\(?\s*['"]([^'"]+)['"]/dg, spec => resolveWithSuffix(spec.replaceAll('.', '/'), ['.lua', '/init.lua'], ctx.fileSet));
  } else if (SHELL_EXTENSIONS.has(ext)) {
    match(/^\s*(?:source|\.)\s+['"]?([^\s'"#]+)['"]?/dgm, local);
  }
}

function deferredImports(mask: string, cs: boolean, match: Match) {
  const declarations = cs ? /^\s*namespace\s+([\w.]+)/gm : /^\s*defmodule\s+([\w.]+)/gm;
  match(cs ? /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/dgm : /^\s*(?:alias|import|use)\s+([\w.]+)/dgm, () => null);
  return Array.from(mask.matchAll(declarations), m => m[1]!);
}

function genericImports(path: string, ctx: Context, match: Match) {
  if (/\.(?:mdx?|rst|txt|html?)$/i.test(path)) return;
  const literal = /^[ \t]*(?:import(?:[ \t]+[\w$]+[ \t]+from)?|include|require|source)[ \t]*(?:\([ \t]*)?['"]([^'"\r\n]+)['"][ \t]*\)?[ \t]*;?[ \t]*$/dgm;
  match(literal, spec => {
    if (!/^\.\.?\//.test(spec)) return unsupported;
    const file = posix.join(posix.dirname(path), spec);
    return ctx.fileSet.has(file) ? file : null;
  });
}

function isScript(ext: string) {
  return SFC_EXTENSIONS.has(ext) || JS_EXTENSIONS.some(e => e === ext);
}

function importMask(source: string, ext: string, script = false) {
  if (!SFC_EXTENSIONS.has(ext)) return referenceMask(source, ext);
  return referenceMask(script ? source : extractScriptContent(source, ext), '.ts');
}

/**
 * Sites are in source order. A `script` base marks text already taken from inside a component's script tags.
 * Only the graph consumer collapses repeated destinations.
 */
export function extractImports(path: string, source: string, ctx: Context, blob: string | null = null,
  base?: { offset: number; line: number; column: number; script?: boolean }) {
  const origin = base ?? { offset: 0, line: 1, column: 1 };
  const ext = extname(path);
  const syntax = SOURCE_EXTENSIONS.has(ext) ? 'known' : 'generic';
  const mask = importMask(source, ext, base?.script);
  const locate = lineLookup(source);
  function position(offset: number) {
    const { line, column } = locate(offset);
    return { line: line + origin.line - 1, column: column + (line === 1 ? origin.column - 1 : 0) };
  }
  const sites: Site[] = [];
  const addSite: AddSite = (offset, length, target, typeOnly = false, deferred = false, binding, fromModule) => {
    const siteId = createHash('sha256').update(JSON.stringify([path, blob, origin.offset + offset, length])).digest('hex');
    sites.push({
      siteId, blob,
      ...(fromModule && { fromModule }),
      ...(binding && {
        binding: source.slice(...binding), bindingStart: position(binding[0]), bindingEnd: position(binding[1]),
      }),
      path, syntax, literal: source.slice(offset, offset + length), typeOnly, deferred,
      start: position(offset), end: position(offset + length), ...destination(target),
    });
  };
  const match: Match = (re, resolve) => {
    for (const m of mask.matchAll(re)) {
      const [start, end] = m.indices![1]!;
      addSite(start, end - start, resolve(source.slice(start, end)));
    }
  };
  let declarations: string[] | null = null;
  if (syntax === 'generic') {
    genericImports(path, ctx, match);
  } else if (isScript(ext)) {
    jsImports(mask, source, spec => resolveJs(path, spec, ctx), addSite);
  } else if (ext === '.py') pythonImports(path, mask, ctx, addSite);
  else if (ext === '.rs') rustImports(path, mask, ctx, addSite);
  else if (ext === '.go') goImports(mask, source, spec => resolveGo(path, spec, ctx), addSite);
  else if (ext === '.cs' || ELIXIR_EXTENSIONS.has(ext)) declarations = deferredImports(mask, ext === '.cs', match);
  else literalImports(path, ext, ctx, match);
  sites.sort((a, b) => a.start.line - b.start.line || a.start.column - b.start.column);
  return { syntax, sites, declarations };
}
