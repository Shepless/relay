// The companion images a repository suggests, found read-only (nothing is run, written or saved) and offered as advice
// while the owner decides: a Compose file's services that build an image, else the secondary Dockerfiles (a root
// `Dockerfile.<name>` or a `<folder>/Dockerfile`) when Compose builds nothing. The primary image's own service is never one. Single-image detection
// (`detectReleaseRecipe`) is untouched. Bounded: one Compose file of at most 64 KB, at most 24 folders, no link followed out of the repository.
import { IGNORED_SUBFOLDERS, MAX_COMPANION_IMAGES, validateCompanionImages, type DetectedCompanion } from '@relay-v3/contract';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { checkInside } from './detect';

const COMPOSE_FILES = ['compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'] as const;
const MAX_COMPOSE_BYTES = 64 * 1024;
const MAX_FOLDERS = 24;

/** The image a repository builds first, as `detectReleaseRecipe` or the owner's binding names it. */
interface Primary {
  readonly image: string;
  readonly dockerfile?: string | undefined;
  readonly context?: string | undefined;
}

/** A parsed YAML value: a scalar, a list or a mapping (a `Map`, so a key such as `__proto__` is only a key). */
type Node = string | readonly Node[] | ReadonlyMap<string, Node>;
interface Line {
  readonly indent: number;
  readonly text: string;
}

const unquote = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, '$2');

/** A scalar, or an inline list (`[a, b]`); anything else inline (a flow mapping) is kept as its text. */
function scalarOf(raw: string): Node {
  const value = raw.trim();
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1).split(',').map(unquote).filter((item) => item !== '') : unquote(value);
}

function linesOf(source: string): Line[] {
  return source.split(/\r?\n/)
    .map((raw) => raw.replace(/(^|\s)#.*$/, '').trimEnd())
    .filter((raw) => raw.trim() !== '' && raw.trim() !== '---')
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim() }));
}

function skipDeeper(lines: readonly Line[], at: { i: number }, indent: number): void {
  while ((lines[at.i]?.indent ?? 0) > indent) at.i += 1;
}

function parseList(lines: readonly Line[], at: { i: number }, indent: number): Node {
  const items: Node[] = [];
  for (let line = lines[at.i]; line !== undefined && line.indent === indent && line.text.startsWith('-'); line = lines[at.i]) {
    items.push(scalarOf(line.text.slice(1)));
    at.i += 1;
    // A list of mappings (Compose long-syntax `- type: bind`) continues on deeper lines; they are not this list's items.
    skipDeeper(lines, at, indent);
  }
  return items;
}

/** The line a key's value continues on when it is a nested mapping or list, else undefined (the value is the rest of its own line). */
const nestedStart = (next: Line | undefined, indent: number, rest: string): Line | undefined =>
  rest === '' && next !== undefined && (next.indent > indent || (next.indent === indent && next.text.startsWith('-'))) ? next : undefined;

/** The mapping at `indent`; the lines of a value it does not understand (a multi-line scalar) are skipped, never mistaken for keys. */
function parseMap(lines: readonly Line[], at: { i: number }, indent: number): Node {
  const map = new Map<string, Node>();
  for (let line = lines[at.i]; line !== undefined && line.indent === indent && !line.text.startsWith('-'); line = lines[at.i]) {
    at.i += 1;
    const [, key, rest = ''] = /^([^:]+?):(?:\s+(.*))?$/.exec(line.text) ?? [];
    const nested = nestedStart(lines[at.i], indent, rest);
    if (key) map.set(unquote(key), nested === undefined ? scalarOf(rest) : parseBlock(lines, at, nested.indent));
    skipDeeper(lines, at, indent);
  }
  return map;
}

/**
 * The block-style YAML subset a Compose file uses: nested mappings, `- ` lists of scalars and inline lists. Anchors,
 * multi-line scalars and flow mappings are not understood and read as plain text, which detection then ignores.
 */
const parseBlock = (lines: readonly Line[], at: { i: number }, indent: number): Node =>
  (lines[at.i]?.text.startsWith('-') ? parseList(lines, at, indent) : parseMap(lines, at, indent));

const asText = (node: Node | undefined): string | undefined => (typeof node === 'string' && node !== '' ? node : undefined);
const asMap = (node: Node | undefined): ReadonlyMap<string, Node> | undefined => (node instanceof Map ? node : undefined);
const asList = (node: Node | undefined): readonly string[] => (Array.isArray(node) ? (node as readonly Node[]).filter((item): item is string => typeof item === 'string') : []);

/** A Compose file's name and text when it is a regular file inside the repository of at most 64 KB, else undefined. */
function readCompose(repoDir: string): { readonly file: string; readonly text: string } | undefined {
  for (const file of COMPOSE_FILES) {
    try {
      checkInside(repoDir, file, 'file', 'Compose file');
      const full = join(repoDir, file);
      if (statSync(full).size <= MAX_COMPOSE_BYTES) return { file, text: readFileSync(full, 'utf8') };
    } catch {
      // absent, a link out of the repository or unreadable: try the next name
    }
  }
  return undefined;
}

/** A repository-relative POSIX path from a Compose path (`./updater/` is `updater`, `./` is `.`), or undefined for a URL, an absolute path or one climbing out. */
function repoPath(raw: string): string | undefined {
  if (raw.includes('://') || raw.startsWith('git@') || raw.includes('$')) return undefined;
  const path = posix.normalize(raw.replaceAll('\\', '/')).replace(/(?<=.)\/+$/, '');
  return posix.isAbsolute(path) || path === '..' || path.startsWith('../') ? undefined : path;
}

/** An image reference as a repository path and its tag: the registry host and any digest dropped; no tag for an interpolated one (`${TAG}`), no name for an interpolated repository. */
function parseImageRef(ref: string): { readonly repo: string; readonly tag?: string } {
  const [named = ''] = ref.split('@');
  // The tag's colon is the first one after the last slash, so a `${TAG:-latest}` default stays whole inside the tag.
  const colon = named.indexOf(':', named.lastIndexOf('/') + 1);
  const hasTag = colon !== -1;
  const path = (hasTag ? named.slice(0, colon) : named).split('/');
  const [head] = path;
  const repo = (path.length > 1 && head !== undefined && (head.includes('.') || head.includes(':') || head === 'localhost') ? path.slice(1) : path).join('/');
  const tag = hasTag ? named.slice(colon + 1) : undefined;
  // An interpolated repository (`acme/${NAME}`) is unknowable here: no name, so the caller falls back to a sibling of the primary.
  if (repo.includes('$')) return { repo: '' };
  return tag === undefined || tag.includes('$') ? { repo } : { repo, tag };
}

/** The slug a folder or service name is an id and an image name by. */
const slugOf = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 48);

/** Where an image without a name of its own goes: beside the primary's, in its repository namespace. */
function siblingImage(primary: string, slug: string): string {
  const namespace = posix.dirname(primary);
  return namespace === '.' ? `${primary}-${slug}` : `${namespace}/${slug}`;
}

/** One build found in the repository, before the primary and the rules of a companion are applied. */
interface Build {
  readonly name: string;
  readonly dockerfile: string;
  readonly context: string;
  readonly source: string;
  readonly image?: string;
  readonly target?: string;
  readonly platforms?: readonly string[];
}

function candidateOf(build: Build, primary: Primary): DetectedCompanion | undefined {
  const id = slugOf(build.name);
  const named = build.image === undefined ? undefined : parseImageRef(build.image);
  const image = named?.repo ? named.repo : siblingImage(primary.image, id);
  const fixedTag = named?.tag !== undefined && named.tag !== 'latest' ? named.tag : undefined;
  const { dockerfile, context, target, platforms, source } = build;
  const common = { id, label: build.name, image, dockerfile, context, ...(target ? { target } : {}), ...(platforms?.length ? { platforms } : {}), source };
  return fixedTag === undefined
    ? { ...common, tagMode: 'release', publishPolicy: 'on_change', watchPaths: [context === '.' ? '**' : `${context}/**`] }
    : { ...common, tagMode: 'fixed', fixedTag, publishPolicy: 'if_missing' };
}

const textOf = (map: ReadonlyMap<string, Node> | undefined, key: string): { [K in string]?: string } => {
  const value = asText(map?.get(key));
  return value === undefined ? {} : { [key]: value };
};

/** The platform a service builds for: the first of its build's own list, else the service's `platform` (a companion builds for exactly one). */
function platformsOf(service: ReadonlyMap<string, Node> | undefined, build: ReadonlyMap<string, Node> | undefined): readonly string[] {
  const listed = asList(build?.get('platforms'));
  const single = asText(service?.get('platform'));
  return listed.length > 0 || single === undefined ? listed.slice(0, 1) : [single];
}

/** The build one Compose service declares (`build: ./dir`, or `build:` with its context, Dockerfile, stage and platforms), or undefined when it builds nothing usable. */
function composeBuild(composeFile: string, name: string, service: Node): Build | undefined {
  const fields = asMap(service);
  const build = fields?.get('build');
  const detail = asMap(build);
  const context = repoPath(asText(build) ?? asText(detail?.get('context')) ?? '.');
  const file = repoPath(asText(detail?.get('dockerfile')) ?? 'Dockerfile');
  if (build === undefined || context === undefined || file === undefined) return undefined;
  const platforms = platformsOf(fields, detail);
  return {
    name, context, dockerfile: posix.join(context, file), source: `${composeFile} (service: ${name})`,
    ...textOf(fields, 'image'), ...textOf(detail, 'target'), ...(platforms.length > 0 ? { platforms } : {}),
  };
}

function composeBuilds({ file: composeFile, text }: { readonly file: string; readonly text: string }): Build[] {
  const services = asMap(asMap(parseBlock(linesOf(text), { i: 0 }, 0))?.get('services'));
  return [...(services ?? [])].flatMap(([name, service]) => composeBuild(composeFile, name, service) ?? []);
}

/** The secondary Dockerfiles: a root `Dockerfile.<name>`, then `<folder>/Dockerfile` of the first 24 visible folders. */
function dockerfileBuilds(repoDir: string): Build[] {
  let entries;
  try {
    // A link is neither a file nor a directory here, so none is followed out of the repository.
    entries = readdirSync(repoDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
  const rooted = entries.filter((entry) => entry.isFile() && entry.name.startsWith('Dockerfile.') && entry.name.length > 'Dockerfile.'.length)
    .map((entry): Build => ({ name: entry.name.slice('Dockerfile.'.length), dockerfile: entry.name, context: '.', source: entry.name }));
  const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_SUBFOLDERS.has(entry.name)).slice(0, MAX_FOLDERS)
    .map((entry): Build => ({ name: entry.name, dockerfile: `${entry.name}/Dockerfile`, context: entry.name, source: `${entry.name}/Dockerfile` }));
  return [...rooted, ...folders];
}

const primaryDockerfile = (primary: Primary): string => posix.normalize(primary.dockerfile ?? 'Dockerfile');

/** Whether `build` is the primary image's own: its Dockerfile and context, with no stage of its own picked out of them. */
const sameBuild = (build: Build, primary: Primary): boolean =>
  build.dockerfile === primaryDockerfile(primary) && build.context === posix.normalize(primary.context ?? '.') && build.target === undefined;

/** Whether the build's files are really in the repository: a Dockerfile that is a file and a context that is a folder, links included. */
function buildExists(repoDir: string, { dockerfile, context }: Build): boolean {
  try {
    checkInside(repoDir, dockerfile, 'file', 'Dockerfile');
    checkInside(repoDir, context, 'folder', 'build context');
    return true;
  } catch {
    return false;
  }
}

/**
 * The companions the repository at `repoDir` suggests beside `primary`: Compose services that build, else secondary
 * Dockerfiles, never the primary's own build or image, and only those `validateCompanionImages` would accept next to
 * each other and the primary. At most 16, in file order.
 */
export function detectCompanionCandidates(repoDir: string, primary: Primary): DetectedCompanion[] {
  const compose = readCompose(repoDir);
  const found: DetectedCompanion[] = [];
  const consider = (builds: readonly Build[]): void => {
    for (const build of builds) {
      if (found.length >= MAX_COMPANION_IMAGES || sameBuild(build, primary) || !buildExists(repoDir, build)) continue;
      const candidate = candidateOf(build, primary);
      if (candidate !== undefined && candidate.image !== primary.image && validateCompanionImages([...found, candidate], primary.image).ok) found.push(candidate);
    }
  };
  const composed = compose === undefined ? [] : composeBuilds(compose);
  // A Compose file that builds anything is the whole answer, the primary's own service included; only without one are folders searched.
  consider(composed.length > 0 ? composed : dockerfileBuilds(repoDir).filter((build) => build.dockerfile !== primaryDockerfile(primary)));
  return found;
}
