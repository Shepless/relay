// Links imports of a repository's own JS/TS packages to their source files, which a snapshot without
// node_modules cannot do by itself. Pure: the caller reads the manifests.
import { posix } from 'node:path';
import { isNoisePath } from './archify-normalize';

interface LocalPackage {
  readonly dir: string;
  readonly manifest: Record<string, unknown>;
}

interface ImportRow {
  readonly from: string;
  readonly specifier: string;
  readonly resolved: boolean;
}

interface UnresolvedCounts {
  readonly external: number;
  readonly unknown: number;
  readonly outside: number;
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.mts', '.cts'];
/** What a compiler may have turned into the named output. */
const SOURCES_OF: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.jsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.ts'],
  '.cjs': ['.cts', '.ts'],
};
const OUTPUT_FOLDER = /(^|\/)(?:dist|build|out)\//;
const MAX_EXPORT_DEPTH = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Local packages by name. A name that two manifests share is left out rather than guessed. */
function indexPackages(markers: readonly string[], read: (path: string) => string | null): Map<string, LocalPackage> {
  const found = new Map<string, LocalPackage | null>();
  for (const marker of markers) {
    if (posix.basename(marker) !== 'package.json' || (marker !== 'package.json' && isNoisePath(marker))) continue;
    let manifest: unknown;
    try {
      manifest = JSON.parse(read(marker) ?? 'null');
    } catch {
      continue; // A manifest that is not JSON names no package.
    }
    if (!isRecord(manifest) || typeof manifest.name !== 'string' || !manifest.name) continue;
    const dir = posix.dirname(marker);
    found.set(manifest.name, found.has(manifest.name) ? null : { dir: dir === '.' ? '' : dir, manifest });
  }
  return new Map([...found].filter((entry): entry is [string, LocalPackage] => entry[1] !== null));
}

/** Every file a target names, in the order the manifest lists its conditions. */
function targetsOf(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (depth >= MAX_EXPORT_DEPTH || value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap((each) => targetsOf(each, depth + 1));
}

/** The `*` pattern that covers a subpath, preferring the longest prefix, and what the `*` stands for. */
function matchPattern(keys: readonly string[], subpath: string): { readonly key: string; readonly match: string } | null {
  let best: { readonly key: string; readonly match: string; readonly prefix: number } | null = null;
  for (const key of keys) {
    const [prefix = '', suffix, extra] = key.split('*');
    const fits = suffix !== undefined && extra === undefined && subpath.length >= key.length
      && subpath.startsWith(prefix) && subpath.endsWith(suffix);
    if (fits && (!best || prefix.length > best.prefix)) {
      best = { key, match: subpath.slice(prefix.length, subpath.length - suffix.length), prefix: prefix.length };
    }
  }
  return best;
}

/** What `exports` offers for one subpath: nothing when it has no entry for it. */
function exportedTargets(exports: unknown, subpath: string): string[] {
  const isSubpathMap = isRecord(exports) && Object.keys(exports).some((key) => key.startsWith('.'));
  if (!isSubpathMap) return subpath === '.' ? targetsOf(exports) : [];
  if (Object.hasOwn(exports, subpath)) return targetsOf(exports[subpath]);
  const found = matchPattern(Object.keys(exports), subpath);
  return found ? targetsOf(exports[found.key]).map((target) => target.replaceAll('*', () => found.match)) : [];
}

function sourceFile(path: string, files: ReadonlySet<string>): string | null {
  if (files.has(path)) return path;
  const declaration = /\.d\.[cm]?ts$/.exec(path)?.[0];
  const extension = declaration ?? posix.extname(path);
  const stem = path.slice(0, path.length - extension.length);
  const swapped = declaration ? SOURCE_EXTENSIONS : (SOURCES_OF[extension] ?? []);
  const candidates = [
    ...swapped.map((each) => stem + each),
    ...SOURCE_EXTENSIONS.map((each) => path + each),
    ...SOURCE_EXTENSIONS.map((each) => posix.join(path, `index${each}`)),
  ];
  return candidates.find((each) => files.has(each)) ?? null;
}

/** One manifest target as a source file inside its package, also looking behind a compiled-output folder. */
function targetFile(dir: string, target: string, files: ReadonlySet<string>): string | null {
  const inside = posix.normalize(target);
  if (inside === '..' || inside.startsWith('../') || posix.isAbsolute(inside)) return null;
  const direct = sourceFile(posix.join(dir, inside), files);
  if (direct || !OUTPUT_FOLDER.test(inside)) return direct;
  return sourceFile(posix.join(dir, inside.replace(OUTPUT_FOLDER, '$1src/')), files);
}

function resolveInPackage({ dir, manifest }: LocalPackage, subpath: string, files: ReadonlySet<string>): string | null {
  const first = (targets: readonly string[]) => {
    for (const target of targets) {
      const file = targetFile(dir, target, files);
      if (file) return file;
    }
    return null;
  };
  const hasExports = manifest.exports !== undefined && manifest.exports !== null;
  const exported = hasExports ? exportedTargets(manifest.exports, subpath) : [];
  if (subpath !== '.') {
    // `exports` closes a package: a subpath it does not list cannot be imported.
    return first(hasExports ? exported : [subpath]);
  }
  const fields = [manifest.source, manifest.module, manifest.main, manifest.types];
  return first([
    ...exported,
    ...fields.filter((each): each is string => typeof each === 'string'),
    'src/index',
    'index',
  ]);
}

/**
 * The counts less the imports that were linked. Rows do not say which count they are in, and the total must
 * match the rows still unresolved, so what `external` cannot cover comes off the other counts.
 */
function withoutLinked(counts: UnresolvedCounts, linked: number): UnresolvedCounts {
  const fromExternal = Math.min(counts.external, linked);
  const fromUnknown = Math.min(counts.unknown, linked - fromExternal);
  return {
    ...counts,
    external: counts.external - fromExternal,
    unknown: counts.unknown - fromUnknown,
    outside: counts.outside - (linked - fromExternal - fromUnknown),
  };
}

/** The facts with every import of a local package pointed at its source file. Other imports stay as they were. */
export function resolveWorkspaceImports(
  facts: Record<string, unknown>,
  read: (path: string) => string | null,
): Record<string, unknown> {
  const packages = indexPackages((facts.packageMarkers ?? []) as string[], read);
  if (!packages.size) return facts;
  const files = new Set((facts.files as readonly { readonly path: string }[]).map((file) => file.path));
  let linked = 0;
  const imports = (facts.imports as readonly ImportRow[]).map((row) => {
    const { specifier } = row;
    if (row.resolved || specifier === '<computed>' || /^(?:\.|\/|node:)/.test(specifier)) return row;
    const parts = specifier.split('/');
    const nameParts = specifier.startsWith('@') ? 2 : 1;
    const local = packages.get(parts.slice(0, nameParts).join('/'));
    if (!local) return row;
    const subpath = ['.', ...parts.slice(nameParts)].join('/');
    const to = resolveInPackage(local, subpath, files);
    if (!to || to === row.from) return row;
    linked += 1;
    return { ...row, resolved: true, to };
  });
  return { ...facts, imports, unresolved: withoutLinked(facts.unresolved as UnresolvedCounts, linked) };
}
