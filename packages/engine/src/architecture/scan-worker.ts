// One resolver per pin. Only plain data crosses the worker boundary.
import { posix } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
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
  | { kind: 'config'; paths: string[] }
  | { kind: 'source'; files: Blob[] }
  | ({ kind: 'chunk'; last: boolean } & Blob)
  | { kind: 'index'; owners: readonly SubsystemOwner[] }
  | { kind: 'resolve'; sites: Site[] };

type Site = ReturnType<typeof extractImports>['sites'][number];
export type ScanRow =
  | { kind: 'config'; path: string }
  | { kind: 'part'; path: string; name: string; packageName: string | null }
  | { kind: 'file'; path: string; syntax: 'binary' | 'undecodable' }
  | { kind: 'file'; path: string; syntax: 'known' | 'generic' | 'unsupported'; lines: number; declaration: boolean; exported: boolean }
  | { kind: 'pending'; site: Site }
  | { kind: 'site'; site: Site }
  | { kind: 'operation'; path: string; name: string; operation: NamedOperation['kind']; verified: boolean; targetSite: string | null; binding: string | null;
      sequence: string | null;
      start: number; end: number; line: number; column: number; endLine: number; endColumn: number;
      hits: { pattern: string; outside: string[]; pure: string[] }[] };

const paths = new Set<string>();
const configs = new Set<string>();
const declarations = new Map<string, string | null>();
let owners: readonly SubsystemOwner[];
let resolver: ReturnType<typeof buildResolverContext>;

type Lexical = ReturnType<typeof matchSource>;
// A named package binding is usable only if every other occurrence is a
// selector. Any possible redeclaration disables call resolution for that name.
function bindingsOf(sites: Site[], { tokens, positions }: Lexical) {
  const aliases = new Map<string, Site>();
  for (const site of sites) {
    if (site.binding && !site.typeOnly && !['_', '.'].includes(site.binding)) aliases.set(site.binding, site);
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

// In C and C++, the declarator can be separated from its return type by
// indirection, qualifiers or a newline. Only accept an expression context.
function nativeExpression(tokens: string[], start: number) {
  let at = start - 1;
  while (at >= 0 && /^(?:\*|&|const|volatile|restrict)$/.test(tokens[at]!)) at--;
  const before = tokens[at];
  return !before || /^(?:return|throw|new|co_await|co_return|else)$/.test(before) || !/^[\w$>]/.test(before);
}

function verifiedCall(op: NamedOperation, lexical: Lexical, mask: string) {
  const { tokens, positions, path } = lexical;
  const { start, end } = op;
  const first = positions[start]!;
  const before = tokens[start - 1];
  if (tokens[end - 1] !== ')' || tokens[end] === '{' || mask.slice(first.offset, first.endOffset) !== tokens[start]) return false;
  if (/\.(?:c|h|cpp|cc|hpp|cxx|hxx|hh)$/.test(path)) return nativeExpression(tokens, start);
  return !before || /^(?:return|await|yield|throw|new|else|try|go|defer)$/.test(before)
    || !/^[\w$]/.test(before) || positions[start - 1]!.endLine < first.line;
}

type Origin = { offset: number; line: number; column: number };
function columnAt(origin: Origin, line: number, column: number) {
  return column + (line === 1 ? origin.column - 1 : 0);
}

function firstSite(sites: Site[], first: number, left: number) {
  let low = 0;
  let high = sites.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const { line, column } = sites[mid]!.start;
    if (line < first || (line === first && column < left)) low = mid + 1;
    else high = mid;
  }
  return sites[low];
}

function importSite(op: NamedOperation, lexical: Lexical, sites: Site[], origin: Origin) {
  const start = lexical.positions[op.start]!;
  const end = lexical.positions[op.end - 1]!;
  const first = start.line + origin.line - 1;
  const last = end.endLine + origin.line - 1;
  const left = columnAt(origin, start.line, start.column);
  const right = columnAt(origin, end.endLine, end.endColumn);
  const site = firstSite(sites, first, left);
  if (!site || (site.fromModule ?? site.literal) !== op.name) return;
  if (site.end.line < last || (site.end.line === last && site.end.column <= right)) return site;
}

function* parse(path: string, oid: string, source: string, origin = { offset: 0, line: 1, column: 1 }): Generator<ScanRow> {
  const refs = extractImports(path, source, resolver, oid, origin);
  if (refs.declarations) collectDeclarations(path, refs.declarations, declarations);
  const mask = referenceMask(source, posix.extname(path));
  yield {
    kind: 'file', path, syntax: refs.syntax === 'known' ? 'known' : 'generic', lines: source.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(source) || !source),
    declaration: /\b(?:function|class|const|let|var|interface|type|def|fn|func|struct|enum|trait|impl|module)\s+[\w$]+/.test(mask),
    exported: /\b(?:export|pub|public)\b|\bmodule\.exports\b/.test(mask),
  };
  for (const site of refs.sites) {
    if (refs.declarations) yield { kind: 'pending', site };
    else yield { kind: 'site', site };
  }
  yield* operationsOf(path, source, mask, refs, origin);
}

function bindingTarget(site?: Site) {
  if (!site?.binding) return null;
  if (site.resolution === 'external') return site.literal;
  return site.targetPath ?? site.targetRoot ?? null;
}

// Two consecutive qualified calls form a candidate only across a statement
// separator. Keep exact argument tokens so different decisions don't collide.
function sequenceOf({ tokens }: Lexical, op: NamedOperation, previous?: NamedOperation) {
  if (op.kind !== 'call' || previous?.kind !== 'call' || previous.end + 1 !== op.start) return null;
  if (tokens[previous.end] !== ';') return null;
  return JSON.stringify([tokens.slice(previous.start + 1, previous.end), tokens.slice(op.start + 1, op.end)]);
}

function* operationsOf(path: string, source: string, mask: string, refs: ReturnType<typeof extractImports>, origin: Origin): Generator<ScanRow> {
  const { outside, pure } = rulesFor(path, owners);
  function ruleHit({ pattern }: Lexical['occurrences'][number]) {
    return { pattern, outside: outside.get(pattern)?.map(o => o.id) ?? [], pure: pure.get(pattern)?.map(o => o.id) ?? [] };
  }
  const operations: NamedOperation[] = [];
  // Python floor division is not a line comment. Preserve token offsets.
  const lexical = matchSource(path, path.endsWith('.py') ? source.replaceAll('//', '/ ') : source,
    [...new Set([...outside.keys(), ...pure.keys()])], op => operations.push(op));
  const { positions, occurrences } = lexical;
  const hits = new Map<number, typeof occurrences>();
  for (const occurrence of occurrences) {
    const group = hits.get(occurrence.start) ?? [];
    group.push(occurrence);
    hits.set(occurrence.start, group);
  }
  const bindings = origin.offset ? new Map<string, Site>() : bindingsOf(refs.sites, lexical);
  let previous: NamedOperation | undefined;
  for (const op of operations) {
    const { start, end, name } = op;
    const first = positions[start]!;
    const last = positions[end - 1]!;
    const site = op.kind === 'import' ? importSite(op, lexical, refs.sites, origin) : bindings.get(lexical.tokens[start]!);
    const verified = op.kind === 'import' ? !!site : verifiedCall(op, lexical, mask);
    // A type before a name can be a prototype. Never certify a masked token, an
    // incomplete expression or a lexical match in an unsupported language.
    yield {
      kind: 'operation', path, operation: op.kind, name,
      sequence: sequenceOf(lexical, op, previous),
      targetSite: site?.siteId ?? null, binding: bindingTarget(site), verified: refs.syntax === 'known' && verified,
      start: origin.offset + first.offset, end: origin.offset + last.endOffset,
      line: origin.line + first.line - 1, column: columnAt(origin, first.line, first.column),
      endLine: origin.line + last.endLine - 1, endColumn: columnAt(origin, last.endLine, last.endColumn),
      hits: (hits.get(start) ?? []).filter(h => h.end === end).map(ruleHit),
    };
    previous = op;
  }
}

// Keep unfinished statements across transport frames. Only split at a
// statement boundary outside a comment, string or parenthesized expression.
let stream: SourceStream | undefined;
class SourceStream {
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private text = '';
  private origin = { offset: 0, line: 1, column: 1 };
  private syntax: 'known' | 'generic' | 'unsupported' = 'generic';
  private invalid: 'binary' | 'undecodable' | undefined;
  private exported = false;
  private declaration = false;
  private fence = '';
  private depth = 0;
  private hashComments: boolean;

  constructor(private path: string, private oid: string) {
    this.hashComments = /\.(py|exs?|rb|sh|bash)$/.test(path);
  }

  private opener(at: number) {
    const ch = this.text[at]!;
    const pair = this.text.slice(at, at + 2);
    if (this.hashComments && ch === '#') return '\n';
    if (!this.hashComments && pair === '//') return '\n';
    if (!this.hashComments && pair === '/*') return '*/';
    if (ch === '"' || ch === "'" || ch === '\x60') {
      return this.hashComments && this.text.startsWith(ch.repeat(3), at) ? ch.repeat(3) : ch;
    }
    return '';
  }

  private skipFence(i: number) {
    if (this.text.startsWith(this.fence, i)) {
      const next = i + this.fence.length;
      this.fence = '';
      return next;
    }
    return i + (this.text[i] === '\\' && !['\n', '*/'].includes(this.fence) ? 2 : 1);
  }

  private step(i: number) {
    this.fence = this.opener(i);
    if (this.fence) return i + this.fence.length;
    const ch = this.text[i]!;
    if (ch === '(' || ch === '[') this.depth++;
    if (ch === ')' || ch === ']') this.depth = Math.max(0, this.depth - 1);
    return i + 1;
  }

  private boundary() {
    let cut = 0;
    let i = 0;
    while (i < this.text.length - 3) {
      const ch = this.text[i]!;
      i = this.fence ? this.skipFence(i) : this.step(i);
      if (!this.fence && !this.depth && (ch === ';' || ch === '\n')) cut = i;
    }
    if (cut || this.text.length < 128 * 1024) {
      this.fence = '';
      this.depth = 0;
      return { cut, skip: false };
    }
    return this.longConstruct(i);
  }

  private longConstruct(i: number) {
    // A long comment or whitespace run needs no parser state beyond its
    // delimiter. Leave the last few characters for a split closing delimiter.
    const prefix = this.text.slice(0, i);
    const padding = /^[ \t]+/.exec(prefix)?.[0];
    if (padding) {
      this.depth = 0;
      this.fence = '';
      return { cut: padding.length, skip: true };
    }
    const comment = ['*/', '\n'].includes(this.fence);
    if (!comment && !/^\w+$/.test(prefix)) this.syntax = 'unsupported';
    return { cut: i, skip: !!this.fence || !!this.depth };
  }

  private *continuation(last: boolean) {
    let i = 0;
    const end = last ? this.text.length : this.text.length - 3;
    while (i < end && (this.fence || this.depth)) {
      i = this.fence ? this.skipFence(i) : this.step(i);
    }
    if (i) yield* this.flush(i, true);
  }

  private *flush(length: number, skip: boolean): Generator<ScanRow> {
    const source = this.text.slice(0, length);
    this.text = this.text.slice(length);
    if (!skip) {
      for (const row of parse(this.path, this.oid, source, this.origin)) {
        if (row.kind !== 'file') yield row;
        else if ('lines' in row) {
          this.declaration ||= row.declaration;
          this.exported ||= row.exported;
          if (this.syntax !== 'unsupported') this.syntax = row.syntax;
        }
      }
    }
    this.origin.offset += source.length;
    let start = 0;
    for (const m of source.matchAll(/\r\n?|\n/g)) {
      start = m.index + m[0].length;
      this.origin.line++;
      this.origin.column = 1;
    }
    this.origin.column += source.length - start;
  }

  *consume(bytes: Uint8Array, last: boolean): Generator<ScanRow> {
    if (bytes.includes(0)) this.invalid = 'binary';
    if (!this.invalid) {
      try { this.text += this.decoder.decode(bytes, { stream: !last }); }
      catch { this.invalid = 'undecodable'; }
    }
    if (this.invalid) {
      if (last) yield { kind: 'file', path: this.path, syntax: this.invalid };
      return;
    }
    yield* this.continuation(last);
    if (!last) {
      if (this.text.length >= 64 * 1024) {
        const { cut, skip } = this.boundary();
        if (cut) yield* this.flush(cut, skip);
      }
      return;
    }
    yield* this.flush(this.text.length, false);
    yield { kind: 'file', path: this.path, syntax: this.syntax, declaration: this.declaration,
      exported: this.exported, lines: this.origin.line - Number(this.origin.column === 1) };
  }
}

function manifest(path: string) {
  const status = new Int32Array(workerData as SharedArrayBuffer, 0, 1);
  Atomics.store(status, 0, 0);
  parentPort!.postMessage(path);
  if (Atomics.wait(status, 0, 0, 10000) === 'timed-out') throw new Error('Pinned manifest read timed out');
  const size = Atomics.load(status, 0) - 1;
  if (size < 0) return null;
  const bytes = Buffer.from(workerData as SharedArrayBuffer, 4, size);
  const text = bytes.toString('utf8');
  return bytes.includes(0) || !bytes.equals(Buffer.from(text)) ? null : text;
}

function* indexFiles(): Generator<ScanRow> {
  // Let the existing readers request their own manifests, including inherited
  // config files. Unrelated JSON and other data never enter the resolver cache.
  const needed = new Set<string>();
  const tree = { paths, readText(path: string) {
    if (paths.has(path) && !configs.has(path)) needed.add(path);
    return configs.has(path) ? manifest(path) : null;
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

function* parseFiles(files: Blob[]): Generator<ScanRow> {
  for (const { path, oid, bytes } of files) {
    const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const source = raw.toString('utf8');
    if (raw.includes(0) || !raw.equals(Buffer.from(source))) {
      yield { kind: 'file', path, syntax: raw.includes(0) ? 'binary' : 'undecodable' };
    } else yield* parse(path, oid, source);
  }
}

function* processBatch(request: ScanRequest): Generator<ScanRow> {
  if (request.kind === 'paths') {
    for (const path of request.paths) paths.add(path);
  } else if (request.kind === 'index') {
    owners = request.owners;
    yield* indexFiles();
  } else if (request.kind === 'resolve') {
    for (const site of resolveDeferredRefs(request.sites, declarations)) yield { kind: 'site', site };
  } else if (request.kind === 'config') {
    for (const path of request.paths) configs.add(path);
  } else if (request.kind === 'chunk') {
    stream ??= new SourceStream(request.path, request.oid);
    yield* stream.consume(request.bytes, request.last);
    if (request.last) stream = undefined;
  } else {
    yield* parseFiles(request.files);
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
