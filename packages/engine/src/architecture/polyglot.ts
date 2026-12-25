// Polyglot language registry, comment/string stripping, complexity measurement, workspace part discovery,
// and 18+ language local-import extraction for the zero-token architecture scanner.
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { extractScriptContent, JS_EXTENSIONS, stripCommentsOnly } from './code-strip';
import { loadAliasConfigs, resolvePathAlias, type AliasConfig } from './tsconfig-paths';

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
import { type DiscoveredPart } from './workspace-discovery';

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

interface JvmEntry { readonly file: string; readonly stem: string; }
interface GoModuleEntry { readonly dir: string; readonly moduleName: string; }

export interface ResolverContext {
  readonly fileSet: ReadonlySet<string>; readonly aliasConfigs: readonly AliasConfig[];
  readonly packageEntryMap: ReadonlyMap<string, string>; readonly rustCrateEntryMap: ReadonlyMap<string, string>;
  readonly goModules: readonly GoModuleEntry[]; readonly goDirEntryMap: ReadonlyMap<string, string>;
  readonly partDirByFile: ReadonlyMap<string, string>;
  readonly jvmBySimpleName: ReadonlyMap<string, readonly JvmEntry[]>;
  readonly headerByBase: ReadonlyMap<string, readonly string[]>;
  readonly swiftTargetEntryMap: ReadonlyMap<string, string>; readonly dartPackageName: string | null;
  readonly phpPsr4Prefixes: readonly { readonly prefix: string; readonly dir: string }[];
  readonly csharpNamespaces: Map<string, string>; readonly elixirModules: Map<string, string>;
}

const CSHARP_DECL_RE = /^\s*namespace\s+([\w.]+)/gm;
const CSHARP_USE_RE = /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/gm;
const ELIXIR_DECL_RE = /^\s*defmodule\s+([\w.]+)/gm;
const ELIXIR_USE_RE = /^\s*(?:alias|import|use)\s+([\w.]+)/gm;

function findPartEntry(partPath: string, files: readonly string[], fileSet: ReadonlySet<string>): string | null {
  const candidates = [
    `${partPath}/src/index.ts`, `${partPath}/src/index.tsx`, `${partPath}/src/index.js`,
    `${partPath}/index.ts`, `${partPath}/index.js`, `${partPath}/src/lib.rs`, `${partPath}/src/main.rs`, `${partPath}/src/main.ts`,
  ];
  return candidates.find((c) => fileSet.has(c)) ?? files.find((f) => f.startsWith(`${partPath}/`)) ?? null;
}

function extractRegexFirst(filePath: string, re: RegExp): string | null {
  try { return existsSync(filePath) ? (re.exec(readFileSync(filePath, 'utf8'))?.[1]?.trim() ?? null) : null; } catch { return null; }
}

function pushMapEntry<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function readPhpPsr4(repoDir: string): { prefix: string; dir: string }[] {
  const composerPath = join(repoDir, 'composer.json');
  if (!existsSync(composerPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(composerPath, 'utf8')) as {
      autoload?: { 'psr-4'?: Record<string, string | string[]> };
      'autoload-dev'?: { 'psr-4'?: Record<string, string | string[]> };
    };
    const merged = { ...parsed['autoload-dev']?.['psr-4'], ...parsed.autoload?.['psr-4'] };
    return Object.entries(merged)
      .flatMap(([prefix, t]) => (Array.isArray(t) ? t : [t]).filter((d): d is string => typeof d === 'string').map((d) => ({ prefix, dir: d.replace(/\/+$/, '') })))
      .sort((a, b) => b.prefix.length - a.prefix.length);
  } catch { return []; }
}

function buildFileIndexes(files: readonly string[]) {
  const goDirEntryMap = new Map<string, string>();
  const swiftTargetEntryMap = new Map<string, string>();
  const headerByBase = new Map<string, string[]>();
  const jvmBySimpleName = new Map<string, JvmEntry[]>();
  for (const file of files) {
    const ext = extname(file);
    if (JVM_EXTENSIONS.has(ext)) {
      const stem = file.slice(0, -ext.length);
      pushMapEntry(jvmBySimpleName, posix.basename(stem), { file, stem });
    }
    if (ext === '.go' && !goDirEntryMap.has(posix.dirname(file))) goDirEntryMap.set(posix.dirname(file), file);
    if (ext === '.swift') {
      const m = /^Sources\/([^/]+)\//.exec(file);
      if (m?.[1] && !swiftTargetEntryMap.has(m[1])) swiftTargetEntryMap.set(m[1], file);
    }
    if (C_EXTENSIONS.has(ext)) pushMapEntry(headerByBase, posix.basename(file), file);
  }
  return {
    goDirEntryMap, swiftTargetEntryMap, headerByBase, jvmBySimpleName,
    csharpNamespaces: new Map<string, string>(),
    elixirModules: new Map<string, string>(),
  };
}

function discoverGoModules(repoDir: string, files: readonly string[], parts: readonly DiscoveredPart[]): GoModuleEntry[] {
  const candidateDirs = new Set<string>(['', ...parts.map((p) => (p.path === '.' ? '' : p.path))]);
  for (const file of files) {
    if (extname(file) !== '.go') continue;
    let dir = posix.dirname(file);
    while (dir !== '.' && dir !== '/' && !candidateDirs.has(dir)) {
      candidateDirs.add(dir);
      dir = posix.dirname(dir);
    }
  }
  const modules: GoModuleEntry[] = [];
  for (const dir of candidateDirs) {
    const modPath = join(repoDir, dir ? `${dir}/go.mod` : 'go.mod');
    const moduleName = extractRegexFirst(modPath, /^module\s+(\S+)/m);
    if (moduleName) modules.push({ dir, moduleName });
  }
  return modules.sort((a, b) => b.moduleName.length - a.moduleName.length || b.dir.length - a.dir.length);
}

export function buildResolverContext(repoDir: string, files: readonly string[], parts: readonly DiscoveredPart[], byFile?: ReadonlyMap<string, DiscoveredPart>): ResolverContext {
  const fileSet = new Set(files);
  const packageEntryMap = new Map<string, string>();
  const rustCrateEntryMap = new Map<string, string>();
  const partDirByFile = new Map<string, string>();
  if (byFile) {
    for (const [file, part] of byFile) partDirByFile.set(file, part.path === '.' ? '' : part.path);
  }
  for (const part of parts) {
    if (!part.packageName) continue;
    const entry = findPartEntry(part.path, files, fileSet);
    if (!entry) continue;
    packageEntryMap.set(part.packageName, entry);
    if (existsSync(join(repoDir, part.path, 'Cargo.toml'))) rustCrateEntryMap.set(part.packageName.replaceAll('-', '_'), entry);
  }
  return {
    fileSet, aliasConfigs: loadAliasConfigs(repoDir, parts.map((p) => p.path)), packageEntryMap, rustCrateEntryMap,
    goModules: discoverGoModules(repoDir, files, parts),
    partDirByFile,
    dartPackageName: extractRegexFirst(join(repoDir, 'pubspec.yaml'), /^\s*name:\s*['"]?([a-zA-Z0-9_]+)['"]?/m),
    phpPsr4Prefixes: readPhpPsr4(repoDir),
    ...buildFileIndexes(files),
  };
}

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

function resolveJsSpec(filePath: string, spec: string, ctx: ResolverContext): string | null {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return resolveJsCandidate(posix.join(posix.dirname(filePath), spec), ctx.fileSet);
  }
  const aliased = resolvePathAlias(filePath, spec, ctx.aliasConfigs, (b) => resolveJsCandidate(b, ctx.fileSet));
  if (aliased) return aliased;
  const direct = ctx.packageEntryMap.get(spec);
  if (direct) return direct;
  for (const [pkg, entry] of ctx.packageEntryMap) {
    if (spec.startsWith(`${pkg}/`)) return entry;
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

const DYNAMIC_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
/** A real dynamic import is a promise, so `typeof import('x')` or any member but then/catch/finally is an inline type. */
const RUNTIME_DYNAMIC_IMPORT_RE = /(?<!\btypeof\s+)\bimport\(\s*['"]([^'"]+)['"]\s*\)(?!\s*\.\s*(?!(?:then|catch|finally)\b)\w)/g;

function extractJsImports(filePath: string, code: string, ctx: ResolverContext, runtimeOnly = false): string[] {
  const specs: string[] = [
    ...collectMatches(code, /^\s*import\s+['"]([^'"]+)['"]/gm),
    ...collectMatches(code, /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...collectMatches(code, runtimeOnly ? RUNTIME_DYNAMIC_IMPORT_RE : DYNAMIC_IMPORT_RE),
  ];
  const fromRe = /\b(?:import|export)\s+(type\s+)?([^;'"\n]*(?:\{[^}]*\}[^;'"\n]*)?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(fromRe)) {
    const spec = m[3];
    if (!spec) continue;
    if (runtimeOnly && isTypeOnlyClause(m[1], m[2] ?? '')) continue;
    specs.push(spec);
  }
  const resolved = new Set<string>();
  for (const spec of specs) addIfNew(resolved, resolveJsSpec(filePath, spec, ctx), filePath);
  return [...resolved];
}

function resolveWithSuffix(base: string, suffixes: readonly string[], fileSet: ReadonlySet<string>): string | null {
  const clean = posix.normalize(base).replace(/^\.\//, '');
  for (const s of suffixes) if (fileSet.has(`${clean}${s}`)) return `${clean}${s}`;
  return null;
}

function addIfNew(set: Set<string>, hit: string | null | undefined, self: string): void {
  if (hit && hit !== self) set.add(hit);
}

const PY_TYPE_GUARD = /^\s*if\s+(?:\w+\.)?TYPE_CHECKING\s*:\s*$/;
const PY_FUNCTION = /^\s*(?:async\s+)?def\s/;

/** Drops blocks whose imports never run at module load: `TYPE_CHECKING` guards and function bodies (lazy imports). */
function stripPythonDeferredBlocks(code: string): string {
  const out: string[] = [];
  let skipIndent: number | null = null;
  for (const line of code.split(/\r?\n/)) {
    if (!line.trim()) { if (skipIndent === null) out.push(line); continue; }
    const indent = line.length - line.trimStart().length;
    if (skipIndent !== null) {
      // A wrapped signature closes with `)` back at the `def` indent.
      if (indent > skipIndent || line.trimStart().startsWith(')')) continue;
      skipIndent = null;
    }
    if (PY_TYPE_GUARD.test(line) || PY_FUNCTION.test(line)) { skipIndent = indent; continue; }
    out.push(line);
  }
  return out.join('\n');
}

function pythonRootsFor(filePath: string, ctx: ResolverContext): string[] {
  const partDir = ctx.partDirByFile.get(filePath) ?? '';
  const roots = [
    ...(partDir ? [`${partDir}/src`, partDir] : []),
    'src',
    '',
  ];
  return [...new Set(roots)];
}

function parsePythonImportedNames(rawNames: string): string[] {
  return rawNames
    .replace(/[()]/g, '')
    .split(',')
    .map((item) => item.trim().split(/\s+as\s+/)[0]?.trim() ?? '')
    .filter((name) => name.length > 0 && name !== '*' && /^\w+$/.test(name));
}

function resolvePythonFrom(filePath: string, dots: string, mod: string, rawNames: string, ctx: ResolverContext, out: Set<string>): void {
  const names = parsePythonImportedNames(rawNames);
  const modPath = mod.replaceAll('.', '/');
  const bases = dots.length > 0
    ? [posix.join(posix.dirname(filePath), '../'.repeat(dots.length - 1), modPath)]
    : pythonRootsFor(filePath, ctx).map((root) => (root ? posix.join(root, modPath) : modPath));
  for (const base of bases) {
    let matchedChild = false;
    for (const name of names) {
      const childHit = resolveWithSuffix(posix.join(base, name), ['.py', '/__init__.py'], ctx.fileSet);
      if (childHit) { addIfNew(out, childHit, filePath); matchedChild = true; }
    }
    if (!matchedChild && modPath) {
      const modHit = resolveWithSuffix(base, ['.py', '/__init__.py'], ctx.fileSet);
      if (modHit) { addIfNew(out, modHit, filePath); break; }
    }
    if (matchedChild) break;
  }
}

function resolvePythonModule(filePath: string, mod: string, roots: readonly string[], ctx: ResolverContext, out: Set<string>): void {
  const rel = mod.replaceAll('.', '/');
  for (const root of roots) {
    const hit = resolveWithSuffix(root ? posix.join(root, rel) : rel, ['.py', '/__init__.py'], ctx.fileSet);
    if (hit) { addIfNew(out, hit, filePath); return; }
  }
}

function extractPythonImports(filePath: string, code: string, ctx: ResolverContext, runtimeOnly = false): string[] {
  const source = runtimeOnly ? stripPythonDeferredBlocks(code) : code;
  const out = new Set<string>();
  const fromRe = /^\s*from\s+(\.*)([\w.]*)\s+import\s+(\([^)]*\)|[^\r\n]+)/gm;
  for (const m of source.matchAll(fromRe)) resolvePythonFrom(filePath, m[1] ?? '', m[2] ?? '', m[3] ?? '', ctx, out);
  const roots = pythonRootsFor(filePath, ctx);
  for (const raw of collectMatches(source, /^\s*import\s+([^\r\n]+)/gm)) {
    for (const item of raw.split(',')) {
      const mod = item.trim().split(/\s+as\s+/)[0]?.trim() ?? '';
      if (/^[\w.]+$/.test(mod)) resolvePythonModule(filePath, mod, roots, ctx, out);
    }
  }
  return [...out];
}

/** Finds the module owning a Go import path: longest module name wins, then the importer's own module when names repeat. */
function goModuleFor(filePath: string, spec: string, modules: readonly GoModuleEntry[]): GoModuleEntry | undefined {
  const longest = modules.find((m) => spec === m.moduleName || spec.startsWith(`${m.moduleName}/`));
  return modules.find((m) => m.moduleName === longest?.moduleName && (m.dir === '' || filePath.startsWith(`${m.dir}/`))) ?? longest;
}

function extractGoImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const specs = [
    ...collectMatches(code, /^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm),
    ...collectMatches(code, /import\s*\(([\s\S]*?)\)/g).flatMap((b) => collectMatches(b, /"([^"]+)"/g)),
  ];
  const out = new Set<string>();
  for (const spec of specs) {
    const mod = goModuleFor(filePath, spec, ctx.goModules);
    if (mod) addIfNew(out, ctx.goDirEntryMap.get(posix.join(mod.dir, spec.slice(mod.moduleName.length + 1))), filePath);
  }
  return [...out];
}

const RUST_IGNORED_CRATES = new Set(['crate', 'self', 'super', 'std']);

function resolveRustCratePath(filePath: string, target: string, ctx: ResolverContext): string | null {
  const srcRoot = filePath.includes('/src/') ? `${filePath.split('/src/')[0]}/src` : 'src';
  const segs = target.split('::').filter(Boolean);
  return resolveWithSuffix(posix.join(srcRoot, ...segs), ['.rs', '/mod.rs'], ctx.fileSet)
    ?? (segs.length > 1 ? resolveWithSuffix(posix.join(srcRoot, ...segs.slice(0, -1)), ['.rs', '/mod.rs'], ctx.fileSet) : null);
}

function extractRustImports(filePath: string, code: string, ctx: ResolverContext, runtimeOnly = false): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  if (!runtimeOnly) {
    for (const mod of collectMatches(code, /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm)) addIfNew(out, resolveWithSuffix(posix.join(dir, mod), ['.rs', '/mod.rs'], ctx.fileSet), filePath);
  }
  for (const target of collectMatches(code, /\buse\s+crate::([\w:]+)/g)) addIfNew(out, resolveRustCratePath(filePath, target, ctx), filePath);
  for (const crate of collectMatches(code, /\buse\s+([a-zA-Z_]\w*)::/g)) if (!RUST_IGNORED_CRATES.has(crate)) addIfNew(out, ctx.rustCrateEntryMap.get(crate), filePath);
  return [...out];
}

function collectMatches(code: string, re: RegExp): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(re)) if (m[1]) out.push(m[1]);
  return out;
}

function extractJvmImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  for (const raw of collectMatches(code, /^\s*import\s+(?:static\s+)?([\w.]+)/gm)) {
    const rel = raw.replaceAll('.', '/');
    const candidates = ctx.jvmBySimpleName.get(posix.basename(rel));
    if (!candidates) continue;
    const suffix = `/${rel}`;
    addIfNew(out, candidates.find((c) => c.file !== filePath && (c.stem === rel || c.stem.endsWith(suffix)))?.file, filePath);
  }
  return [...out];
}

function extractCImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const inc of collectMatches(code, /^\s*#\s*include\s*["<]([^">]+)[">]/gm)) {
    const rel = posix.normalize(posix.join(dir, inc));
    if (ctx.fileSet.has(rel)) { addIfNew(out, rel, filePath); continue; }
    if (ctx.fileSet.has(inc)) { addIfNew(out, inc, filePath); continue; }
    const candidates = ctx.headerByBase.get(posix.basename(inc)) ?? [];
    const suffixMatches = candidates.filter((c) => c === inc || c.endsWith(`/${inc}`));
    if (suffixMatches.length === 1) addIfNew(out, suffixMatches[0], filePath);
  }
  return [...out];
}

function extractDartImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  const pkgPrefix = ctx.dartPackageName ? `package:${ctx.dartPackageName}/` : null;
  for (const spec of collectMatches(code, /^\s*(?:import|export|part)\s+['"]([^'"]+)['"]/gm)) {
    if (spec.startsWith('dart:')) continue;
    const target = pkgPrefix && spec.startsWith(pkgPrefix) ? `lib/${spec.slice(pkgPrefix.length)}`
      : spec.startsWith('package:') ? null : posix.normalize(posix.join(dir, spec));
    if (target && ctx.fileSet.has(target)) addIfNew(out, target, filePath);
  }
  return [...out];
}

function extractRubyImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const spec of collectMatches(code, /^\s*require_relative\s+['"]([^'"]+)['"]/gm)) {
    addIfNew(out, resolveWithSuffix(posix.join(dir, spec.replace(/\.rb$/, '')), ['.rb'], ctx.fileSet), filePath);
  }
  for (const spec of collectMatches(code, /^\s*require\s+['"]([^'"]+)['"]/gm)) {
    const clean = spec.replace(/\.rb$/, '');
    addIfNew(out, resolveWithSuffix(clean, ['.rb'], ctx.fileSet) ?? resolveWithSuffix(`lib/${clean}`, ['.rb'], ctx.fileSet), filePath);
  }
  return [...out];
}

function extractPhpImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  for (const fqn of collectMatches(code, /^\s*use\s+([A-Za-z0-9_\\]+)/gm)) {
    for (const { prefix, dir } of ctx.phpPsr4Prefixes) {
      if (!fqn.startsWith(prefix)) continue;
      const rel = posix.join(dir || '.', `${fqn.slice(prefix.length).replaceAll('\\', '/')}.php`);
      if (ctx.fileSet.has(rel)) { addIfNew(out, rel, filePath); break; }
    }
  }
  const dir = posix.dirname(filePath);
  for (const inc of collectMatches(code, /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/gm)) {
    const rel = posix.normalize(posix.join(dir, inc));
    if (ctx.fileSet.has(rel)) addIfNew(out, rel, filePath);
  }
  return [...out];
}

function resolveRefs(refs: readonly string[], map: ReadonlyMap<string, string>, filePath: string): string[] {
  const out = new Set<string>();
  for (const ref of refs) addIfNew(out, map.get(ref), filePath);
  return [...out];
}

function extractLuaImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  for (const spec of collectMatches(code, /\brequire\s*\(?\s*['"]([^'"]+)['"]/g)) {
    addIfNew(out, resolveWithSuffix(spec.replaceAll('.', '/'), ['.lua', '/init.lua'], ctx.fileSet), filePath);
  }
  return [...out];
}

function extractShellImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const inc of collectMatches(code, /^\s*(?:source|\.)\s+['"]?([^\s'"#]+)['"]?/gm)) {
    const rel = posix.normalize(posix.join(dir, inc));
    if (ctx.fileSet.has(rel)) addIfNew(out, rel, filePath);
  }
  return [...out];
}

function recordDecls(filePath: string, code: string, re: RegExp, target: Map<string, string>): void {
  for (const name of collectMatches(code, re)) if (!target.has(name)) target.set(name, filePath);
}

/** Indexes declarations and extracts raw referenced names for languages whose imports require a two-pass index. */
export function collectDeferredRefs(filePath: string, code: string, ctx: ResolverContext): string[] | null {
  const ext = extname(filePath);
  if (ext !== '.cs' && !ELIXIR_EXTENSIONS.has(ext)) return null;
  const cleaned = stripCommentsOnly(code, ext);
  if (ext === '.cs') { recordDecls(filePath, cleaned, CSHARP_DECL_RE, ctx.csharpNamespaces); return collectMatches(cleaned, CSHARP_USE_RE); }
  recordDecls(filePath, cleaned, ELIXIR_DECL_RE, ctx.elixirModules);
  return collectMatches(cleaned, ELIXIR_USE_RE);
}

/** Resolves previously collected raw namespace/module references once all files have been indexed. */
export function resolveDeferredRefs(filePath: string, refs: readonly string[], ctx: ResolverContext): string[] {
  return resolveRefs(refs, extname(filePath) === '.cs' ? ctx.csharpNamespaces : ctx.elixirModules, filePath);
}

type ImportExtractor = (filePath: string, code: string, ctx: ResolverContext, runtimeOnly?: boolean) => string[];
const bindExts = (exts: Iterable<string>, fn: ImportExtractor): Record<string, ImportExtractor> =>
  Object.fromEntries([...exts].map((ext) => [ext, fn]));

const IMPORT_EXTRACTORS: Readonly<Record<string, ImportExtractor>> = {
  ...bindExts(JS_EXTENSIONS, extractJsImports),
  ...Object.fromEntries([...SFC_EXTENSIONS].map((ext) => [ext, (f, c, ctx, rt) => extractJsImports(f, stripCommentsOnly(extractScriptContent(c, ext), '.ts'), ctx, rt)])),
  ...bindExts(JVM_EXTENSIONS, extractJvmImports),
  ...bindExts(C_EXTENSIONS, extractCImports),
  ...bindExts(ELIXIR_EXTENSIONS, (f, c, ctx) => resolveRefs(collectMatches(c, ELIXIR_USE_RE), ctx.elixirModules, f)),
  ...bindExts(SHELL_EXTENSIONS, extractShellImports),
  '.py': extractPythonImports, '.go': extractGoImports, '.rs': extractRustImports,
  '.cs': (f, c, ctx) => resolveRefs(collectMatches(c, CSHARP_USE_RE), ctx.csharpNamespaces, f),
  '.swift': (f, c, ctx) => resolveRefs(collectMatches(c, /^\s*import\s+(\w+)/gm), ctx.swiftTargetEntryMap, f),
  '.dart': extractDartImports, '.rb': extractRubyImports, '.php': extractPhpImports, '.lua': extractLuaImports,
};

export function extractImports(filePath: string, code: string, ctx: ResolverContext, options?: { readonly runtimeOnly?: boolean }): string[] {
  const ext = extname(filePath);
  const extractor = IMPORT_EXTRACTORS[ext];
  if (!extractor) return [];
  const cleaned = SFC_EXTENSIONS.has(ext) ? code : stripCommentsOnly(code, ext);
  return extractor(filePath, cleaned, ctx, options?.runtimeOnly === true);
}
