// One resolver per pin. Only plain data crosses the worker boundary.
import { posix } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import type { SubsystemOwner } from '@relay-v3/contract';
import { BATCH_BYTES } from '../git/blobs';
import { matchSource, type NamedOperation } from '../guardrails/match';
import { rulesFor } from '../guardrails/rules';
import { JS_EXTENSIONS, scanReferences, type StatementBreak } from './code-strip';
import { buildResolverContext, collectDeclarations, discoverParts, extractImports, isSourceExtension, resolveDeferredRefs, SFC_EXTENSIONS } from './polyglot';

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
  | { kind: 'binding'; path: string; name: string; targetSite: string; binding: string | null }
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
type Origin = { offset: number; line: number; column: number };
function columnAt(origin: Origin, line: number, column: number) {
  return column + (line === 1 ? origin.column - 1 : 0);
}

// Short slices are already copies. A longer one would retain its whole window.
const compact = (text: string) => text.length < 13 ? text : Buffer.from(text).toString();

function bindingTarget(site?: Site) {
  if (!site?.binding) return null;
  if (site.resolution === 'external') return compact(site.literal);
  return site.targetPath ?? site.targetRoot ?? null;
}

// A named package binding is usable only if every other occurrence in the file
// is a selector. Any possible redeclaration disables call resolution for that
// name, so keep names across windows and decide after the last one.
const NAME_LIMIT = 50_000;
class Bindings {
  private aliases = new Map<string, { targetSite: string; binding: string | null }>();
  private bare = new Set<string>();

  // Returns where the imports declare their own names.
  private declare(sites: Site[]) {
    const own = new Set<string>();
    for (const site of sites) {
      const { binding, bindingStart, typeOnly } = site;
      if (!binding || !bindingStart || typeOnly || ['_', '.'].includes(binding)) continue;
      const name = compact(binding);
      if (this.aliases.has(name)) this.bare.add(name);
      else this.aliases.set(name, { targetSite: site.siteId, binding: bindingTarget(site) });
      own.add(bindingStart.line + ':' + bindingStart.column);
    }
    return own;
  }

  collect(sites: Site[], { tokens, positions }: Lexical, origin: Origin, last: boolean) {
    const own = this.declare(sites);
    if (last && !this.aliases.size) return;
    for (const [i, token] of tokens.entries()) {
      if (tokens[i + 1] === '.' || !/^[\p{ID_Start}_$]/u.test(token) || this.bare.has(token)) continue;
      const { line, column } = positions[i]!;
      if (own.has((origin.line + line - 1) + ':' + columnAt(origin, line, column))) continue;
      if (this.full) return;
      this.bare.add(compact(token));
    }
  }

  private get full() { return this.bare.size + this.aliases.size >= NAME_LIMIT; }
  /** Too many names to prove that an imported one is never redeclared. */
  get incomplete() { return this.full && this.aliases.size > 0; }

  *rows(path: string): Generator<ScanRow> {
    if (this.full) return;
    for (const [name, target] of this.aliases) {
      if (!this.bare.has(name)) yield { kind: 'binding', path, name, ...target };
    }
  }
}

const native = /\.(?:c|h|cpp|cc|hpp|cxx|hxx|hh)$/;
const script = new Set<string>([...JS_EXTENSIONS, ...SFC_EXTENSIONS]);

// In C and C++, the declarator can be separated from its return type by
// indirection, qualifiers or a newline. Only accept an expression context.
function nativeExpression(tokens: string[], start: number) {
  let at = start - 1;
  while (at >= 0 && /^(?:\*|&|const|volatile|restrict)$/.test(tokens[at]!)) at--;
  const before = tokens[at];
  return !before || /^(?:return|throw|new|co_await|co_return|else)$/.test(before) || !/^[\w$>]/.test(before);
}

// Unary words can precede a call. `void` is one only in JavaScript, since it
// is a return type in the other languages.
const expression = /^(?:return|await|yield|throw|new|else|try|go|defer)$/;
const scriptExpression = /^(?:return|await|yield|throw|new|else|void|typeof|delete|in|of|case|default|do|instanceof|extends)$/;

function verifiedCall(op: NamedOperation, lexical: Lexical, mask: string) {
  const { tokens, positions, path } = lexical;
  const { start, end } = op;
  const first = positions[start]!;
  const before = tokens[start - 1];
  if (tokens[end - 1] !== ')' || tokens[end] === '{' || mask.slice(first.offset, first.endOffset) !== tokens[start]) return false;
  if (native.test(path)) return nativeExpression(tokens, start);
  return !before || (script.has(posix.extname(path)) ? scriptExpression : expression).test(before)
    || !/^[\w$]/.test(before) || positions[start - 1]!.endLine < first.line;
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

// Preserve token offsets. Python floor division is not a line comment, and a
// private JavaScript field is not a hash comment when its class began earlier.
function lexicalSource(path: string, source: string) {
  if (path.endsWith('.py')) return source.replaceAll('//', '/ ');
  if (script.has(posix.extname(path))) return source.replace(/#(?=[\w$]+[ \t]*(?:=|[!?]?:|;))/g, '@');
  return source;
}

// The next words of a statement can only follow these, or start with those.
const unfinishedWord = /(?:^|[^\w$.])(?:import|export|from|type|typeof|as|static|use|mod|using|alias|require\w*|include\w*|source|part|package|namespace|defmodule|module|func|function|def|fn|fun|class|interface|new|return|await|yield|throw|void|go|defer|async|const|let|var|case|default|extends|implements|delete|in|of|instanceof|pub|public|private|protected)$/;
const continuingWord = /^(?:from|as|in|of|is|else|instanceof|extends|implements|with|where|satisfies)$/;

function directive(mask: string, last: number) {
  return mask[last] !== '\\' && /^[ \t]*#/.test(mask.slice(mask.lastIndexOf('\n', last) + 1, last + 1));
}

// A cut must leave whole statements on both sides. Unknown following text
// counts as a continuation unless a semicolon already ended the statement.
function statementEnd(mask: string, ext: string, { at, last, next }: StatementBreak) {
  const before = mask[last];
  // Column zero also closes every enclosing Python guard and function.
  if (ext === '.py') return next === at && before !== '\\' && /[\w@]/.test(mask[next]!);
  if (!before || before === ';') return true;
  if (native.test(ext)) return before === '}' || directive(mask, last);
  return next >= 0 && separateLines(mask, last, next);
}

function separateLines(mask: string, last: number, next: number) {
  if (!/[\p{L}\w$)\]'"\x60}]/u.test(mask[last]!) || !/[\p{L}\w$@#~!'"]/u.test(mask[next]!)) return false;
  const word = /^[\w$]*/.exec(mask.slice(next, next + 32))![0];
  return next + word.length < mask.length && !continuingWord.test(word)
    && !unfinishedWord.test(mask.slice(Math.max(0, last - 16), last + 1));
}

type Scan = ReturnType<typeof scanReferences>;
type Region = 'script' | 'frontmatter' | 'markup';
const edges = { script: /<\/script>/i, frontmatter: /(?:^|\n)---/, markup: /<script\b[^>]*(?<!\/)>/i };
function regionEdge(text: string, region: Region): { end: number; next: Region } | null {
  const match = edges[region].exec(text);
  if (!match) return null;
  if (region === 'markup') return { end: match.index + match[0].length, next: 'script' };
  return { end: match.index + Number(match[0].startsWith('\n')), next: 'markup' };
}

// Parse a file in windows of whole statements. A window grows until it holds
// one. Beyond the limit, continue but report the file as incomplete.
const WINDOW = 64 * 1024;
const WINDOW_LIMIT = 1024 * 1024;
let stream: SourceStream | undefined;
class SourceStream {
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private text = '';
  private wanted = WINDOW;
  private origin: Origin = { offset: 0, line: 1, column: 1 };
  private unsupported = false;
  private invalid: 'binary' | 'undecodable' | undefined;
  private exported = false;
  private declaration = false;
  /** Closes the comment or literal that the text starts inside. */
  private fence = '';
  /** The part of a component file that the text starts inside. */
  private region: Region | null = null;
  private ext: string;
  /** A language with a real reader. Other text gets line-based literal references only. */
  private source: boolean;
  private bindings: Bindings | null;
  /** Arguments of a call ended by a semicolon, and the token index that would directly follow it. */
  private previous: { args: string[]; next: number } | null = null;

  constructor(private path: string, private oid: string) {
    const ext = posix.extname(path);
    this.source = isSourceExtension(path);
    const component = SFC_EXTENSIONS.has(ext);
    this.ext = component ? '.ts' : ext;
    if (component) this.region = 'markup';
    this.bindings = script.has(ext) || ext === '.go' ? new Bindings() : null;
  }

  private *evidence(source: string, mask: string, last: boolean): Generator<ScanRow> {
    const { path, oid, origin, region } = this;
    const markup = region === 'markup';
    const refs = extractImports(path, markup ? '' : source, resolver, oid, { ...origin, script: !!region });
    if (refs.declarations) collectDeclarations(path, refs.declarations, declarations);
    if (!markup) {
      this.declaration ||= /\b(?:function|class|const|let|var|interface|type|def|fn|func|struct|enum|trait|impl|module)\s+[\w$]+/.test(mask);
      this.exported ||= /\b(?:export|pub|public)\b|\bmodule\.exports\b/.test(mask);
    }
    for (const site of refs.sites) yield { kind: refs.declarations ? 'pending' : 'site', site };
    yield* this.operations(source, mask, refs.sites, last);
  }

  private *operations(source: string, mask: string, sites: Site[], final: boolean): Generator<ScanRow> {
    const { path, origin } = this;
    const { outside, pure } = rulesFor(path, owners);
    function ruleHit({ pattern }: Lexical['occurrences'][number]) {
      return { pattern, outside: outside.get(pattern)?.map(o => o.id) ?? [], pure: pure.get(pattern)?.map(o => o.id) ?? [] };
    }
    const operations: NamedOperation[] = [];
    const lexical = matchSource(path, lexicalSource(path, source),
      [...new Set([...outside.keys(), ...pure.keys()])], op => operations.push(op));
    const { tokens, positions, occurrences } = lexical;
    this.bindings?.collect(sites, lexical, origin, final);
    const hits = new Map<number, typeof occurrences>();
    for (const occurrence of occurrences) {
      const group = hits.get(occurrence.start) ?? [];
      group.push(occurrence);
      hits.set(occurrence.start, group);
    }
    for (const op of operations) {
      const { start, end, name } = op;
      const first = positions[start]!;
      const last = positions[end - 1]!;
      const site = op.kind === 'import' ? importSite(op, lexical, sites, origin) : undefined;
      const verified = op.kind === 'import' ? !!site : verifiedCall(op, lexical, mask);
      // A type before a name can be a prototype. Never certify a masked token, an
      // incomplete expression or a lexical match in an unsupported language.
      yield {
        kind: 'operation', path, operation: op.kind, name,
        sequence: this.sequence(op, tokens),
        targetSite: site?.siteId ?? null, binding: bindingTarget(site), verified: this.source && verified,
        start: origin.offset + first.offset, end: origin.offset + last.endOffset,
        line: origin.line + first.line - 1, column: columnAt(origin, first.line, first.column),
        endLine: origin.line + last.endLine - 1, endColumn: columnAt(origin, last.endLine, last.endColumn),
        hits: (hits.get(start) ?? []).filter(h => h.end === end).map(ruleHit),
      };
    }
    if (this.previous) this.previous.next -= tokens.length;
  }

  // Two consecutive qualified calls form a candidate only across a statement
  // separator. Keep exact argument tokens so different decisions don't collide.
  private sequence(op: NamedOperation, tokens: string[]) {
    const { previous } = this;
    // Nested calls overlap, so copy arguments only beside a separator.
    const args = () => tokens.slice(op.start + 1, op.end);
    this.previous = op.kind === 'call' && tokens[op.end] === ';' ? { args: args(), next: op.end + 1 } : null;
    return op.kind === 'call' && previous?.next === op.start ? JSON.stringify([previous.args, args()]) : null;
  }

  private advance(length: number) {
    const source = this.text.slice(0, length);
    this.text = this.text.slice(length);
    let start = 0;
    for (const m of source.matchAll(/\r\n?|\n/g)) {
      start = m.index + m[0].length;
      this.origin.line++;
      this.origin.column = 1;
    }
    this.origin.offset += source.length;
    this.origin.column += source.length - start;
  }

  // Leave a carriage return with its newline so the pair counts once.
  private drop(length: number) {
    this.advance(length > 1 && this.text[length - 1] === '\r' ? length - 1 : length);
  }

  private skipFence(last: boolean) {
    const { text, fence } = this;
    const end = last ? text.length : text.length - 3;
    const escapes = !['\n', '*/', ']]'].includes(fence);
    let i = 0;
    while (i < end) {
      if (text.startsWith(fence, i)) {
        this.fence = '';
        i += fence.length;
        break;
      }
      i += escapes && text[i] === '\\' ? 2 : 1;
    }
    this.drop(Math.min(i, text.length));
  }

  private *flush(length: number, last: boolean): Generator<ScanRow> {
    const source = this.text.slice(0, length);
    yield* this.evidence(source, scanReferences(source, this.ext).mask, last);
    this.advance(length);
    this.wanted = WINDOW;
  }

  private complete(mask: string, at: StatementBreak) {
    if (this.region === 'markup') return /[>;}]/.test(mask[at.last] ?? ';');
    return !this.source || statementEnd(mask, this.ext, at);
  }

  // Blank text and long comments between statements need no parser state.
  private dropBlank({ mask, open }: Scan) {
    const blank = mask.search(/\S/);
    if (blank < 0 && open) {
      this.fence = open.closer;
      this.drop(open.body);
    } else if (blank) this.drop(blank < 0 ? this.text.length : blank);
    return blank !== 0;
  }

  private *divide(): Generator<ScanRow> {
    const scan = scanReferences(this.text, this.ext);
    if (this.dropBlank(scan)) return;
    const cut = scan.breaks.findLast(at => this.complete(scan.mask, at));
    if (cut) yield* this.flush(cut.at, false);
    else if (this.text.length < WINDOW_LIMIT) this.wanted = Math.min(WINDOW_LIMIT, this.text.length * 2);
    else yield* this.force(scan);
  }

  private *force({ open, line, token }: Scan): Generator<ScanRow> {
    // Generic references occupy one line, so any whole line keeps them intact.
    if (line && !this.source) return yield* this.flush(line, false);
    this.unsupported = true;
    const end = token || open?.body || this.text.length;
    if (!token && open) this.fence = open.closer;
    yield* this.flush(end, false);
  }

  private openFrontmatter() {
    const opening = /^---\r?\n/.exec(this.text);
    if (this.origin.offset || !opening || !this.path.endsWith('.astro')) return;
    this.drop(opening[0].length);
    this.region = 'frontmatter';
  }

  private *drain(last: boolean): Generator<ScanRow> {
    this.openFrontmatter();
    while (this.text && (last || this.text.length >= this.wanted)) {
      if (this.fence) {
        this.skipFence(last);
        if (this.fence) return;
        continue;
      }
      const edge = this.region && regionEdge(this.text, this.region);
      if (edge) {
        yield* this.flush(edge.end, last && edge.end === this.text.length);
        this.region = edge.next;
      } else if (last) yield* this.flush(this.text.length, true);
      else yield* this.divide();
    }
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
    yield* this.drain(last);
    if (last) yield* this.finish();
  }

  private *finish(): Generator<ScanRow> {
    if (this.bindings) yield* this.bindings.rows(this.path);
    const unsupported = this.unsupported || this.bindings?.incomplete;
    yield { kind: 'file', path: this.path, syntax: unsupported ? 'unsupported' : this.source ? 'known' : 'generic', declaration: this.declaration,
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
    for (const { path, oid, bytes } of request.files) yield* new SourceStream(path, oid).consume(bytes, true);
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
