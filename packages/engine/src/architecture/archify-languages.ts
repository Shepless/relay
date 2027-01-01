// Languages the map knows, and how the maps of several of them become one. Pure: callers read the files.
import type { CapturedSourceFile } from './archify-duplicates';
import type { RawCallIndex } from './archify-callgraph';
import type { RawArchifyDiagnostic, RawArchifyEdge, RawArchifyGraph, RawArchifyModule } from './archify-findings';
import { boundedId } from './archify-normalize';

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts',
  py: 'py', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
  rb: 'ruby', cs: 'csharp', php: 'php', swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp',
};

/** Languages whose imports the code analysis reads. C and C++ need a compilation database, so they are mapped by folder. */
export const READS_IMPORTS: ReadonlySet<string> = new Set(['ts', 'py', 'go', 'rust', 'java', 'kotlin']);

export function languageOf(file: string): string | null {
  const extension = /\.([a-z]+)$/i.exec(file)?.[1]?.toLowerCase() ?? '';
  return Object.hasOwn(LANGUAGE_BY_EXTENSION, extension) ? LANGUAGE_BY_EXTENSION[extension]! : null;
}

export interface LanguageMap {
  readonly language: string;
  readonly graph: RawArchifyGraph;
  readonly diagnostics: readonly RawArchifyDiagnostic[];
  readonly files: readonly CapturedSourceFile[];
  readonly callIndex: RawCallIndex;
}

const FOLDER_DEPTH = 3;

/** One module for each folder, at most three levels deep, for files whose dependencies cannot be read. */
export function groupByFolder(files: readonly string[], linesOf: (file: string) => number): RawArchifyGraph {
  const modules = new Map<string, { files: string[]; loc: number }>();
  for (const file of files) {
    const folder = file.split('/').slice(0, -1).slice(0, FOLDER_DEPTH).join('/');
    const found = modules.get(folder) ?? { files: [], loc: 0 };
    found.files.push(file);
    found.loc += linesOf(file);
    modules.set(folder, found);
  }
  const idOf = (folder: string) => (folder ? `folder:${boundedId(folder, 180)}` : 'root');
  return {
    modules: [...modules].map(([folder, { files: own, loc }]) => ({
      id: idOf(folder), label: folder.split('/').pop() || 'root', path: folder, files: own.length, loc, fanIn: 0, fanOut: 0, entry: own.slice(0, 3),
    })),
    edges: [],
    fileModules: Object.fromEntries([...modules].flatMap(([folder, each]) => each.files.map((file) => [file, idOf(folder)]))),
  };
}

function joinModules(held: RawArchifyModule, mod: RawArchifyModule): RawArchifyModule {
  return {
    ...held,
    files: held.files + mod.files,
    loc: held.loc + mod.loc,
    fanIn: held.fanIn + mod.fanIn,
    fanOut: held.fanOut + mod.fanOut,
    entry: [...(held.entry ?? []), ...(mod.entry ?? [])],
  };
}

/** Joins modules that stand for the same folder, and gives a new id to ones that only share a name. */
function addGraph(
  modules: Map<string, RawArchifyModule>,
  edges: Map<string, RawArchifyEdge>,
  fileModules: Record<string, string>,
  graph: RawArchifyGraph,
  suffix: string,
): (id: string) => string {
  const idByPath = new Map([...modules.values()].map((mod) => [mod.path, mod.id]));
  const renamed = new Map<string, string>();
  for (const mod of graph.modules) {
    const samePlace = idByPath.get(mod.path);
    const id = samePlace ?? (modules.has(mod.id) ? `${mod.id}-${suffix}` : mod.id);
    renamed.set(mod.id, id);
    const held = modules.get(id);
    modules.set(id, held ? joinModules(held, mod) : { ...mod, id });
  }
  const rename = (id: string) => renamed.get(id) ?? id;
  for (const edge of graph.edges) {
    const from = rename(edge.from);
    const to = rename(edge.to);
    const held = edges.get(`${from}->${to}`);
    edges.set(`${from}->${to}`, held
      ? { ...held, weight: held.weight + edge.weight, evidence: [...(held.evidence ?? []), ...(edge.evidence ?? [])] }
      : { ...edge, from, to });
  }
  for (const [file, id] of Object.entries(graph.fileModules ?? {})) fileModules[file] ??= rename(id);
  return rename;
}

/** One map of the whole repository from the map of each language and the folders of everything else. */
export function mergeLanguageMaps(maps: readonly LanguageMap[], folders: RawArchifyGraph) {
  const modules = new Map<string, RawArchifyModule>();
  const edges = new Map<string, RawArchifyEdge>();
  const fileModules: Record<string, string> = {};
  const diagnostics = new Map<string, RawArchifyDiagnostic>();
  for (const map of maps) {
    const rename = addGraph(modules, edges, fileModules, map.graph, map.language);
    for (const each of map.diagnostics) {
      const id = diagnostics.has(each.id) ? `${each.id}-${map.language}` : each.id;
      const { subject } = each;
      diagnostics.set(id, {
        ...each,
        id,
        ...(subject ? { subject: {
          ...subject,
          ...(subject.module ? { module: rename(subject.module) } : {}),
          ...(subject.modules ? { modules: subject.modules.map(rename) } : {}),
        } } : {}),
      });
    }
  }
  addGraph(modules, edges, fileModules, folders, 'folder');
  return {
    graph: { modules: [...modules.values()], edges: [...edges.values()], fileModules } satisfies RawArchifyGraph,
    diagnostics: [...diagnostics.values()],
    files: maps.flatMap((map) => map.files),
    callIndex: {
      imports: maps.flatMap((map) => map.callIndex.imports),
      functions: maps.flatMap((map) => map.callIndex.functions),
    } satisfies RawCallIndex,
  };
}
