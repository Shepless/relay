// One resolver per pin. Only plain data crosses the worker boundary.
import { posix } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { serialize } from 'node:v8';
import type { SubsystemOwner } from '@relay-v3/contract';
import { BATCH_BYTES } from '../git/blobs';
import { matchSource, type NamedOperation } from '../guardrails/match';
import { rulesFor } from '../guardrails/rules';
import { referenceMask } from './code-strip';
import { buildResolverContext, collectDeclarations, discoverParts, extractImports, resolveDeferredRefs } from './polyglot';

type Blob = { path: string; oid: string; bytes: Uint8Array };
export type ScanRequest =
  | { kind: 'paths'; paths: string[] }
  | { kind: 'config' | 'source'; files: Blob[] }
  | { kind: 'index'; owners: readonly SubsystemOwner[] }
  | { kind: 'finish' };

type Site = ReturnType<typeof extractImports>['sites'][number];
export type ScanRow =
  | { kind: 'config'; path: string }
  | { kind: 'part'; path: string; name: string; packageName: string | null }
  | { kind: 'file'; path: string; syntax: 'binary' | 'undecodable' }
  | { kind: 'file'; path: string; syntax: 'known' | 'generic'; lines: number; declaration: boolean; exported: boolean }
  | { kind: 'site'; site: Site }
  | { kind: 'operation'; path: string; name: string; operation: NamedOperation['kind']; verified: boolean; targetLiteral: string | null;
      start: number; end: number; line: number; column: number; endLine: number; endColumn: number;
      hits: { pattern: string; outside: string[]; pure: string[] }[] };

const paths = new Set<string>();
const configs = new Map<string, string | null>();
const declarations = new Map<string, string | null>();
const deferred: Site[] = [];
let owners: readonly SubsystemOwner[];
let resolver: ReturnType<typeof buildResolverContext>;

type Lexical = ReturnType<typeof matchSource>;
// A named package binding is usable only if every other occurrence is a
// selector. Any possible redeclaration disables call resolution for that name.
function bindingsOf(sites: Site[], { tokens, positions }: Lexical) {
  const aliases = new Map<string, Site>();
  for (const site of sites) {
    if (site.binding && site.binding !== '_' && site.binding !== '.') aliases.set(site.binding, site);
  }
  if (!aliases.size) return aliases;
  for (const [i, token] of tokens.entries()) {
    const site = aliases.get(token);
    if (!site || tokens[i + 1] === '.') continue;
    const pos = positions[i]!;
    if (site.bindingStart?.line !== pos.line || site.bindingStart.column !== pos.column) aliases.delete(token);
  }
  return aliases;
}

function verifiedOperation(op: NamedOperation, lexical: Lexical, first: Lexical['positions'][number],
  mask: string, imports: Set<string>) {
  const { tokens, positions } = lexical;
  const { start, end, name } = op;
  const before = tokens[start - 1];
  const expression = !before || /^(?:return|await|yield|throw|void|new|else|try|go|defer)$/.test(before)
    || !/^[\w$]/.test(before) || positions[start - 1]!.endLine < first.line;
  return (op.kind === 'import' ? imports.has(name)
    : expression && tokens[end - 1] === ')' && tokens[end] !== '{'
    && mask.slice(first.offset, first.endOffset) === tokens[start]);
}

function* parse(path: string, oid: string, source: string): Generator<ScanRow> {
  const refs = extractImports(path, source, resolver, oid);
  if (refs.declarations) collectDeclarations(path, refs.declarations, declarations);
  const mask = referenceMask(source, posix.extname(path));
  yield {
    kind: 'file', path, syntax: refs.syntax === 'known' ? 'known' : 'generic', lines: source.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(source) || !source),
    declaration: /\b(?:function|class|const|let|var|interface|type|def|fn|func|struct|enum|trait|impl|module)\s+[\w$]+/.test(mask),
    exported: /\b(?:export|pub|public)\b|\bmodule\.exports\b/.test(mask),
  };
  for (const site of refs.sites) {
    if (refs.declarations) deferred.push(site);
    else yield { kind: 'site', site };
  }
  yield* operationsOf(path, source, mask, refs);
}

function* operationsOf(path: string, source: string, mask: string, refs: ReturnType<typeof extractImports>): Generator<ScanRow> {
  const { outside, pure } = rulesFor(path, owners);
  const operations: NamedOperation[] = [];
  const lexical = matchSource(path, source,
    [...new Set([...outside.keys(), ...pure.keys()])], op => operations.push(op));
  const { positions, occurrences } = lexical;
  const hits = new Map<number, typeof occurrences>();
  for (const occurrence of occurrences) {
    const group = hits.get(occurrence.start) ?? [];
    group.push(occurrence);
    hits.set(occurrence.start, group);
  }
  const bindings = bindingsOf(refs.sites, lexical);
  const imports = new Set(refs.sites.map(s => s.literal));
  for (const op of operations) {
    const { start, end, name } = op;
    const first = positions[start]!;
    const last = positions[end - 1]!;
    // A type before a name can be a prototype. Never certify a masked token, an
    // incomplete expression or a lexical match in an unsupported language.
    yield {
      kind: 'operation', path, operation: op.kind, name,
      targetLiteral: op.kind === 'import' ? name : bindings.get(lexical.tokens[start]!)?.literal ?? null,
      verified: refs.syntax === 'known' && verifiedOperation(op, lexical, first, mask, imports), start: first.offset, end: last.endOffset,
      line: first.line, column: first.column, endLine: last.endLine, endColumn: last.endColumn,
      hits: (hits.get(start) ?? []).filter(h => h.end === end).map(({ pattern }) => ({
        pattern, outside: outside.get(pattern)?.map(o => o.id) ?? [], pure: pure.get(pattern)?.map(o => o.id) ?? [],
      })),
    };
  }
}

function* indexFiles(): Generator<ScanRow> {
  // Let the existing readers request their own manifests, including inherited
  // config files. Unrelated JSON and other data never enter the resolver cache.
  const needed = new Set<string>();
  const tree = { paths, readText(path: string) {
    if (paths.has(path) && !configs.has(path)) needed.add(path);
    return configs.get(path) ?? null;
  } };
  const files = [...paths];
  const { parts, byFile } = discoverParts(tree, files);
  resolver = buildResolverContext(tree, files, parts, byFile, (path, angle) => {
    const root = byFile.get(path)?.path;
    return root && !angle ? [posix.join(root, 'include')] : [];
  });
  if (needed.size) {
    for (const path of needed) yield { kind: 'config', path };
    return;
  }
  configs.clear();
  for (const part of parts) yield { ...part, kind: 'part' };
}

function* processBatch(request: ScanRequest): Generator<ScanRow> {
  if (request.kind === 'paths') {
    for (const path of request.paths) paths.add(path);
  } else if (request.kind === 'index') {
    owners = request.owners;
    yield* indexFiles();
  } else if (request.kind === 'finish') {
    for (const site of deferred) yield { kind: 'site', site: resolveDeferredRefs([site], declarations)[0]! };
  } else {
    for (const { path, oid, bytes } of request.files) {
      const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const source = raw.toString('utf8');
      if (raw.includes(0) || !raw.equals(Buffer.from(source))) {
        if (request.kind === 'config') configs.set(path, null);
        else yield { kind: 'file', path, syntax: raw.includes(0) ? 'binary' : 'undecodable' };
      } else if (request.kind === 'config') configs.set(path, source);
      else yield* parse(path, oid, source);
    }
  }
}

function* pages(request: ScanRequest) {
  let rows: ScanRow[] = [];
  let size = 0;
  for (const row of processBatch(request)) {
    const bytes = serialize(row).length;
    if (bytes > BATCH_BYTES - 1024) throw new Error('Scan evidence exceeds the worker message limit');
    if (rows.length && (rows.length >= 256 || size + bytes > 512 * 1024)) {
      yield rows;
      rows = [];
      size = 0;
    }
    rows.push(row);
    size += bytes;
  }
  if (rows.length) yield rows;
}

let pending: Generator<ScanRow[]> | undefined;
parentPort?.on('message', (request: ScanRequest | null) => {
  if (request) {
    if (pending || serialize(request).length > BATCH_BYTES) throw new Error('Invalid scan batch');
    pending = pages(request);
  }
  if (!pending) throw new Error('No pending scan batch');
  const next = pending.next();
  if (next.done) pending = undefined;
  parentPort!.postMessage(next.done ? null : next.value);
});
