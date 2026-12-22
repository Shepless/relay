// Loads TypeScript/JavaScript path alias configs (`tsconfig.json`, `jsconfig.json` with `extends`, `baseUrl`, `paths`,
// JSONC comments/trailing commas) and `package.json` subpath `imports` (`#*`) so the scanner resolves aliased imports.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

interface PathAliasRule {
  readonly pattern: string;
  readonly targets: readonly string[];
  readonly baseDir: string;
}

export interface AliasConfig {
  /** POSIX directory relative to repoDir (`''` for repo root). */
  readonly dir: string;
  readonly baseUrl: string | null;
  readonly rules: readonly PathAliasRule[];
  readonly packageImports: readonly PathAliasRule[];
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

function readJsonc(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(filePath, 'utf8')));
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

function collectImportTargets(value: unknown): string[] {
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
  rules: PathAliasRule[];
  hasPaths: boolean;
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

function mergeParents(repoDir: string, relConfig: string, specs: readonly string[], visited: Set<string>, depth: number): MergedCompiler {
  let baseUrl: string | null = null;
  let rules: PathAliasRule[] = [];
  let hasPaths = false;
  for (const spec of specs) {
    const parentRel = resolveExtendPath(relConfig, spec);
    if (!parentRel) continue;
    const parent = loadTsconfigChain(repoDir, parentRel, visited, depth + 1);
    baseUrl = parent.baseUrl ?? baseUrl;
    if (parent.hasPaths) {
      rules = parent.rules;
      hasPaths = true;
    }
  }
  return { baseUrl, rules, hasPaths };
}

function loadTsconfigChain(repoDir: string, relConfig: string, visited: Set<string>, depth: number): MergedCompiler {
  if (depth > MAX_EXTENDS_DEPTH || visited.has(relConfig)) return { baseUrl: null, rules: [], hasPaths: false };
  visited.add(relConfig);
  const json = readJsonc(join(repoDir, relConfig));
  if (!json) return { baseUrl: null, rules: [], hasPaths: false };

  const parent = mergeParents(repoDir, relConfig, extendsListOf(json.extends), visited, depth);
  const configDir = cleanPosix(posix.dirname(relConfig));
  const opts = compilerOptionsOf(json.compilerOptions);
  const declaredBase = readDeclaredBase(opts, configDir);
  const effectiveBase = declaredBase ?? parent.baseUrl;
  const hasOwnPaths = typeof opts.paths === 'object' && opts.paths !== null && !Array.isArray(opts.paths);
  const rules = hasOwnPaths
    ? extractRules(opts.paths, effectiveBase ?? configDir)
    : (declaredBase !== null ? parent.rules.map((r) => ({ ...r, baseDir: declaredBase })) : parent.rules);
  return { baseUrl: effectiveBase, rules, hasPaths: hasOwnPaths || parent.hasPaths };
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

function loadViteAliases(repoDir: string, cleanDir: string): PathAliasRule[] {
  for (const filename of VITE_CONFIG_FILENAMES) {
    const full = join(repoDir, cleanDir ? `${cleanDir}/${filename}` : filename);
    if (!existsSync(full)) continue;
    try { return parseViteConfigAliases(readFileSync(full, 'utf8'), cleanDir); } catch { continue; }
  }
  return [];
}

function loadDirConfig(repoDir: string, dir: string): AliasConfig | null {
  const cleanDir = cleanPosix(dir);
  let baseUrl: string | null = null;
  const rules: PathAliasRule[] = [];
  for (const filename of CONFIG_FILENAMES) {
    const rel = cleanDir ? `${cleanDir}/${filename}` : filename;
    if (!existsSync(join(repoDir, rel))) continue;
    const merged = loadTsconfigChain(repoDir, rel, new Set(), 0);
    if (baseUrl === null && merged.baseUrl !== null) baseUrl = merged.baseUrl;
    rules.push(...merged.rules);
    break;
  }
  rules.push(...loadViteAliases(repoDir, cleanDir));
  const pkgRel = cleanDir ? `${cleanDir}/package.json` : 'package.json';
  const pkgJson = readJsonc(join(repoDir, pkgRel));
  const packageImports = pkgJson ? extractPackageImports(pkgJson.imports, cleanDir) : [];
  if (baseUrl === null && rules.length === 0 && packageImports.length === 0) return null;
  return { dir: cleanDir, baseUrl, rules, packageImports };
}

/** Loads alias configs from the repo root and each discovered workspace part directory (longest-prefix first). */
export function loadAliasConfigs(repoDir: string, partDirs: readonly string[]): AliasConfig[] {
  const dirs = new Set<string>(['', ...partDirs.filter((d) => d && d !== '.')]);
  const configs: AliasConfig[] = [];
  for (const dir of dirs) {
    const cfg = loadDirConfig(repoDir, dir);
    if (cfg) configs.push(cfg);
  }
  return configs.sort((a, b) => b.dir.length - a.dir.length);
}

interface PatternMatch {
  readonly rule: PathAliasRule;
  readonly captured: string;
  readonly score: number;
}

function matchPattern(pattern: string, spec: string): { captured: string; score: number } | null {
  const star = pattern.indexOf('*');
  if (star === -1) return spec === pattern ? { captured: '', score: pattern.length + 1000 } : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (spec.length < prefix.length + suffix.length) return null;
  if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) return null;
  return { captured: spec.slice(prefix.length, spec.length - suffix.length), score: prefix.length + suffix.length };
}

function matchRules(rules: readonly PathAliasRule[], spec: string): PatternMatch | null {
  let best: PatternMatch | null = null;
  for (const rule of rules) {
    const hit = matchPattern(rule.pattern, spec);
    if (hit && (!best || hit.score > best.score)) best = { rule, ...hit };
  }
  return best;
}

function tryRuleMatch(
  match: PatternMatch | null,
  resolveCandidate: (base: string) => string | null,
): string | null {
  if (!match) return null;
  for (const target of match.rule.targets) {
    const substituted = target.includes('*') ? target.replace('*', match.captured) : target;
    const hit = resolveCandidate(posix.join(match.rule.baseDir || '.', substituted));
    if (hit) return hit;
  }
  return null;
}

/** Resolves `spec` against the nearest enclosing `tsconfig`/`jsconfig` or `package.json` `imports` map. */
export function resolvePathAlias(
  fromFilePath: string,
  spec: string,
  configs: readonly AliasConfig[],
  resolveCandidate: (base: string) => string | null,
): string | null {
  const fromDir = cleanPosix(posix.dirname(fromFilePath));
  const applicable = configs.filter((cfg) => cfg.dir === '' || fromDir === cfg.dir || fromDir.startsWith(`${cfg.dir}/`));
  for (const cfg of applicable) {
    if (spec.startsWith('#')) {
      const pkgHit = tryRuleMatch(matchRules(cfg.packageImports, spec), resolveCandidate);
      if (pkgHit) return pkgHit;
    }
    const tsHit = tryRuleMatch(matchRules(cfg.rules, spec), resolveCandidate);
    if (tsHit) return tsHit;
    if (cfg.baseUrl !== null) {
      const baseHit = resolveCandidate(posix.join(cfg.baseUrl || '.', spec));
      if (baseHit) return baseHit;
    }
  }
  return null;
}
