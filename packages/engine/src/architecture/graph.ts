import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { AUDIT_PAGE_LIMITS, type AuditConcern, type AuditEdge, type AuditLayer, type AuditLayout, type AuditModule } from '@relay-v3/contract';
import { isTestOrFixturePath, ownsPath } from '../guardrails/paths';
import { isTestPath } from './polyglot';
import { ancestors } from './workspace-discovery';
import type { scanInventory } from './inventory';

type Inventory = Awaited<ReturnType<typeof scanInventory>>;
type File = Inventory['files'] extends Map<string, infer T> ? T : never;
type Operation = File['operations'][number];
type Direction = 'in' | 'out';
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const byId = (a: { id: string }, b: { id: string }) => compare(a.id, b.id);
function id(...fields: string[]) {
  const hash = createHash('sha256').update('map-v1');
  for (const field of fields) hash.update(String(Buffer.byteLength(field)) + ':').update(field);
  return hash.digest('hex');
}
const ownerId = (key: string) => id('owner', key);

function page<T>(items: readonly T[], cursor: string | null = null, limit: number = AUDIT_PAGE_LIMITS.default) {
  const start = Number(cursor);
  if (!Number.isSafeInteger(start) || start < 0 || start > items.length ||
      !Number.isInteger(limit) || limit < 1 || limit > AUDIT_PAGE_LIMITS.max) throw new RangeError('Invalid map page');
  return { items: items.slice(start, start + limit), total: items.length,
    nextCursor: start + limit < items.length ? String(start + limit) : null };
}

function overlay(boundaryBreakCount = 0, pureViolationCount = 0) {
  return { issueCount: 0, issueIds: page<string>([]), boundaryBreakCount, pureViolationCount };
}

function moduleRow(key: string, kind: AuditModule['kind'], label: string, parentId: string | null, paths: readonly string[]) {
  return {
    id: key, kind, label: [...label].slice(0, 160).join(''), parentId, paths: page(paths),
    role: kind === 'owner' ? label : 'Groups files under ' + (paths[0] ?? label),
    roleSource: kind === 'owner' ? 'job' as const : 'path' as const, order: 0,
    layerId: 'unknown' as AuditLayer['id'], ownerIds: page<string>([]), childCount: 0, fileCount: 0,
    overlap: false, missingPath: false, uncovered: false, overlay: overlay(),
    coverage: { knownSyntax: 0, generic: 0, unread: 0, unresolved: 0 },
  };
}
type Node = ReturnType<typeof moduleRow>;

function active(file: File) {
  if (isTestOrFixturePath(file.path) || isTestPath(file.path)) return false;
  if (file.syntax === 'generic' && /\.(?:mdx?|txt|rst|jsonc?|ya?ml|html?)$/i.test(file.path)) return false;
  return file.declaration || file.sites.length > 0 || file.operations.length > 0;
}

const interfacePath = /(?:^|\/)(?:ui|views?|screens?|pages?|routes?|app|entrypoints?|components?)(?:\/|$)|(?:^|\/)(?:app|main|entry|index|bootstrap)\.[^/]+$/i;
function directIO(op: Operation) {
  return op.verified && (op.hits.some(h => h.pure.length || (op.operation === 'call' && h.outside.length))
    || /^(?:fetch|XMLHttpRequest|new XMLHttpRequest|(?:axios|https?|requests|httpx)\.(?:get|post|request|put|delete))$/i.test(op.name));
}

function sharedExports(files: Map<string, File>) {
  const shared = new Set<string>();
  for (const file of files.values()) {
    if (!active(file) || interfacePath.test(file.path)) continue;
    for (const site of file.sites) {
      if (site.targetPath && posix.dirname(site.targetPath) !== posix.dirname(file.path)) shared.add(site.targetPath);
    }
  }
  return shared;
}

function consumers(files: Map<string, File>) {
  const shared = sharedExports(files);
  const clean = new Set<string>();
  const blocked = new Set<string>();
  for (const file of files.values()) {
    if (!active(file)) continue;
    const dir = posix.dirname(file.path);
    if (file.operations.some(directIO) || (file.exported && shared.has(file.path))) blocked.add(dir);
    else if (interfacePath.test(file.path) && file.sites.some(s => s.resolution === 'resolved' || s.resolution === 'external')) clean.add(dir);
    else if (!interfacePath.test(file.path) && file.exported) blocked.add(dir);
  }
  for (const dir of blocked) clean.delete(dir);
  return clean;
}

function addOwners(input: Inventory, nodes: Map<string, Node>, dirs: Map<string, Node>) {
  for (const owner of input.owners ?? []) {
    const node = moduleRow(ownerId(owner.id), 'owner', owner.job, null, owner.paths);
    node.ownerIds = page([owner.id]);
    node.missingPath = owner.paths.some(p => p.endsWith('/') ? !dirs.has(p.slice(0, -1)) : !input.files.has(p));
    nodes.set(node.id, node);
  }
}

function directoryKind(input: Inventory, dir: string) {
  if (dir === '.') return 'root';
  if (input.parts.get(dir)?.packageName || ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml'].some(name =>
    input.files.has(dir + '/' + name))) return 'package';
  return 'folder';
}

function structure(input: Inventory) {
  const nodes = new Map<string, Node>();
  const dirs = new Map<string, Node>();
  const clean = consumers(input.files);
  const names = new Set<string>();
  for (const path of input.files.keys()) {
    for (const dir of ancestors(posix.dirname(path))) if (dir) names.add(dir);
  }
  for (const dir of [...names].sort()) {
    const part = input.parts.get(dir);
    const kind = directoryKind(input, dir);
    const parent = posix.dirname(dir);
    const node = moduleRow(id(kind, dir), kind, part?.name ?? posix.basename(dir), parent === '.' ? null : dirs.get(parent)!.id, [dir]);
    if (clean.has(dir)) node.layerId = 'interface';
    nodes.set(node.id, node);
    dirs.set(dir, node);
  }
  addOwners(input, nodes, dirs);
  return { dirs, nodes, clean };
}

function count(node: Node, file: File) {
  node.fileCount++;
  if (file.syntax === 'known') node.coverage.knownSyntax++;
  else if (file.syntax === 'generic') node.coverage.generic++;
  else node.coverage.unread++;
  for (const site of file.sites) {
    if (site.resolution !== 'resolved' && site.resolution !== 'external') node.coverage.unresolved++;
  }
}

function addResiduals(nodes: Map<string, Node>, dirs: Map<string, Node>, homes: Map<string, Node>,
  residuals: Map<string, string[]>, links: Map<string, Set<string>>) {
  for (const [dir, paths] of residuals) {
    const folder = dirs.get(dir)!;
    const node = links.get(folder.id)!.size
      ? moduleRow(id('residual', dir), 'folder', folder.label + ' (uncovered)', folder.id, paths.sort()) : folder;
    node.uncovered = true;
    nodes.set(node.id, node);
    for (const path of paths) homes.set(path, node);
  }
}

// Propagate membership, never file counts, through structural ancestors.
function propagateOwners(dirs: Map<string, Node>, links: Map<string, Set<string>>) {
  for (const node of [...dirs.values()].reverse()) {
    const ids = links.get(node.id);
    if (!ids) continue;
    node.ownerIds = page([...ids].sort());
    if (!node.parentId) continue;
    const parent = links.get(node.parentId) ?? new Set<string>();
    for (const key of ids) parent.add(key);
    links.set(node.parentId, parent);
  }
}

function assign(input: Inventory) {
  const { dirs, nodes, clean } = structure(input);
  const homes = new Map<string, Node>();
  const eligible = (file: File, dir: string) => input.owners && !clean.has(dir) && active(file);
  const membership = new Map<string, string[]>();
  const residuals = new Map<string, string[]>();
  const links = new Map<string, Set<string>>();
  for (const file of input.files.values()) {
    const dir = posix.dirname(file.path);
    const folder = dirs.get(dir)!;
    const owners = (input.owners ?? []).filter(o => ownsPath(o, file.path)).map(o => o.id).sort();
    membership.set(file.path, owners);
    const ids = links.get(folder.id) ?? new Set<string>();
    for (const key of owners) ids.add(key);
    links.set(folder.id, ids);
    if (owners.length > 1) folder.overlap = true;
    homes.set(file.path, owners.length === 1 ? nodes.get(ownerId(owners[0]!))! : folder);
    if (!owners.length && eligible(file, dir)) {
      const paths = residuals.get(dir) ?? [];
      paths.push(file.path);
      residuals.set(dir, paths);
    }
  }
  addResiduals(nodes, dirs, homes, residuals, links);
  propagateOwners(dirs, links);
  for (const file of input.files.values()) count(homes.get(file.path)!, file);
  return { dirs, nodes, homes, membership, residuals, links };
}

type Assignment = ReturnType<typeof assign>;
const labels = { import: 'Imports', use: 'Uses', include: 'Includes', package: 'References package', type: 'Imports type' };
function relation(path: string, site: File['sites'][number]): keyof typeof labels {
  if (site.typeOnly) return 'type';
  if (site.targetRoot) return 'package';
  if (/\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx)$/.test(path)) return 'include';
  return /\.(?:rs|cs|php)$/.test(path) ? 'use' : 'import';
}

function edgeTable() {
  const edges = new Map<string, AuditEdge>();
  const sites = new Map<string, Set<string>>();
  function add(from: Node, to: Node, kind: AuditEdge['kind'], label: string, site: string,
    ruleId: string | null = null, actualTargetId: string | null = null) {
    const key = id('edge', from.id, to.id, kind, ruleId ?? '', actualTargetId ?? '');
    const evidence = sites.get(key) ?? new Set<string>();
    if (evidence.has(site)) return key;
    evidence.add(site);
    sites.set(key, evidence);
    const bypass = Number(kind === 'bypass');
    const pure = Number(kind === 'pure');
    edges.set(key, { id: key, fromId: from.id, toId: to.id, kind, label, siteCount: evidence.size,
      memberCount: 0, ruleId, actualTargetId, overlay: overlay(bypass * evidence.size, pure * evidence.size) });
    for (const node of new Set([from, to])) {
      node.overlay.boundaryBreakCount += bypass;
      node.overlay.pureViolationCount += pure;
    }
    return key;
  }
  return { add, edges, sites };
}

type Group = { label: string; owners: Set<string>; modules: Set<string>; edges: Set<string> };
function concernsIndex(input: Inventory) {
  const groups = new Map<string, Group>();
  function group(key: string, label: string): Group {
    const existing = groups.get(key);
    if (existing) return existing;
    const value: Group = { label, owners: new Set(), modules: new Set(), edges: new Set() };
    groups.set(key, value);
    return value;
  }
  for (const owner of input.owners ?? []) {
    const key = ownerId(owner.id);
    const job = group(key, owner.job);
    job.owners.add(key);
    job.modules.add(key);
  }
  return { group, groups };
}

function forbidden(nodes: Map<string, Node>, name: string) {
  const key = id('operation', name);
  const node = nodes.get(key) ?? moduleRow(key, 'external', name, null, []);
  node.layerId = 'external';
  node.role = 'Forbidden operation';
  nodes.set(key, node);
  return node;
}

function sharedOperation(op: Operation, file: File) {
  return op.verified && op.operation === 'call' && /\.|::/.test(op.name) && !op.hits.length && !isTestOrFixturePath(file.path);
}

function dependencies(input: Inventory, assignment: Assignment) {
  const { homes, nodes, dirs } = assignment;
  const { edges, sites, add } = edgeTable();
  const { group, groups } = concernsIndex(input);
  function references(file: File, from: Node, imports: Map<string, Node>) {
    for (const site of file.sites) {
      const to = site.targetRoot ? dirs.get(site.targetRoot) : homes.get(site.targetPath ?? '');
      if (!to || site.resolution !== 'resolved') continue;
      imports.set(site.literal, to);
      const kind = relation(file.path, site);
      const key = add(from, to, kind, labels[kind], site.siteId);
      if (isTestOrFixturePath(file.path)) continue;
      const surface = group(to.kind === 'owner' ? to.id : id('surface', to.id), to.label);
      surface.modules.add(from.id);
      surface.edges.add(key);
      if (to.kind === 'owner') surface.owners.add(to.id);
    }
  }
  function rules(op: Operation, span: string, from: Node, actual?: Node) {
    for (const hit of op.hits) {
      for (const key of hit.outside) {
        const owner = nodes.get(ownerId(key))!;
        const job = groups.get(owner.id)!;
        job.modules.add(from.id);
        if (op.verified && op.operation === 'call') {
          job.edges.add(add(from, owner, 'bypass', 'Skips ' + owner.label, span, owner.id, actual?.id ?? null));
        }
      }
      for (const key of hit.pure) {
        const job = groups.get(ownerId(key))!;
        job.modules.add(from.id);
        if (op.verified) job.edges.add(add(from, actual ?? forbidden(nodes, op.name), 'pure', 'Wrong layer',
          span, ownerId(key), actual?.id ?? null));
      }
    }
  }
  for (const file of input.files.values()) {
    const from = homes.get(file.path)!;
    const imports = new Map<string, Node>();
    references(file, from, imports);
    for (const op of file.operations) {
      const span = id('span', file.path, String(op.start), String(op.end));
      const actual = op.verified && op.targetLiteral ? imports.get(op.targetLiteral) : undefined;
      if (actual && op.operation === 'call') add(from, actual, 'call', 'Calls', span);
      if (sharedOperation(op, file)) {
        group(id('operation', op.name), op.name).modules.add(from.id);
      }
      rules(op, span, from, actual);
    }
  }
  return { edges, sites, groups };
}

type Proof = { verifiedConflictIssueId?: string; compared: boolean; implementationIds: readonly string[] };
function concernState(group: Group, configured: boolean, proof?: Proof): AuditConcern['state'] {
  if (!configured) return 'unknown';
  const implementations = new Set(proof?.implementationIds.filter(k => group.modules.has(k)));
  if (proof?.verifiedConflictIssueId && implementations.size >= 2) return 'split';
  if (!group.owners.size) return 'unowned';
  if (proof?.compared && group.owners.size === 1 && implementations.size === 1 &&
      implementations.has([...group.owners][0]!)) return 'single';
  return 'unknown';
}

const explanations = {
  single: 'One owner implements this in the checked code.',
  split: 'A verified issue shows conflicting implementations.',
  unowned: 'No approved job covers this operation.',
  unknown: 'Needs review.',
};

function concernRows(groups: Map<string, Group>, configured: boolean, proofs: ReadonlyMap<string, Proof>, edges: Map<string, AuditEdge>) {
  const rows: AuditConcern[] = [];
  for (const [key, group] of groups) {
    if (!group.owners.size && group.modules.size < 2) continue;
    const proof = proofs.get(key);
    const state = concernState(group, configured, proof);
    const counts = overlay();
    for (const edge of group.edges) {
      counts.boundaryBreakCount += edges.get(edge)!.overlay.boundaryBreakCount ?? 0;
      counts.pureViolationCount += edges.get(edge)!.overlay.pureViolationCount ?? 0;
    }
    const label = [...group.label].slice(0, 160).join('');
    rows.push({ id: key, label, responsibility: label, state, explanation: explanations[state],
      ownerModuleIds: page([...group.owners].sort()), moduleIds: page([...group.modules].sort()),
      edgeIds: page([...group.edges].sort()), totalModules: group.modules.size,
      checkedModules: proof?.compared ? group.modules.size : 0, overlay: state === 'split'
        ? { ...counts, issueCount: 1, issueIds: page([proof!.verifiedConflictIssueId!]) } : counts });
  }
  return rows.sort(byId);
}

const layerNames = [
  ['interface', 'UI / Interface'], ['core', 'Logic / Core'], ['data', 'Storage / Data'],
  ['external', 'Infrastructure / External'], ['unknown', 'Unclassified'],
] as const;

function projection(nodes: Map<string, Node>, scopeId: string | null) {
  const result = new Map<string, string>();
  for (const node of nodes.values()) {
    let current = node;
    while (current.parentId !== scopeId && current.parentId) current = nodes.get(current.parentId)!;
    if (current.parentId === scopeId) result.set(node.id, current.id);
  }
  return result;
}

function bundleKey(fromId: string, toId: string, edge: AuditEdge) {
  return id('bundle', fromId, toId, edge.kind, edge.ruleId ?? '', edge.actualTargetId ?? '');
}

function bundleEdges(edges: AuditEdge[], projected: Map<string, string>) {
  const bundles = new Map<string, AuditEdge>();
  const members = new Map<string, string[]>();
  for (const edge of edges) {
    const from = projected.get(edge.fromId);
    const to = projected.get(edge.toId);
    if (!from && !to) continue;
    const fromId = from ?? edge.fromId;
    const toId = to ?? edge.toId;
    const key = bundleKey(fromId, toId, edge);
    const existing = bundles.get(key);
    const ids = members.get(key) ?? [];
    ids.push(edge.id);
    members.set(key, ids);
    const sites = (existing?.siteCount ?? 0) + edge.siteCount;
    bundles.set(key, { ...edge, id: key, fromId, toId, siteCount: sites, kind: 'bundle', memberCount: ids.length,
      overlay: overlay(edge.kind === 'bypass' ? sites : 0, edge.kind === 'pure' ? sites : 0) });
  }
  const priority = (e: AuditEdge) => e.overlay.boundaryBreakCount ? 0 : e.overlay.pureViolationCount ? 1 : 2;
  return { members, bundles: [...bundles.values()].sort((a, b) => priority(a) - priority(b) || byId(a, b)) };
}

type Incident = { edges: AuditEdge[]; boundaryBreakCount: number; pureViolationCount: number };
function incidentIndex(edges: AuditEdge[]) {
  const index = new Map<string, Incident>();
  for (const edge of edges) {
    for (const key of [edge.fromId + 'out', edge.toId + 'in']) {
      const group = index.get(key) ?? { edges: [], boundaryBreakCount: 0, pureViolationCount: 0 };
      group.edges.push(edge);
      group.boundaryBreakCount += edge.overlay.boundaryBreakCount ?? 0;
      group.pureViolationCount += edge.overlay.pureViolationCount ?? 0;
      index.set(key, group);
    }
  }
  return index;
}

function portsOf(nodes: Node[], incident: Map<string, Incident>, drawn: AuditEdge[]) {
  const visible = incidentIndex(drawn);
  const ports = [];
  for (const { id: atId } of nodes) {
    for (const direction of ['in', 'out'] as const) {
      const key = atId + direction;
      const all = incident.get(key);
      const drawnCount = visible.get(key)?.edges.length ?? 0;
      if (!all || drawnCount === all.edges.length) continue;
      ports.push({ atId, direction, edgeCount: all.edges.length, drawnCount,
        boundaryBreakCount: all.boundaryBreakCount, pureViolationCount: all.pureViolationCount });
    }
  }
  return ports;
}

type Unit = AuditEdge | Node;
function drawingUnits(edges: AuditEdge[], children: Node[]) {
  const overview: Unit[] = [];
  const focus = new Map<string, { units: Unit[]; endpoints: Set<string> }>();
  for (const edge of edges) {
    for (const key of new Set([edge.fromId, edge.toId])) {
      const set = focus.get(key) ?? { units: [], endpoints: new Set<string>() };
      set.units.push(edge);
      set.endpoints.add(edge.fromId).add(edge.toId);
      focus.set(key, set);
    }
  }
  // Visit each direct child once. A dense cluster can have many more
  // connections than boxes. Its remaining arrows are reachable via the ports.
  const drawn = new Set<string>();
  const represented = new Set<string>();
  for (const node of children) {
    const adjacent = focus.get(node.id);
    if (!adjacent) {
      overview.push(node);
      focus.set(node.id, { units: [node], endpoints: new Set([node.id]) });
      continue;
    }
    const edge = adjacent.units.find(unit => !drawn.has(unit.id));
    if (edge && 'fromId' in edge) {
      drawn.add(edge.id);
      represented.add(edge.fromId).add(edge.toId);
      overview.push(edge);
    } else if (!represented.has(node.id)) overview.push(node);
  }
  return (key: string | null) => {
    if (!key) return { units: overview, nodeTotal: focus.size, edgeTotal: edges.length };
    const selected = focus.get(key);
    if (!selected) throw new RangeError('Module is outside this map');
    return { units: selected.units, nodeTotal: selected.endpoints.size,
      edgeTotal: 'fromId' in selected.units[0]! ? selected.units.length : 0 };
  };
}

function drawing(assignment: Assignment, edges: AuditEdge[], scopeId: string | null) {
  const { nodes, links } = assignment;
  const projected = projection(nodes, scopeId);
  if (scopeId) {
    for (const key of links.get(scopeId) ?? []) projected.set(ownerId(key), ownerId(key));
  }
  const { members, bundles } = bundleEdges(edges, projected);
  const incident = incidentIndex(bundles);
  const children = [...new Set(projected.values())].map(key => nodes.get(key)!).sort((a, b) => a.order - b.order);
  const unitsOf = drawingUnits(bundles, children);
  const layers = layerNames.map(([id, label], order) => ({
    id, label, order, moduleCount: children.filter(n => n.layerId === id).length,
  }));
  function slice(focusId: string | null, cursor: string | null, limit: number): AuditLayout {
    const { units, nodeTotal, edgeTotal } = unitsOf(focusId);
    const selected = page(units, cursor, limit);
    const visible = new Set<string>();
    const drawn: AuditEdge[] = [];
    for (const unit of selected.items) {
      if ('fromId' in unit) {
        drawn.push(unit);
        visible.add(unit.fromId).add(unit.toId);
      } else visible.add(unit.id);
    }
    const rows = [...visible].map(key => nodes.get(key)!).sort((a, b) => a.order - b.order);
    return { scopeId, focusId, layers, nodes: rows, edges: drawn, ports: portsOf(rows, incident, drawn),
      nodeTotal, edgeTotal, nextCursor: selected.nextCursor };
  }
  // Leave room for the snapshot header. Defer complete units, including both
  // endpoints, so the next cursor and port counts always describe the same page.
  function map(focusId: string | null, cursor: string | null = null, limit?: number) {
    const budget = ((limit === undefined ? 16 : 64) - 4) * 1024;
    let size = limit ?? AUDIT_PAGE_LIMITS.default;
    let layout = slice(focusId, cursor, size);
    while (layout.nodes.length && Buffer.byteLength(JSON.stringify(layout)) > budget) {
      if (size === 1) throw new RangeError('Map connection exceeds the page size');
      size = Math.ceil(size / 2);
      layout = slice(focusId, cursor, size);
    }
    return layout;
  }
  return { map, members, incident };
}

export function buildGraph(input: Inventory, proofs: ReadonlyMap<string, Proof> = new Map()) {
  const assignment = assign(input);
  const { nodes, residuals } = assignment;
  const { edges, sites, groups } = dependencies(input, assignment);
  const direct = [...edges.values()].sort(byId);
  const modules = [...nodes.values()].sort((a, b) => compare(a.label, b.label) || byId(a, b));
  for (const [order, node] of modules.entries()) {
    node.order = order;
    if (node.parentId) nodes.get(node.parentId)!.childCount++;
  }
  const concerns = concernRows(groups, input.owners !== null, proofs, edges);
  let current: ReturnType<typeof drawing> | undefined;
  let scope: string | null;
  function view(scopeId: string | null) {
    if (!current || scope !== scopeId) {
      scope = scopeId;
      current = drawing(assignment, direct, scope);
    }
    return current;
  }
  const assessed = input.owners !== null && !input.gaps.length;
  const countKind = (kind: AuditEdge['kind']) => assessed
    ? direct.reduce((sum, e) => sum + (e.kind === kind ? e.siteCount : 0), 0) : null;
  return {
    modules, edges: direct, concerns, sites, groups, ...assignment,
    uncoveredFolders: assessed ? residuals.size : null,
    boundaryBreaks: countKind('bypass'), pureViolationCount: countKind('pure'),
    map: (scopeId: string | null, focusId: string | null, cursor?: string | null, limit?: number) =>
      view(scopeId).map(focusId, cursor, limit),
    incident: (scopeId: string | null, atId: string, direction: Direction, cursor?: string | null, limit?: number) =>
      page(view(scopeId).incident.get(atId + direction)?.edges ?? [], cursor, limit),
    members: (scopeId: string | null, bundleId: string, cursor?: string | null, limit?: number) =>
      page(view(scopeId).members.get(bundleId) ?? [], cursor, limit),
  };
}
