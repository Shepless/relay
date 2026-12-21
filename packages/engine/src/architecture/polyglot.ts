// Polyglot language registry, comment/string stripping, complexity measurement, workspace part discovery,
// and 18+ language local-import extraction for the zero-token architecture scanner.
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { loadAliasConfigs, resolvePathAlias, type AliasConfig } from './tsconfig-paths';

const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const SFC_EXTENSIONS = new Set(['.vue', '.svelte', '.astro']);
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
  'coverage', '__pycache__', '.venv', 'venv', 'vendor', '.relay-v3', 'fixtures',
  '.dart_tool', '.nuxt', '.svelte-kit', '.gradle', '.build', 'Pods', 'DerivedData', 'obj',
]);

const WORKSPACE_ROOTS = new Set(['packages', 'apps', 'services', 'crates', 'modules', 'libs', 'Sources']);
const GO_WORKSPACE_ROOTS = new Set(['cmd', 'internal', 'pkg']);
const HASH_COMMENT_EXTS = new Set(['.py', '.rb', '.ex', '.exs', '.sh', '.bash']);
const QUOTE_CHARS = new Set(['\'', '"', '`']);
const KNOWN_PART_NAMES: Readonly<Record<string, string>> = {
  web: 'Web App', server: 'Host Server', engine: 'Project Engine', storage: 'Database & Files',
  contract: 'Shared Types', core: 'Core', api: 'API Server', cli: 'Command Line',
};
const TEST_FILE_PATTERNS = [
  /\.d\.[mc]?ts$/, /\.min\.js$/, /\.(?:test|spec|generated|fixture)\.[^.]+$/, /^(?:fixture|fake-wire)\.[^.]+$/,
  /-fixture\.[^.]+$/, /_test\.(?:go|py|rs|dart|rb|exs|c|cc|cpp|sh|lua)$/, /^test_.*\.py$/,
  /_spec\.(?:rb|lua)$/, /(?:Tests?|Spec|Suite)\.(?:java|kt|scala|cs|swift|php)$/,
];

const isIgnoredSourceFile = (name: string): boolean => TEST_FILE_PATTERNS.some((p) => p.test(name));
export const isSupportedSource = (name: string): boolean => SOURCE_EXTENSIONS.has(extname(name)) && !isIgnoredSourceFile(name);

export interface DiscoveredPart {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly packageName: string | null;
}

function humanizePartName(id: string): string {
  const known = KNOWN_PART_NAMES[id.toLowerCase()];
  if (known) return known;
  return id.split(/[-_]+/).filter(Boolean).map((w) => w[0] ? w[0].toUpperCase() + w.slice(1) : w).join(' ') || 'App';
}

function readPkgOrCargoName(dir: string): string | null {
  try {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      const name = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim()) return name.trim();
    }
    const cargoPath = join(dir, 'Cargo.toml');
    if (existsSync(cargoPath)) {
      return /\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(readFileSync(cargoPath, 'utf8'))?.[1]?.trim() || null;
    }
  } catch { /* ignore unreadable manifests */ }
  return null;
}

function discoverWorkspaceParts(repoDir: string, files: readonly string[]): DiscoveredPart[] {
  const hasGoMod = existsSync(join(repoDir, 'go.mod'));
  const dirs = new Set<string>();
  for (const file of files) {
    const segs = file.split('/');
    const top = segs[0] ?? '';
    if (segs.length >= 3 && (WORKSPACE_ROOTS.has(top) || (GO_WORKSPACE_ROOTS.has(top) && (hasGoMod || file.endsWith('.go'))))) {
      dirs.add(`${top}/${segs[1]}`);
    }
  }
  return [...dirs].sort().map((partPath) => {
    const id = posix.basename(partPath);
    return { id, path: partPath, name: humanizePartName(id), packageName: readPkgOrCargoName(join(repoDir, partPath)) };
  });
}

function discoverSrcParts(files: readonly string[]): DiscoveredPart[] | null {
  const srcDirs = new Set<string>();
  let hasRootSrcFile = false;
  for (const file of files) {
    const segs = file.split('/');
    if (segs[0] !== 'src') continue;
    if (segs.length >= 3) srcDirs.add(`src/${segs[1]}`);
    else hasRootSrcFile = true;
  }
  if (srcDirs.size === 0 && !hasRootSrcFile) return null;
  const parts: DiscoveredPart[] = [...srcDirs].sort().map((p) => ({ id: posix.basename(p), path: p, name: humanizePartName(posix.basename(p)), packageName: null }));
  if (hasRootSrcFile) {
    const rootId = srcDirs.size === 0 ? 'src' : parts.some((p) => p.id === 'core') ? 'root' : 'core';
    parts.unshift({ id: rootId, path: 'src', name: srcDirs.size > 0 ? humanizePartName(rootId) : 'Source', packageName: null });
  }
  return parts;
}

function discoverSinglePackageParts(files: readonly string[]): DiscoveredPart[] {
  const srcParts = discoverSrcParts(files);
  if (srcParts) return srcParts;
  const topDirs = new Set(files.map((file) => { const s = file.split('/'); return s.length >= 2 ? (s[0] ?? '.') : '.'; }));
  return [...topDirs].sort().map((p) => ({ id: p === '.' ? 'app' : posix.basename(p), path: p, name: humanizePartName(p === '.' ? 'app' : posix.basename(p)), packageName: null }));
}

export function discoverParts(repoDir: string, files: readonly string[]) {
  const workspace = discoverWorkspaceParts(repoDir, files);
  const parts = workspace.length > 0 ? workspace : discoverSinglePackageParts(files);
  const byDir = new Map(parts.map((part) => [part.path, part]));
  const byFile = new Map<string, DiscoveredPart>();
  for (const file of files) {
    let dir = posix.dirname(file);
    while (dir !== '.' && dir !== '/' && !byDir.has(dir)) dir = posix.dirname(dir);
    let part = byDir.get(dir);
    if (!part) {
      const id = parts.some((p) => p.id === 'root') ? '.' : 'root';
      part = { id, path: '.', name: 'Repo Tools', packageName: null };
      parts.push(part);
      byDir.set('.', part);
    }
    byFile.set(file, part);
  }
  return { parts, byFile };
}

/** Extracts `<script>` blocks (and Astro `--- ... ---` frontmatter) from SFC files. */
function extractScriptContent(code: string, ext: string): string {
  const blocks: string[] = [];
  if (ext === '.astro') {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(code);
    if (fm?.[1]) blocks.push(fm[1]);
  }
  for (const match of code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (match[1]) blocks.push(match[1]);
  }
  return blocks.join('\n');
}

function skipToNewline(code: string, start: number): number {
  const end = code.indexOf('\n', start);
  return end === -1 ? code.length : end;
}

function skipQuotedString(code: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < code.length) {
    if (code[i] === '\\') { i += 2; continue; }
    if (code[i] === quote) return i + 1;
    i += 1;
  }
  return code.length;
}

function skipLuaComment(code: string, i: number): number | null {
  if (code[i] !== '-' || code[i + 1] !== '-') return null;
  if (code.slice(i + 2, i + 4) === '[[') {
    const end = code.indexOf(']]', i + 4);
    return end === -1 ? code.length : end + 2;
  }
  return skipToNewline(code, i);
}

function skipSlashComment(code: string, i: number): number | null {
  if (code[i] !== '/') return null;
  const peek = code[i + 1];
  if (peek === '/') return skipToNewline(code, i);
  if (peek !== '*') return null;
  const end = code.indexOf('*/', i + 2);
  return end === -1 ? code.length : end + 2;
}

function skipComment(code: string, i: number, ext: string): number | null {
  const ch = code[i];
  if (HASH_COMMENT_EXTS.has(ext) || (ext === '.php' && ch === '#')) {
    if (ch === '#') return skipToNewline(code, i);
  }
  if (ext === '.lua') return skipLuaComment(code, i);
  if (!HASH_COMMENT_EXTS.has(ext)) return skipSlashComment(code, i);
  return null;
}

const RUST_CHAR_LITERAL = /'(?:\\(?:['"\\nrt0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,12}\})|[^'\\\r\n])'/uy;

function skipString(code: string, i: number, ext: string): number | null {
  const ch = code[i] ?? '';
  if (!QUOTE_CHARS.has(ch)) return null;
  if (ext === '.rs' && ch === '\'') {
    RUST_CHAR_LITERAL.lastIndex = i;
    return RUST_CHAR_LITERAL.exec(code) ? RUST_CHAR_LITERAL.lastIndex : null;
  }
  return skipQuotedString(code, i, ch);
}

function stripCodeNoise(code: string, ext: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const commentEnd = skipComment(code, i, ext);
    if (commentEnd !== null) { i = commentEnd; continue; }
    const stringEnd = skipString(code, i, ext);
    if (stringEnd !== null) { out += '""'; i = stringEnd; continue; }
    out += code[i] ?? '';
    i += 1;
  }
  return out;
}

export function measureComplexity(code: string, ext: string): number {
  const source = SFC_EXTENSIONS.has(ext) ? extractScriptContent(code, ext) : code;
  const cleaned = stripCodeNoise(source, ext);
  const keywords = cleaned.match(/\b(?:if|else\s+if|elif|elsif|elseif|for|foreach|while|case|catch|except|rescue|match|when|guard)\b/g)?.length ?? 0;
  const wordOps = ext === '.py' || ext === '.rb' || ext === '.lua';
  const ops = wordOps
    ? (cleaned.match(/\b(?:and|or)\b/g)?.length ?? 0)
    : (cleaned.match(/&&|\|\||\?\?|\?(?![.?])/g)?.length ?? 0);
  return 1 + keywords + ops;
}

interface JvmEntry { readonly file: string; readonly stem: string; }

export interface ResolverContext {
  readonly fileSet: ReadonlySet<string>; readonly aliasConfigs: readonly AliasConfig[];
  readonly packageEntryMap: ReadonlyMap<string, string>; readonly rustCrateEntryMap: ReadonlyMap<string, string>;
  readonly goModuleName: string | null; readonly goDirEntryMap: ReadonlyMap<string, string>;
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

export function buildResolverContext(repoDir: string, files: readonly string[], parts: readonly DiscoveredPart[]): ResolverContext {
  const fileSet = new Set(files);
  const packageEntryMap = new Map<string, string>();
  const rustCrateEntryMap = new Map<string, string>();
  for (const part of parts) {
    if (!part.packageName) continue;
    const entry = findPartEntry(part.path, files, fileSet);
    if (!entry) continue;
    packageEntryMap.set(part.packageName, entry);
    if (existsSync(join(repoDir, part.path, 'Cargo.toml'))) rustCrateEntryMap.set(part.packageName.replaceAll('-', '_'), entry);
  }
  return {
    fileSet, aliasConfigs: loadAliasConfigs(repoDir, parts.map((p) => p.path)), packageEntryMap, rustCrateEntryMap,
    goModuleName: extractRegexFirst(join(repoDir, 'go.mod'), /^module\s+(\S+)/m),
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

function extractJsImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const specs = [
    ...collectMatches(code, /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g),
    ...collectMatches(code, /(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g),
  ];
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

function extractPythonImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const m of code.matchAll(/^\s*from\s+(\.*)([\w.]*)\s+import\s+/gm)) {
    const dots = m[1] ?? '';
    const mod = (m[2] ?? '').replaceAll('.', '/');
    const base = dots.length > 0 ? posix.join(dir, '../'.repeat(dots.length - 1), mod) : mod;
    addIfNew(out, resolveWithSuffix(base, ['.py', '/__init__.py'], ctx.fileSet), filePath);
  }
  for (const mod of collectMatches(code, /^\s*import\s+([\w.]+)/gm)) {
    addIfNew(out, resolveWithSuffix(mod.replaceAll('.', '/'), ['.py', '/__init__.py'], ctx.fileSet), filePath);
  }
  return [...out];
}

function extractGoImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  if (!ctx.goModuleName) return [];
  const specs = [
    ...collectMatches(code, /^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm),
    ...collectMatches(code, /import\s*\(([\s\S]*?)\)/g).flatMap((b) => collectMatches(b, /"([^"]+)"/g)),
  ];
  const prefix = `${ctx.goModuleName}/`;
  const out = new Set<string>();
  for (const spec of specs) if (spec.startsWith(prefix)) addIfNew(out, ctx.goDirEntryMap.get(spec.slice(prefix.length)), filePath);
  return [...out];
}

const RUST_IGNORED_CRATES = new Set(['crate', 'self', 'super', 'std']);

function resolveRustCratePath(filePath: string, target: string, ctx: ResolverContext): string | null {
  const srcRoot = filePath.includes('/src/') ? `${filePath.split('/src/')[0]}/src` : 'src';
  const segs = target.split('::').filter(Boolean);
  return resolveWithSuffix(posix.join(srcRoot, ...segs), ['.rs', '/mod.rs'], ctx.fileSet)
    ?? (segs.length > 1 ? resolveWithSuffix(posix.join(srcRoot, ...segs.slice(0, -1)), ['.rs', '/mod.rs'], ctx.fileSet) : null);
}

function extractRustImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const out = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const mod of collectMatches(code, /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm)) addIfNew(out, resolveWithSuffix(posix.join(dir, mod), ['.rs', '/mod.rs'], ctx.fileSet), filePath);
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
    const candidates = ctx.headerByBase.get(posix.basename(inc)) ?? [];
    addIfNew(out, candidates.find((c) => c === inc || c.endsWith(`/${inc}`)) ?? candidates[0], filePath);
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
  if (ext === '.cs') { recordDecls(filePath, code, CSHARP_DECL_RE, ctx.csharpNamespaces); return collectMatches(code, CSHARP_USE_RE); }
  if (ELIXIR_EXTENSIONS.has(ext)) { recordDecls(filePath, code, ELIXIR_DECL_RE, ctx.elixirModules); return collectMatches(code, ELIXIR_USE_RE); }
  return null;
}

/** Resolves previously collected raw namespace/module references once all files have been indexed. */
export function resolveDeferredRefs(filePath: string, refs: readonly string[], ctx: ResolverContext): string[] {
  return resolveRefs(refs, extname(filePath) === '.cs' ? ctx.csharpNamespaces : ctx.elixirModules, filePath);
}

type ImportExtractor = (filePath: string, code: string, ctx: ResolverContext) => string[];
const bindExts = (exts: Iterable<string>, fn: ImportExtractor): Record<string, ImportExtractor> =>
  Object.fromEntries([...exts].map((ext) => [ext, fn]));

const IMPORT_EXTRACTORS: Readonly<Record<string, ImportExtractor>> = {
  ...bindExts(JS_EXTENSIONS, extractJsImports),
  ...Object.fromEntries([...SFC_EXTENSIONS].map((ext) => [ext, (f, c, ctx) => extractJsImports(f, extractScriptContent(c, ext), ctx)])),
  ...bindExts(JVM_EXTENSIONS, extractJvmImports),
  ...bindExts(C_EXTENSIONS, extractCImports),
  ...bindExts(ELIXIR_EXTENSIONS, (f, c, ctx) => resolveRefs(collectMatches(c, ELIXIR_USE_RE), ctx.elixirModules, f)),
  ...bindExts(SHELL_EXTENSIONS, extractShellImports),
  '.py': extractPythonImports, '.go': extractGoImports, '.rs': extractRustImports,
  '.cs': (f, c, ctx) => resolveRefs(collectMatches(c, CSHARP_USE_RE), ctx.csharpNamespaces, f),
  '.swift': (f, c, ctx) => resolveRefs(collectMatches(c, /^\s*import\s+(\w+)/gm), ctx.swiftTargetEntryMap, f),
  '.dart': extractDartImports, '.rb': extractRubyImports, '.php': extractPhpImports, '.lua': extractLuaImports,
};

export function extractImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  return IMPORT_EXTRACTORS[extname(filePath)]?.(filePath, code, ctx) ?? [];
}
