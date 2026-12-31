// Loads TypeScript/JavaScript path alias configs (`tsconfig.json`, `jsconfig.json` with `extends`, `baseUrl`, `paths`,
// JSONC comments/trailing commas) and `package.json` subpath `imports` (`#*`) so the scanner resolves aliased imports.
import { posix } from 'node:path';
import { ancestors, type TreeReader } from './workspace-discovery';

interface PathAliasRule {
  readonly pattern: string;
  readonly targets: readonly string[];
  readonly baseDir: string;
}

export interface AliasConfig {
  readonly baseUrl: string | null;
  readonly rules: RuleIndex;
  readonly ruleBase: string | null;
  readonly vite: RuleIndex;
  readonly packageImports: RuleIndex;
}

const MAX_EXTENDS_DEPTH = 8;
const CONFIG_FILENAMES = ['tsconfig.json', 'jsconfig.json'] as const;
const VITE_CONFIG_FILENAMES = ['vite.config.ts', 'vite.config.mts', 'vite.config.cts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs'] as const;

function skipLineComment(src: string, start: number): number {
  const nl = src.indexOf('\n', start);
  return nl === -1 ? src.length : nl;
}

function skipBlockComment(src: string, start: number): number {
  const end = src.indexOf('*/', start + 2);
  return end === -1 ? src.length : end + 2;
}

function readStringToken(src: string, start: number): { text: string; next: number } {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '"') return { text: src.slice(start, i + 1), next: i + 1 };
    i += 1;
  }
  return { text: src.slice(start), next: src.length };
}

/** Strips `//` line comments, `/* ... *\/` block comments, and trailing commas while preserving string literals. */
function stripJsonComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? '';
    const next = src[i + 1] ?? '';
    if (ch === '"') {
      const token = readStringToken(src, i);
      out += token.text;
      i = token.next;
    } else if (ch === '/' && next === '/') {
      i = skipLineComment(src, i);
    } else if (ch === '/' && next === '*') {
      i = skipBlockComment(src, i);
    } else {
      out += ch;
      i += 1;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function readJsonc(tree: TreeReader, filePath: string): Record<string, unknown> | null {
  const text = tree.readText(filePath);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(text));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

const cleanPosix = (p: string): string => {
  const norm = posix.normalize(p.replaceAll('\\', '/'));
  return norm === '.' ? '' : norm.replace(/^\.\//, '').replace(/\/+$/, '');
};

function resolveExtendPath(fromConfig: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const dir = posix.dirname(fromConfig);
  const candidate = posix.normalize(posix.join(dir, spec));
  if (candidate.startsWith('..')) return null;
  return candidate.endsWith('.json') ? candidate : `${candidate}.json`;
}

function extractRules(rawPaths: unknown, baseDir: string): PathAliasRule[] {
  if (typeof rawPaths !== 'object' || rawPaths === null || Array.isArray(rawPaths)) return [];
  const rules: PathAliasRule[] = [];
  for (const [pattern, rawTargets] of Object.entries(rawPaths)) {
    if (!Array.isArray(rawTargets)) continue;
    const targets = rawTargets.filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
    if (targets.length > 0) rules.push({ pattern, targets, baseDir });
  }
  return rules;
}

function extractPackageImports(rawImports: unknown, pkgDir: string): PathAliasRule[] {
  if (typeof rawImports !== 'object' || rawImports === null || Array.isArray(rawImports)) return [];
  const rules: PathAliasRule[] = [];
  for (const [pattern, value] of Object.entries(rawImports)) {
    if (!pattern.startsWith('#')) continue;
    const targets = collectImportTargets(value);
    if (targets.length > 0) rules.push({ pattern, targets, baseDir: pkgDir });
  }
  return rules;
}

export function collectImportTargets(value: unknown): string[] {
  if (typeof value === 'string') return value.startsWith('./') ? [value] : [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const out: string[] = [];
  for (const nested of Object.values(value)) {
    if (typeof nested === 'string' && nested.startsWith('./')) out.push(nested);
    else if (typeof nested === 'object' && nested !== null) out.push(...collectImportTargets(nested));
  }
  return out;
}

interface MergedCompiler {
  baseUrl: string | null;
  rules: RuleIndex | null;
  ruleBase: string | null;
  height: number;
}

function extendsListOf(raw: unknown): string[] {
  if (typeof raw === 'string') return [raw];
  return Array.isArray(raw) ? raw.filter((e): e is string => typeof e === 'string') : [];
}

function compilerOptionsOf(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
}

function readDeclaredBase(opts: Record<string, unknown>, configDir: string): string | null {
  return typeof opts.baseUrl === 'string' && opts.baseUrl.trim()
    ? cleanPosix(posix.join(configDir || '.', opts.baseUrl))
    : null;
}

function emptyCompiler(): MergedCompiler {
  return { baseUrl: null, rules: null, ruleBase: null, height: 0 };
}

function applyCompilerOptions(result: MergedCompiler, dir: string, opts: Record<string, unknown>): void {
  const declared = readDeclaredBase(opts, dir);
  result.baseUrl = declared ?? result.baseUrl;
  if (typeof opts.paths === 'object' && opts.paths !== null && !Array.isArray(opts.paths)) {
    result.rules = indexRules(extractRules(opts.paths, result.baseUrl ?? dir));
    result.ruleBase = null;
  } else result.ruleBase = declared ?? result.ruleBase;
}

function compilerLoader(tree: TreeReader) {
  const cache = new Map<string, MergedCompiler>();
  const visiting = new Set<string>();
  function load(path: string, depth = 0): MergedCompiler {
    const cached = cache.get(path);
    if (cached && depth + cached.height <= MAX_EXTENDS_DEPTH) return cached;
    const result = emptyCompiler();
    // A cycle or depth cutoff makes this branch dependent on the current ancestry.
    if (depth > MAX_EXTENDS_DEPTH || visiting.has(path)) return { ...result, height: Infinity };
    visiting.add(path);
    const json = readJsonc(tree, path) ?? {};
    for (const spec of extendsListOf(json.extends)) {
      const parentPath = resolveExtendPath(path, spec);
      if (!parentPath) continue;
      const parent = load(parentPath, depth + 1);
      result.height = Math.max(result.height, parent.height + 1);
      result.baseUrl = parent.baseUrl ?? result.baseUrl;
      if (parent.rules) {
        result.rules = parent.rules;
        result.ruleBase = parent.ruleBase;
      }
    }
    visiting.delete(path);
    applyCompilerOptions(result, cleanPosix(posix.dirname(path)), compilerOptionsOf(json.compilerOptions));
    if (Number.isFinite(result.height)) cache.set(path, result);
    return result;
  }
  return load;
}

function normalizeViteTarget(rawExpr: string): string | null {
  const urlMatch = /new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/.exec(rawExpr);
  if (urlMatch?.[1]) return urlMatch[1];
  const resolveMatch = /\b(?:path\.)?(?:resolve|join)\(\s*(?:__dirname|import\.meta\.dirname|process\.cwd\(\))\s*,\s*([^)]+)\)/.exec(rawExpr);
  if (resolveMatch?.[1]) {
    const parts = [...resolveMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '').filter(Boolean);
    return parts.length > 0 ? parts.join('/') : null;
  }
  const plainMatch = /^['"]([^'"]+)['"]$/.exec(rawExpr.trim());
  return plainMatch?.[1]?.replace(/^\//, './') ?? null;
}

function addViteRule(rules: PathAliasRule[], find: string, rawTarget: string, baseDir: string): void {
  const target = normalizeViteTarget(rawTarget);
  if (!find || !target || target.startsWith('..')) return;
  const cleanFind = find.replace(/\/+$/, '');
  const cleanTarget = target.replace(/\/+$/, '');
  rules.push({ pattern: cleanFind, targets: [cleanTarget], baseDir });
  if (!cleanFind.includes('*')) rules.push({ pattern: `${cleanFind}/*`, targets: [`${cleanTarget}/*`], baseDir });
}

function readAnyQuoted(src: string, start: number): number {
  const quote = src[start] ?? '';
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === quote) return i + 1;
    i += 1;
  }
  return src.length;
}

const isQuote = (ch: string): boolean => ch === '"' || ch === '\'' || ch === '`';

function extractBalanced(src: string, start: number, open: string, close: string): string | null {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i] ?? '';
    if (isQuote(ch)) { i = readAnyQuoted(src, i); continue; }
    if (ch === open) depth += 1;
    else if (ch === close) { depth -= 1; if (depth === 0) return src.slice(start + 1, i); }
    i += 1;
  }
  return null;
}

function splitTopLevelCommas(src: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? '';
    if (isQuote(ch)) { i = readAnyQuoted(src, i); continue; }
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) { parts.push(src.slice(start, i)); start = i + 1; }
    i += 1;
  }
  parts.push(src.slice(start));
  return parts;
}

function extractViteObjectAliases(body: string, baseDir: string): PathAliasRule[] {
  const rules: PathAliasRule[] = [];
  for (const entry of splitTopLevelCommas(body)) {
    const m = /^\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/.exec(entry);
    const find = m?.[1] ?? m?.[2] ?? '';
    const value = m?.[3]?.trim() ?? '';
    if (find && value) addViteRule(rules, find, value, baseDir);
  }
  return rules;
}

function extractViteArrayAliases(body: string, baseDir: string): PathAliasRule[] {
  const rules: PathAliasRule[] = [];
  for (const m of body.matchAll(/\{([^}]*)\}/g)) {
    const entry = m[1] ?? '';
    const find = /\bfind\s*:\s*['"]([^'"]+)['"]/.exec(entry)?.[1];
    const replacement = /\breplacement\s*:\s*([\s\S]+?)(?:,\s*(?:find|customResolver)\s*:|$)/.exec(entry)?.[1];
    if (find && replacement) addViteRule(rules, find, replacement.trim(), baseDir);
  }
  return rules;
}

function stripSingleAndDoubleComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? '';
    const next = src[i + 1] ?? '';
    if (isQuote(ch)) { const end = readAnyQuoted(src, i); out += src.slice(i, end); i = end; continue; }
    if (ch === '/' && next === '/') { i = skipLineComment(src, i); continue; }
    if (ch === '/' && next === '*') { i = skipBlockComment(src, i); continue; }
    out += ch;
    i += 1;
  }
  return out;
}

function parseViteConfigAliases(raw: string, cleanDir: string): PathAliasRule[] {
  const stripped = stripSingleAndDoubleComments(raw);
  const resolveIdx = stripped.search(/\bresolve\s*:\s*\{/);
  const resolveOpen = resolveIdx === -1 ? -1 : stripped.indexOf('{', resolveIdx);
  const resolveBody = resolveOpen === -1 ? null : extractBalanced(stripped, resolveOpen, '{', '}');
  const aliasMatch = resolveBody ? /\balias\s*:\s*([\[{])/.exec(resolveBody) : null;
  if (!resolveBody || !aliasMatch?.[1]) return [];
  const open = aliasMatch[1];
  const body = extractBalanced(resolveBody, aliasMatch.index + aliasMatch[0].length - 1, open, open === '{' ? '}' : ']');
  if (!body) return [];
  return open === '{' ? extractViteObjectAliases(body, cleanDir) : extractViteArrayAliases(body, cleanDir);
}

function loadViteAliases(tree: TreeReader, cleanDir: string): PathAliasRule[] {
  for (const filename of VITE_CONFIG_FILENAMES) {
    const text = tree.readText(posix.join(cleanDir, filename));
    if (text !== null) return parseViteConfigAliases(text, cleanDir);
  }
  return [];
}

function directoryCompiler(tree: TreeReader, dir: string, load: ReturnType<typeof compilerLoader>): MergedCompiler {
  for (const filename of CONFIG_FILENAMES) {
    const rel = posix.join(dir, filename);
    if (tree.paths.has(rel)) return load(rel);
  }
  return emptyCompiler();
}

function loadDirConfig(tree: TreeReader, dir: string, load: ReturnType<typeof compilerLoader>): AliasConfig | null {
  const cleanDir = cleanPosix(dir);
  const compiler = directoryCompiler(tree, cleanDir, load);
  const vite = loadViteAliases(tree, cleanDir);
  const pkgJson = readJsonc(tree, posix.join(cleanDir, 'package.json'));
  const packageImports = extractPackageImports(pkgJson?.imports, cleanDir);
  const { baseUrl, rules, ruleBase } = compiler;
  if (baseUrl === null && !rules && !vite.length && !packageImports.length) return null;
  return {
    baseUrl, rules: rules ?? emptyIndex, ruleBase,
    vite: vite.length ? indexRules(vite) : emptyIndex, packageImports: packageImports.length ? indexRules(packageImports) : emptyIndex,
  };
}

export function loadAliasConfigs(tree: TreeReader): ReadonlyMap<string, AliasConfig> {
  const filenames = new Set<string>([...CONFIG_FILENAMES, ...VITE_CONFIG_FILENAMES, 'package.json']);
  const dirs = new Set<string>();
  for (const path of tree.paths) {
    if (filenames.has(posix.basename(path))) dirs.add(cleanPosix(posix.dirname(path)));
  }
  const configs = new Map<string, AliasConfig>();
  const load = compilerLoader(tree);
  for (const dir of dirs) {
    const cfg = loadDirConfig(tree, dir, load);
    if (cfg) configs.set(dir, cfg);
  }
  return configs;
}

interface PatternMatch {
  readonly rule: PathAliasRule;
  readonly captured: string;
}

type RuleIndex = ReturnType<typeof indexRules>;

function indexRules(rules: readonly PathAliasRule[]) {
  const exact = new Map<string, PathAliasRule>();
  let maxPrefix = 0;
  const wildcards = new Map<string, Map<string, PathAliasRule>>();
  for (const rule of rules) {
    const star = rule.pattern.indexOf('*');
    if (star < 0) {
      if (!exact.has(rule.pattern)) exact.set(rule.pattern, rule);
      continue;
    }
    maxPrefix = Math.max(maxPrefix, star);
    const prefix = rule.pattern.slice(0, star);
    const suffix = rule.pattern.slice(star + 1);
    const bucket = wildcards.get(prefix) ?? new Map<string, PathAliasRule>();
    if (!bucket.has(suffix)) bucket.set(suffix, rule);
    wildcards.set(prefix, bucket);
  }
  return { exact, wildcards, maxPrefix };
}

const emptyIndex = indexRules([]);

function matchRules(index: RuleIndex, spec: string): PatternMatch | null {
  const exact = index.exact.get(spec);
  if (exact) return { rule: exact, captured: '' };
  let best: PatternMatch | null = null;
  if (!index.wildcards.size) return null;
  for (let end = Math.min(spec.length, index.maxPrefix); end >= 0; end--) {
    const bucket = index.wildcards.get(spec.slice(0, end));
    if (!bucket) continue;
    for (const [suffix, rule] of bucket) {
      if (spec.length < end + suffix.length || !spec.endsWith(suffix)) continue;
      if (!best || rule.pattern.length > best.rule.pattern.length) {
        best = { rule, captured: spec.slice(end, spec.length - suffix.length) };
      }
    }
  }
  return best;
}

function tryRuleMatch(
  match: PatternMatch | null,
  resolveCandidate: (base: string) => string | null,
  baseOverride: string | null = null,
): string | null {
  if (!match) return null;
  for (const target of match.rule.targets) {
    const substituted = target.includes('*') ? target.replace('*', match.captured) : target;
    const hit = resolveCandidate(posix.join((baseOverride ?? match.rule.baseDir) || '.', substituted));
    if (hit) return hit;
  }
  return null;
}

function resolveConfiguredAlias(cfg: AliasConfig, spec: string, resolveCandidate: (base: string) => string | null): string | null {
  const ts = matchRules(cfg.rules, spec);
  const vite = matchRules(cfg.vite, spec);
  const useVite = vite && (!ts || (ts.rule.pattern.includes('*')
    && (!vite.rule.pattern.includes('*') || vite.rule.pattern.length > ts.rule.pattern.length)));
  return useVite ? tryRuleMatch(vite, resolveCandidate) : tryRuleMatch(ts, resolveCandidate, cfg.ruleBase);
}

/** Resolves `spec` against the nearest enclosing `tsconfig`/`jsconfig` or `package.json` `imports` map. */
export function resolvePathAlias(
  fromFilePath: string,
  spec: string,
  configs: ReadonlyMap<string, AliasConfig>,
  resolveCandidate: (base: string) => string | null,
): string | null {
  const fromDir = cleanPosix(posix.dirname(fromFilePath));
  for (const dir of ancestors(fromDir)) {
    const cfg = configs.get(dir);
    if (!cfg) continue;
    if (spec.startsWith('#')) {
      const pkgHit = tryRuleMatch(matchRules(cfg.packageImports, spec), resolveCandidate);
      if (pkgHit) return pkgHit;
    }
    const tsHit = resolveConfiguredAlias(cfg, spec, resolveCandidate);
    if (tsHit) return tsHit;
    if (cfg.baseUrl !== null) {
      const baseHit = resolveCandidate(posix.join(cfg.baseUrl || '.', spec));
      if (baseHit) return baseHit;
    }
  }
  return null;
}
