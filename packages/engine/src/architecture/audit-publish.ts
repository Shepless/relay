// Turns one pinned scan into the rows of a published map: boxes, arrows, shared concerns and their cited evidence.
import type { AuditCitation, AuditConcern, AuditEdge, AuditFact, AuditHead, AuditLayer, AuditModule } from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { readBlobs, type BlobEntry } from '../git/blobs';
import type { RecordInput } from './audit-store';
import { citationParts } from './findings';
import type { buildGraph } from './graph';
import type { scanInventory } from './inventory';
import { safeSource } from './packet';

export type Inventory = Awaited<ReturnType<typeof scanInventory>>;
export type Graph = ReturnType<typeof buildGraph>;
export type File = Inventory['files'] extends Map<string, infer T> ? T : never;
type Page = AuditModule['paths'];
export type Span = Pick<AuditCitation, 'startLine' | 'startColumn' | 'endLine' | 'endColumn'>;

export const digestOf = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const clip = (text: string, max: number) => [...text].slice(0, max).join('');
// A stored row keeps only the total. Reads fill in the preview from the linked rows.
const declared = (total: number): Page => ({ items: [], total, nextCursor: null });

function* allPages<T>(read: (cursor: string | null) => { items: T[]; nextCursor: string | null }) {
  const seen = new Set<T>();
  for (let cursor: string | null = null; ;) {
    const page = read(cursor);
    for (const item of page.items) if (!seen.has(item)) {
      seen.add(item);
      yield item;
    }
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
}

function* moduleRecords(graph: Graph): Generator<RecordInput> {
  const depth = (node: AuditModule): number => node.parentId ? depth(graph.nodes.get(node.parentId)!) + 1 : 0;
  // A box can only be stored after the box that contains it.
  const nodes = graph.modules.map(node => ({ node, level: depth(node) })).sort((a, b) => a.level - b.level);
  for (const { node } of nodes) {
    const ref = { type: 'module', id: node.id } as const;
    const paths = [...allPages(cursor => graph.paths(node.id, cursor, 50))];
    const owners = [...allPages(cursor => graph.ownerIds(node.id, cursor, 50))];
    yield { family: 'module', value: { ...node, role: clip(node.role, 512), paths: declared(paths.length), ownerIds: declared(owners.length) } };
    for (const value of paths) yield { family: 'membership', ref, relation: 'paths', value: clip(value, 512) };
    for (const value of owners) yield { family: 'membership', ref, relation: 'ownerIds', value };
  }
}

/** Each map view and the box that stands for this one inside it, given the box and everything that contains it. */
function viewsOf(chain: readonly string[]) {
  return new Map<string | null, string>(chain.map((id, i) => [chain[i + 1] ?? null, id]));
}

type Ends = Pick<AuditEdge, 'fromId' | 'toId' | 'kind' | 'ruleId' | 'actualTargetId'>;
/** The arrow that shows this reference in every view that has either end. */
export function arrowsOf(edge: Ends, fromChain: readonly string[], toChain: readonly string[]) {
  const from = viewsOf(fromChain);
  const to = viewsOf(toChain);
  return [...new Set([...from.keys(), ...to.keys()])].flatMap(scopeId => {
    const fromId = from.get(scopeId) ?? edge.fromId;
    const toId = to.get(scopeId) ?? edge.toId;
    // References inside one box are not an arrow, unless they break a rule.
    if (fromId === toId && edge.kind !== 'bypass' && edge.kind !== 'pure') return [];
    return [{ id: digestOf('arrow', scopeId, fromId, toId, edge.kind, edge.ruleId, edge.actualTargetId), scopeId, fromId, toId }];
  });
}

/** A count that was never checked stays unknown, whatever it is added to. */
const sum = (total: number | null, count: number | null) => count === null ? null : (total ?? 0) + count;

/** One drawn arrow per view, direction and kind of reference, with the direct references behind it. */
function arrows(graph: Graph) {
  const drawn = new Map<string, { edge: AuditEdge; scopeId: string | null }>();
  const groups = new Map<string, string[]>();
  const chains = new Map<string, string[]>();
  const chainOf = (id: string): string[] => {
    const known = chains.get(id);
    if (known) return known;
    const { parentId } = graph.nodes.get(id)!;
    const chain = [id, ...(parentId ? chainOf(parentId) : [])];
    chains.set(id, chain);
    return chain;
  };
  for (const edge of graph.edges) {
    const found = arrowsOf(edge, chainOf(edge.fromId), chainOf(edge.toId));
    for (const { id, scopeId, fromId, toId } of found) {
      const arrow = drawn.get(id)?.edge ?? { siteCount: 0, memberCount: 0, overlay: { boundaryBreakCount: 0, pureViolationCount: 0 } };
      drawn.set(id, { scopeId, edge: { ...edge, id, fromId, toId, kind: 'bundle',
        siteCount: arrow.siteCount + edge.siteCount, memberCount: arrow.memberCount + 1,
        overlay: { ...edge.overlay, boundaryBreakCount: sum(arrow.overlay.boundaryBreakCount, edge.overlay.boundaryBreakCount),
          pureViolationCount: sum(arrow.overlay.pureViolationCount, edge.overlay.pureViolationCount) } } });
    }
    groups.set(edge.id, found.map(arrow => arrow.id));
  }
  return { drawn, groups };
}

const priority = ({ overlay }: AuditEdge) => overlay.boundaryBreakCount ? 0 : overlay.pureViolationCount ? 1 : 2;

function* edgeRecords(graph: Graph): Generator<RecordInput> {
  const { drawn, groups } = arrows(graph);
  // Broken rules come first, so the first arrow drawn for a box is the one that matters.
  for (const { edge, scopeId } of [...drawn.values()].sort((a, b) => priority(a.edge) - priority(b.edge))) {
    yield { family: 'edge', scopeId, value: edge };
  }
  for (const value of [...graph.edges].sort((a, b) => priority(a) - priority(b))) {
    yield { family: 'edge', value, bundleIds: groups.get(value.id)! };
  }
}

function* concernRecords(graph: Graph): Generator<RecordInput> {
  for (const concern of graph.concerns) {
    const group = graph.groups.get(concern.id)!;
    const ref = { type: 'concern', id: concern.id } as const;
    const value: AuditConcern = { ...concern, ownerModuleIds: declared(group.owners.size), moduleIds: declared(group.modules.size), edgeIds: declared(group.edges.size) };
    yield { family: 'concern', value };
    for (const id of group.owners) yield { family: 'membership', ref, relation: 'ownerModuleIds', value: id };
    for (const id of group.modules) {
      yield { family: 'membership', ref, relation: 'moduleIds', value: id };
      const role = group.owners.has(id) ? 'owner' : group.callers.has(id) ? 'caller' : 'candidate';
      yield { family: 'membership', ref, relation: 'participants', value: { moduleId: id, role, siteCount: group.witnesses.get(id)?.size ?? 0 } };
    }
    for (const id of group.edges) yield { family: 'membership', ref, relation: 'edgeIds', value: id };
  }
}

const blankFact = { reason: null, ruleId: null, fromId: null, toId: null, resolution: null, syntax: null, operation: null,
  ownerModuleId: null, actualTargetId: null, where: { items: [], total: 0, nextCursor: null } } satisfies Partial<AuditFact>;

export const edgeFactId = (edgeId: string) => digestOf('fact', 'edge', edgeId);

function edgeFact(graph: Graph, edge: AuditEdge): RecordInput {
  const { fromId, toId, ruleId, kind } = edge;
  const name = (id: string) => graph.nodes.get(id)!.label;
  const owner = ruleId ? name(ruleId) : '';
  return { family: 'fact', refs: [{ type: 'edge', id: edge.id }, ...[...new Set([fromId, toId])].map(id => ({ type: 'module' as const, id }))],
    value: { ...blankFact, id: edgeFactId(edge.id), group: kind === 'bypass' || kind === 'pure' ? kind : 'reference',
      label: clip(`${name(fromId)} → ${name(toId)}`, 160), fromId, toId, ruleId, ownerModuleId: ruleId,
      reason: kind === 'bypass' ? clip(`Does this directly instead of going through ${owner}.`, 512)
        : kind === 'pure' ? clip(`${owner} keeps this kind of work out of this folder.`, 512) : null,
      actualTargetId: edge.actualTargetId, resolution: 'resolved',
      where: { items: [], total: graph.sites.get(edge.id)!.size, nextCursor: null } } };
}

const docProblems: Record<string, string> = {
  missing: 'This document points to a file that is not in the project.',
  candidate: 'This document points to a file that is now in another folder.',
  ambiguous: 'This document could mean more than one file.',
  invalid_range: 'This document points to lines that no longer exist.',
  unsafe: 'This document points outside the project.',
  unknown: 'Relay could not check the lines this document points to.',
};

/** History only counts when two files changed together at least this often. */
export const TOGETHER = 3;

function* factRecords(graph: Graph, inventory: Inventory): Generator<RecordInput> {
  for (const edge of graph.edges) yield edgeFact(graph, edge);
  for (const node of graph.modules) if (node.uncovered) {
    yield { family: 'fact', refs: [{ type: 'module', id: node.id }], value: { ...blankFact, id: digestOf('fact', 'uncovered', node.id),
      group: 'uncovered', label: node.label, reason: 'No approved job covers this code.', fromId: node.id } };
  }
  for (const owner of inventory.owners ?? []) {
    const node = graph.modules.find(m => m.kind === 'owner' && m.ownerIds.items[0] === owner.id)!;
    yield { family: 'fact', refs: [{ type: 'module', id: node.id }], value: { ...blankFact, id: digestOf('fact', 'rule', owner.id),
      group: 'rule', label: node.label, ruleId: node.id, ownerModuleId: node.id,
      reason: owner.protectedPatterns.length ? clip(`Only this job may use: ${owner.protectedPatterns.join(', ')}.`, 512) : 'Owns its folders, with no protected operations.' } };
  }
  yield* docRecords(inventory);
  for (const file of inventory.gaps) {
    yield { family: 'fact', refs: [{ type: 'module', id: graph.homes.get(file.path)!.id }], value: { ...blankFact,
      id: digestOf('fact', 'gap', file.path), group: 'gap', label: clip(file.path, 160), reason: 'Relay could not read this file, so nothing here was checked.' } };
  }
  yield* historyRecords(graph, inventory);
}

function* docRecords(inventory: Inventory): Generator<RecordInput> {
  for (const [index, link] of (inventory.docs?.links ?? []).entries()) {
    const reason = docProblems[link.status];
    if (reason) yield { family: 'fact', refs: [], value: { ...blankFact, id: digestOf('fact', 'doc', link.doc, index), group: 'doc',
      label: clip(`${link.doc} → ${link.raw}`, 160), reason } };
  }
}

function* historyRecords(graph: Graph, inventory: Inventory): Generator<RecordInput> {
  for (const [pair, times] of inventory.history.pairs) {
    const [left, right] = pair.split('\0') as [string, string];
    const homes = [graph.homes.get(left), graph.homes.get(right)];
    if (times < TOGETHER || !homes[0] || !homes[1] || homes[0] === homes[1]) continue;
    yield { family: 'fact', refs: homes.map(node => ({ type: 'module' as const, id: node!.id })), value: { ...blankFact,
      id: digestOf('fact', 'history', pair), group: 'history', label: clip(`${left} and ${right}`, 160), fromId: homes[0].id, toId: homes[1].id,
      reason: `Changed together in ${times} of the last ${inventory.history.commits} commits.` } };
  }
}

/** Every row of the map except the quoted code, in an order that never names a row before it exists. */
export function* mapRecords(graph: Graph, inventory: Inventory): Generator<RecordInput> {
  yield* moduleRecords(graph);
  yield* edgeRecords(graph);
  yield* concernRecords(graph);
  yield* factRecords(graph, inventory);
}

const layerLabels = [['interface', 'UI / Interface'], ['core', 'Logic / Core'], ['data', 'Storage / Data'],
  ['external', 'Infrastructure / External'], ['unknown', 'Unclassified']] as const;

export function summaryOf(graph: Graph) {
  const layers: AuditLayer[] = layerLabels.map(([id, label], order) =>
    ({ id, label, order, moduleCount: graph.modules.filter(m => m.layerId === id).length }));
  return { layers, rootId: graph.modules.find(m => m.kind === 'root')?.id ?? null,
    moduleCount: graph.modules.length, edgeCount: graph.edges.length, concernCount: graph.concerns.length };
}

type Coverage = AuditHead['coverage'];
const unknown: Coverage['rules'] = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 };
function covered(total: number, unresolved: number, excluded = 0, complete = true): Coverage['rules'] {
  return { state: unresolved || !complete ? 'partial' : 'complete', checked: total - unresolved, total, unresolved, excluded };
}

/** What the scan really looked at. Anything it could not read or follow is counted, never assumed fine. */
export function coverageOf(graph: Graph, inventory: Inventory): Coverage {
  const { files, gaps, owners, docs, history } = inventory;
  const skipped = [...files.values()].filter(f => ['reserved', 'link', 'submodule', 'binary'].includes(f.syntax)).length;
  let sites = 0;
  let unfollowed = 0;
  for (const file of files.values()) for (const site of file.sites) {
    sites++;
    if (site.resolution !== 'resolved' && site.resolution !== 'external') unfollowed++;
  }
  const links = docs?.links.filter(link => link.status !== 'external') ?? [];
  const uncertain = links.filter(link => ['ambiguous', 'unknown', 'unsafe'].includes(link.status)).length;
  const readable = !gaps.length;
  return {
    inventory: covered(files.size - skipped, gaps.length, skipped),
    references: covered(sites, unfollowed, 0, readable),
    rules: owners ? covered(owners.length, 0, 0, readable) : unknown,
    folders: owners ? covered(graph.dirs.size, 0, 0, readable) : unknown,
    docs: docs ? covered(links.length, uncertain, docs.links.length - links.length) : unknown,
    history: { state: history.complete ? 'complete' : 'partial', checked: history.commits,
      total: history.complete ? history.commits : null, unresolved: 0, excluded: 0 },
  };
}

/** Larger files stay on the map, but their code is not quoted. */
const QUOTED_FILE = 2 * 1024 * 1024;
const GROUP_BYTES = 4 * 1024 * 1024;

/** Read pinned files in bounded groups. A file that is too large to quote is visited without its text. */
export async function visitFiles(repo: string, files: Iterable<File>, signal: AbortSignal,
  visit: (file: File, text: string | null) => Promise<void> | void) {
  let group: File[] = [];
  let bytes = 0;
  const flush = async () => {
    const texts = new Map<string, string>();
    const blobs = group.map(({ path, mode, blob, size }): BlobEntry => ({ path, mode: mode as BlobEntry['mode'], oid: blob!, size }));
    await readBlobs(repo, blobs, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), (path, data) => { texts.set(path, data.toString('utf8')); });
    for (const file of group) await visit(file, texts.get(file.path)!);
    group = [];
    bytes = 0;
  };
  for (const file of files) {
    if (!file.blob || file.size > QUOTED_FILE) {
      await visit(file, null);
      continue;
    }
    if (group.length && (bytes + file.size > GROUP_BYTES || group.length === 256)) await flush();
    group.push(file);
    bytes += file.size;
  }
  if (group.length) await flush();
}

/** The exact text of a span, or null when the file no longer has it. */
export function cut(lines: readonly string[], span: Span): string | null {
  if (span.startLine < 1 || span.endLine > lines.length) return null;
  const rows = lines.slice(span.startLine - 1, span.endLine);
  rows[rows.length - 1] = rows.at(-1)!.slice(0, span.endColumn - 1);
  rows[0] = rows[0]!.slice(span.startColumn - 1);
  return rows.join('\n');
}

/** One quotation for a map fact. Code that may hold a secret keeps its place but is not copied. */
export function quote(siteId: string, file: File, lines: readonly string[] | null, span: Span, commitSha: string, secrets: readonly string[]): AuditCitation {
  const { startLine, startColumn, endLine, endColumn } = span;
  const base = { id: digestOf('quote', commitSha, siteId), source: 'git' as const,
    path: clip(file.path, 512), commitSha, blob: file.blob, docHash: null, startLine, startColumn, endLine, endColumn };
  const text = lines && cut(lines, span);
  if (!text?.trim()) return { ...base, snippet: '(Not shown: this file is too large to quote.)' };
  if (!safeSource(text, secrets, file.path)) return { ...base, snippet: '(Not shown: this line may contain a password or key.)' };
  // A long statement is quoted up to the preview size, with the end moved to match.
  const [first] = citationParts({ ...base, snippet: text });
  return { ...first!, id: base.id };
}

type Operation = File['operations'] extends Iterable<infer T> ? T : never;
export type Place = { id: string; span: Span; op: Operation | null };
/** Every reference and named operation the scan found in one file. */
export function* placesIn(file: File, graph: Graph): Generator<Place> {
  for (const { siteId, start, end } of file.sites) {
    yield { id: siteId, op: null, span: { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column } };
  }
  for (const op of file.operations) {
    yield { id: graph.operationId(op), op, span: { startLine: op.line, startColumn: op.column, endLine: op.endLine, endColumn: op.endColumn } };
  }
}

/** Which arrows and published concerns each place in the code belongs to. */
export function placeIndex(graph: Graph) {
  const index = new Map<string, { edges: string[]; concerns: string[] }>();
  const at = (id: string) => {
    const known = index.get(id) ?? { edges: [], concerns: [] };
    index.set(id, known);
    return known;
  };
  for (const [edgeId, sites] of graph.sites) for (const site of sites) at(site).edges.push(edgeId);
  for (const { id } of graph.concerns) for (const sites of graph.groups.get(id)!.witnesses.values()) for (const site of sites) at(site).concerns.push(id);
  return index;
}
