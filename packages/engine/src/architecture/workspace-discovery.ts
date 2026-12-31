// Manifest-first, collision-free workspace part discovery for the zero-token architecture scanner.
// Parses package.json, pnpm-workspace.yaml, Cargo.toml, go.work (+ nested go.mod), and settings.gradle(.kts)
// alongside uncovered top-level product folders so `root` is strictly reserved for root-level files.
import { posix } from 'node:path';

/** Repository-relative POSIX paths. Missing manifests return null, read errors propagate. */
export interface TreeReader {
  readonly paths: ReadonlySet<string>;
  readText(path: string): string | null;
}

export function* ancestors(path: string) {
  for (let end = path.length; end > 0; end = path.lastIndexOf('/', end - 1)) yield path.slice(0, end);
  yield '';
}

export interface DiscoveredPart {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly packageName: string | null;
}

const WORKSPACE_ROOTS = new Set(['packages', 'apps', 'services', 'crates', 'modules', 'libs', 'Sources']);
const GO_WORKSPACE_ROOTS = new Set(['cmd', 'internal', 'pkg']);
const MEMBER_MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'build.gradle', 'build.gradle.kts', 'pom.xml', 'Package.swift'] as const;
const ACRONYMS: Readonly<Record<string, string>> = {
  api: 'API', cli: 'CLI', ui: 'UI', sdk: 'SDK', ios: 'iOS', rpc: 'RPC',
  http: 'HTTP', sql: 'SQL', db: 'DB', ssr: 'SSR', graphql: 'GraphQL',
};

const cleanRel = (raw: string): string => {
  const norm = posix.normalize(raw.replaceAll('\\', '/').trim()).replace(/^\.\//, '').replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
};

function readPkgOrCargoName(tree: TreeReader, dir: string): string | null {
  const pkgText = tree.readText(posix.join(dir, 'package.json'));
  if (pkgText) {
    try {
      const name = (JSON.parse(pkgText) as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim()) return name.trim();
    } catch { /* ignore invalid package.json */ }
  }
  const cargoText = tree.readText(posix.join(dir, 'Cargo.toml'));
  if (!cargoText) return null;
  return /\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(cargoText)?.[1]?.trim() || null;
}

function parsePackageJsonWorkspaces(tree: TreeReader): string[] {
  const text = tree.readText('package.json');
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as { workspaces?: unknown };
    const list = Array.isArray(parsed.workspaces)
      ? parsed.workspaces
      : (parsed.workspaces && typeof parsed.workspaces === 'object' && Array.isArray((parsed.workspaces as { packages?: unknown }).packages))
        ? (parsed.workspaces as { packages: unknown[] }).packages
        : [];
    return list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function parsePnpmWorkspaces(tree: TreeReader): string[] {
  const text = tree.readText('pnpm-workspace.yaml');
  if (!text) return [];
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trimEnd();
    if (!line.trim()) continue;
    if (/^packages\s*:\s*$/.test(line.trim())) { inPackages = true; continue; }
    // YAML allows list items at the same indent as their key, so only a new top-level key ends the list.
    if (inPackages && /^[^\s-]/.test(line)) break;
    if (!inPackages) continue;
    const match = /^\s*-\s+['"]?([^'"]+)['"]?\s*$/.exec(line);
    if (match?.[1]) patterns.push(match[1].trim());
  }
  return patterns;
}

function parseCargoWorkspaces(tree: TreeReader): string[] {
  const text = tree.readText('Cargo.toml');
  if (!text) return [];
  const match = /^\[workspace\][ \t]*\r?$([\s\S]*)/m.exec(text);
  if (!match?.[1]) return [];
  const nextSection = match[1].search(/^\[/m);
  const section = (nextSection === -1 ? match[1] : match[1].slice(0, nextSection)).replace(/#.*$/gm, '');
  const arrayBody = /(?<![\w-])members\s*=\s*\[([\s\S]*?)\]/.exec(section)?.[1];
  if (!arrayBody) return [];
  return [...arrayBody.matchAll(/["']([^"']+)["']/g)].map((m) => m[1] ?? '').filter(Boolean);
}

function parseGoWork(tree: TreeReader): string[] {
  const text = tree.readText('go.work');
  if (!text) return [];
  const stripped = text.replace(/\/\/.*$/gm, '');
  const patterns: string[] = [];
  for (const block of stripped.matchAll(/\buse\s*\(([\s\S]*?)\)/g)) {
    for (const line of (block[1] ?? '').split(/\r?\n/)) {
      const item = line.trim().replace(/^['"]|['"]$/g, '');
      if (item) patterns.push(cleanRel(item));
    }
  }
  for (const single of stripped.matchAll(/^\s*use\s+(?!\()(['"]?)(\S+)\1/gm)) {
    if (single[2]) patterns.push(cleanRel(single[2]));
  }
  return patterns.filter(Boolean);
}

function collectGradleOverrides(stripped: string): Map<string, string> {
  const overrides = new Map<string, string>();
  const re = /project\s*\(\s*['"](:[^'"]+)['"]\s*\)\.projectDir\s*=\s*file\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of stripped.matchAll(re)) if (m[1] && m[2]) overrides.set(m[1], cleanRel(m[2]));
  return overrides;
}

function collectGradleIncludes(stripped: string, overrides: ReadonlyMap<string, string>): string[] {
  const patterns: string[] = [];
  // Groovy's paren-less `include 'a',` may continue over several lines; the leading `:` of a project path is optional.
  for (const m of stripped.matchAll(/\binclude\s*\(([^)]+)\)|\binclude\s+((?:['"][^'"]+['"]\s*,\s*)*['"][^'"]+['"])/g)) {
    for (const ref of (m[1] ?? m[2] ?? '').matchAll(/['"]:?([^'":][^'"]*)['"]/g)) {
      if (!ref[1]) continue;
      const mapped = overrides.get(`:${ref[1]}`) ?? cleanRel(ref[1].replaceAll(':', '/'));
      if (mapped) patterns.push(mapped);
    }
  }
  for (const m of stripped.matchAll(/\bincludeBuild\s*\(?\s*['"]([^'"]+)['"]/g)) {
    const dir = cleanRel(m[1] ?? '');
    if (dir) patterns.push(dir);
  }
  return patterns;
}

function parseGradleSettings(tree: TreeReader): string[] {
  const text = tree.readText('settings.gradle.kts') ?? tree.readText('settings.gradle');
  if (!text) return [];
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  return collectGradleIncludes(stripped, collectGradleOverrides(stripped));
}

function collectFileDirs(files: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    let dir = posix.dirname(file);
    while (dir !== '.' && dir !== '/' && !dirs.has(dir)) {
      dirs.add(dir);
      dir = posix.dirname(dir);
    }
  }
  return dirs;
}

function hasMemberManifest(tree: TreeReader, dir: string): boolean {
  return MEMBER_MANIFESTS.some((name) => tree.paths.has(posix.join(dir, name)));
}

function globToRegex(pattern: string): RegExp {
  const escaped = cleanRel(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\0')
    .replace(/\*/g, '[^/]+')
    .replace(/\0/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function memberPattern(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('!')) return null;
  const cleaned = cleanRel(trimmed);
  return cleaned.startsWith('..') ? null : cleaned;
}

function resolveWorkspacePatterns(tree: TreeReader, patterns: readonly string[], fileDirs: ReadonlySet<string>): Set<string> {
  const negations = patterns.filter((p) => p.trim().startsWith('!')).map((p) => globToRegex(p.trim().slice(1)));
  const isExcluded = (dir: string): boolean => negations.some((re) => re.test(dir));
  const matched = new Set<string>();
  for (const raw of patterns) {
    const cleaned = memberPattern(raw);
    if (!cleaned) continue;
    if (!cleaned.includes('*')) {
      if (fileDirs.has(cleaned) && !isExcluded(cleaned)) matched.add(cleaned);
      continue;
    }
    const deep = cleaned.includes('**');
    const re = globToRegex(cleaned);
    for (const dir of fileDirs) {
      if (!re.test(dir) || isExcluded(dir)) continue;
      if (deep && !hasMemberManifest(tree, dir)) continue;
      matched.add(dir);
    }
  }
  return matched;
}

function collectManifestMembers(tree: TreeReader, fileDirs: ReadonlySet<string>): Set<string> {
  const patterns = [
    ...parsePackageJsonWorkspaces(tree),
    ...parsePnpmWorkspaces(tree),
    ...parseCargoWorkspaces(tree),
    ...parseGoWork(tree),
    ...parseGradleSettings(tree),
  ];
  const members = resolveWorkspacePatterns(tree, patterns, fileDirs);
  for (const dir of fileDirs) {
    if (tree.paths.has(posix.join(dir, 'go.mod'))) members.add(dir);
  }
  return members;
}

function humanizeSegment(segment: string): string {
  const words = segment.split(/[-_]+/).filter(Boolean);
  if (words.length === 0) return 'Root';
  return words.map((w) => ACRONYMS[w.toLowerCase()] ?? (w[0] ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}

/** `root` is reserved for repo-root files, so a real top-level `root/` folder gets `./root`. */
const partIdOf = (partPath: string): string => (partPath === '.' ? 'root' : partPath === 'root' ? './root' : partPath);

function buildDisplayNames(paths: readonly string[]): Map<string, string> {
  const baseByPath = new Map(paths.map((p) => [p, p === '.' ? 'Root' : humanizeSegment(posix.basename(p))]));
  const counts = new Map<string, number>();
  for (const base of baseByPath.values()) {
    const key = base.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [path, base] of baseByPath) {
    if (path === '.' || counts.get(base.toLowerCase()) === 1) continue;
    const parent = posix.dirname(path);
    baseByPath.set(path, `${base} (${parent === '.' ? path + '/' : parent})`);
  }
  return baseByPath;
}

function collectFallbackWorkspaceDirs(tree: TreeReader, files: readonly string[]): Set<string> {
  const hasGoMod = tree.paths.has('go.mod');
  const dirs = new Set<string>();
  for (const file of files) {
    const segs = file.split('/');
    const top = segs[0] ?? '';
    if (segs.length >= 3 && (WORKSPACE_ROOTS.has(top) || (GO_WORKSPACE_ROOTS.has(top) && (hasGoMod || file.endsWith('.go'))))) {
      dirs.add(`${top}/${segs[1]}`);
    }
  }
  return dirs;
}

function collectSinglePackageDirs(files: readonly string[]): Set<string> {
  const srcSubDirs = new Set<string>();
  let hasRootSrcFile = false;
  for (const file of files) {
    const segs = file.split('/');
    if (segs[0] !== 'src') continue;
    if (segs.length >= 3) srcSubDirs.add(`src/${segs[1]}`);
    else hasRootSrcFile = true;
  }
  const dirs = new Set<string>(srcSubDirs);
  if (hasRootSrcFile) dirs.add('src');
  for (const file of files) {
    const segs = file.split('/');
    if (segs.length >= 2 && segs[0] && segs[0] !== 'src') dirs.add(segs[0]);
  }
  return dirs;
}

function assignPartPaths(tree: TreeReader, files: readonly string[]): Set<string> {
  const fileDirs = collectFileDirs(files);
  const memberDirs = collectManifestMembers(tree, fileDirs);
  for (const d of collectFallbackWorkspaceDirs(tree, files)) memberDirs.add(d);
  if (memberDirs.size === 0) return collectSinglePackageDirs(files);

  // Add uncovered top-level product/sibling dirs so `root` stays strictly for root-level files.
  const allDirs = new Set<string>(memberDirs);
  for (const file of files) {
    const segs = file.split('/');
    if (segs.length < 2 || !segs[0]) continue;
    if (isCoveredBy(file, allDirs)) continue;
    allDirs.add(segs[0]);
  }
  return allDirs;
}

function isCoveredBy(file: string, dirSet: ReadonlySet<string>): boolean {
  let dir = posix.dirname(file);
  while (dir !== '.' && dir !== '/') {
    if (dirSet.has(dir)) return true;
    dir = posix.dirname(dir);
  }
  return false;
}

/** Discovers collision-free path-based parts from workspace manifests plus uncovered top-level directories. */
export function discoverParts(tree: TreeReader, files: readonly string[]) {
  const candidateDirs = assignPartPaths(tree, files);
  const hasRootFiles = files.some((f) => posix.dirname(f) === '.');
  const partPaths = [...candidateDirs, ...(hasRootFiles ? ['.'] : [])].sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)));
  const names = buildDisplayNames(partPaths);
  const parts: DiscoveredPart[] = partPaths.map((partPath) => ({
    id: partIdOf(partPath),
    path: partPath,
    name: names.get(partPath) ?? (partPath === '.' ? 'Root' : humanizeSegment(posix.basename(partPath))),
    packageName: partPath === '.' ? null : readPkgOrCargoName(tree, partPath),
  }));
  const byDir = new Map(parts.map((part) => [part.path, part]));
  const byFile = new Map<string, DiscoveredPart>();
  const usedPaths = new Set<string>();
  function partForDirectory(directory: string) {
    for (const dir of ancestors(directory)) {
      const part = byDir.get(dir || '.');
      if (part) return part;
    }
    return undefined;
  }
  for (const file of files) {
    const part = partForDirectory(posix.dirname(file));
    if (!part) continue;
    byFile.set(file, part);
    usedPaths.add(part.path);
  }
  return { parts: parts.filter((p) => usedPaths.has(p.path)), byFile, partForDirectory };
}
