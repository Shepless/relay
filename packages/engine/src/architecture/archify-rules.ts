// Pure Stage-1 topology layering, Stable Dependencies rule, drift diffing, and static concern seeding.
import type { ArchifyConcernView, ArchifyDriftSummary, SubsystemOwner } from '@relay-v3/contract';
import type { DuplicateBlockFinding } from './archify-duplicates';

export type LayerId = 'interface' | 'core' | 'data' | 'external' | 'shared';

export interface TopologyNodeInput {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly fanIn: number;
  readonly fanOut: number;
  readonly instability: number;
}

const DATA_HINT = /\b(storage|store|db|database|sqlite|sql|prisma|drizzle|repo|repository|migrations?|cache|redis|blobs?)\b/i;
const UI_HINT = /\b(web|ui|frontend|client|screens?|pages?|components?|views?|browser|app|cli|routes?|http|api)\b/i;
const SHARED_HINT = /\b(contract|contracts|types|shared|schema|schemas|proto|protocol|common|sdk|constants)\b/i;
const EXT_HINT = /\b(external|integrations?|webhooks?|providers?|github|worker|workers|docker|cloud|infra|mcp|network|transport)\b/i;

function layerFromInstability(node: TopologyNodeInput): LayerId {
  if (node.fanIn + node.fanOut === 0) return 'core';
  if (node.fanOut === 0 && node.fanIn >= 2) return 'shared';
  if (node.instability <= 0.15 && node.fanIn >= 3) return 'shared';
  if (node.fanIn === 0 && node.fanOut >= 1) return 'interface';
  if (node.instability >= 0.85 && node.fanOut >= 2) return 'interface';
  return 'core';
}

/**
 * Topology-first layer classification: uses actual dependency flow (`instability` = fanOut/(fanIn+fanOut))
 * so flat/unconventional repos get placed accurately, with path/name keywords only resolving middle tiers or ties.
 */
export function classifyTopologyLayer(node: TopologyNodeInput): LayerId {
  const text = `${node.path} ${node.label}`.replace(/[/_-]+/g, ' ');
  if (SHARED_HINT.test(text)) return 'shared';
  if (DATA_HINT.test(text)) return 'data';
  if (EXT_HINT.test(text) && !UI_HINT.test(text)) return 'external';
  if (UI_HINT.test(text)) return 'interface';
  return layerFromInstability(node);
}

export interface StableDepViolation {
  readonly id: string;
  readonly edgeId: string;
  readonly fromId: string;
  readonly toId: string;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly fromInstability: number;
  readonly toInstability: number;
  readonly evidence: readonly { readonly file: string; readonly line: number; readonly to: string }[];
}

/**
 * Detects Stable Dependencies Principle violations: a heavily depended-on core module
 * (`instability <= 0.25` and `fanIn >= 3`) depending on a volatile leaf module (`instability >= 0.75`).
 */
export function detectStableDependencyViolations(
  nodes: ReadonlyMap<string, { readonly id: string; readonly label: string; readonly fanIn: number; readonly instability: number }>,
  edges: readonly { readonly id: string; readonly from: string; readonly to: string; readonly evidence: readonly { readonly file: string; readonly line: number; readonly to: string }[] }[],
): StableDepViolation[] {
  const out: StableDepViolation[] = [];
  for (const edge of edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) continue;
    if (from.fanIn >= 3 && from.instability <= 0.25 && to.instability >= 0.75) {
      out.push({
        id: `STABLE-${edge.id}`,
        edgeId: edge.id,
        fromId: from.id,
        toId: to.id,
        fromLabel: from.label,
        toLabel: to.label,
        fromInstability: from.instability,
        toInstability: to.instability,
        evidence: edge.evidence,
      });
    }
  }
  return out;
}

export interface SnapshotFingerprint {
  readonly commitSha: string | null;
  readonly edgeIds: readonly string[];
  readonly findingIds: readonly string[];
}

export interface ComputedDrift {
  readonly summary: ArchifyDriftSummary;
  readonly newEdgeIds: ReadonlySet<string>;
  readonly newFindingIds: ReadonlySet<string>;
}

export function computeArchitectureDrift(
  previous: SnapshotFingerprint | null,
  currentEdges: readonly string[],
  currentFindings: readonly string[],
): ComputedDrift | null {
  if (!previous) return null;
  const prevEdges = new Set(previous.edgeIds);
  const prevFindings = new Set(previous.findingIds);
  const currFindings = new Set(currentFindings);
  const newEdgeIds = new Set(currentEdges.filter((id) => !prevEdges.has(id)));
  const newFindingIds = new Set(currentFindings.filter((id) => !prevFindings.has(id)));
  let fixedFindings = 0;
  for (const id of prevFindings) {
    if (!currFindings.has(id)) fixedFindings += 1;
  }
  return {
    summary: {
      baselineCommit: previous.commitSha,
      newEdges: newEdgeIds.size,
      newFindings: newFindingIds.size,
      fixedFindings,
    },
    newEdgeIds,
    newFindingIds,
  };
}

function buildSharedFoundationConcerns(
  boxById: ReadonlyMap<string, { readonly id: string; readonly label: string; readonly path: string }>,
  edges: readonly { readonly from: string; readonly to: string }[],
  coveredBoxIds: ReadonlySet<string>,
): ArchifyConcernView[] {
  const incomingByBox = new Map<string, string[]>();
  for (const e of edges) {
    const list = incomingByBox.get(e.to) ?? [];
    if (!list.includes(e.from)) list.push(e.from);
    incomingByBox.set(e.to, list);
  }
  const out: ArchifyConcernView[] = [];
  for (const [boxId, callers] of incomingByBox.entries()) {
    if (callers.length < 2 || coveredBoxIds.has(boxId)) continue;
    const box = boxById.get(boxId);
    if (!box) continue;
    out.push({
      id: `shared:${boxId}`,
      label: `Shared foundation: ${box.label}`,
      state: 'one_owner',
      summary: `${box.label} (${box.path}) is imported by ${callers.length} other modules.`,
      ownerBoxIds: [boxId],
      participatingBoxIds: [boxId, ...callers],
      bypassEdgeIds: [],
      where: [],
      provenance: 'static',
    });
  }
  return out;
}

/**
 * Seeds Stage-1 cross-cutting concerns from Relay Modules (owners), cross-module duplicate clusters,
 * and heavily shared foundation modules. Stage 2 verifies every concern across all touching modules.
 */
export function buildStaticConcerns(input: {
  readonly owners: readonly SubsystemOwner[];
  readonly boxById: ReadonlyMap<string, { readonly id: string; readonly label: string; readonly path: string }>;
  readonly edges: readonly { readonly id: string; readonly from: string; readonly to: string; readonly boundaryBreak: boolean; readonly evidence: readonly { readonly file: string; readonly line: number }[] }[];
  readonly duplicates: readonly DuplicateBlockFinding[];
  readonly moduleToBox: ReadonlyMap<string, string>;
}): ArchifyConcernView[] {
  const concerns: ArchifyConcernView[] = [];
  const boxes = [...input.boxById.values()];

  for (const owner of input.owners) {
    const ownerBoxes = boxes.filter((b) => owner.paths.some((p) => {
      const clean = p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
      return b.path === clean || b.path.startsWith(`${clean}/`) || clean.startsWith(`${b.path}/`);
    }));
    const ownerBoxIds = ownerBoxes.map((b) => b.id);
    const ownerSet = new Set(ownerBoxIds);
    const bypassEdges = input.edges.filter((e) => e.boundaryBreak && (ownerSet.has(e.to) || ownerSet.has(e.from)));
    const callers = input.edges.filter((e) => ownerSet.has(e.to) && !ownerSet.has(e.from));
    const participants = [...new Set([...ownerBoxIds, ...callers.map((e) => e.from), ...bypassEdges.map((e) => e.from)])];
    const where = bypassEdges.flatMap((e) => e.evidence.slice(0, 2).map((ev) => ({ file: ev.file, line: ev.line }))).slice(0, 8);
    concerns.push({
      id: `owner:${owner.id}`,
      label: owner.job,
      state: bypassEdges.length > 0 ? 'bypassed' : 'one_owner',
      summary: bypassEdges.length > 0
        ? `Owned by ${owner.paths.join(', ')}, with ${bypassEdges.length} boundary bypass${bypassEdges.length === 1 ? '' : 'es'} detected.`
        : `Owned cleanly by ${owner.paths.join(', ')}, used by ${callers.length} module${callers.length === 1 ? '' : 's'}.`,
      ownerBoxIds,
      participatingBoxIds: participants,
      bypassEdgeIds: bypassEdges.map((e) => e.id),
      where,
      provenance: 'static',
    });
  }

  for (const dup of input.duplicates.slice(0, 12)) {
    const leftBox = input.moduleToBox.get(dup.left.moduleId);
    const rightBox = input.moduleToBox.get(dup.right.moduleId);
    const boxIds = [...new Set([leftBox, rightBox].filter((v): v is string => Boolean(v)))];
    const leftName = dup.left.file.split('/').pop() ?? dup.left.file;
    const rightName = dup.right.file.split('/').pop() ?? dup.right.file;
    concerns.push({
      id: `dup:${dup.id}`,
      label: `Duplicated logic (${leftName} & ${rightName})`,
      state: 'split',
      summary: `${dup.lines} matching lines appear in both ${dup.left.file}:${dup.left.line} and ${dup.right.file}:${dup.right.line}.`,
      ownerBoxIds: [],
      participatingBoxIds: boxIds,
      bypassEdgeIds: [],
      where: [
        { file: dup.left.file, line: dup.left.line, endLine: dup.left.endLine },
        { file: dup.right.file, line: dup.right.line, endLine: dup.right.endLine },
      ],
      provenance: 'static',
    });
  }

  const covered = new Set(concerns.flatMap((c) => c.ownerBoxIds));
  return [...concerns, ...buildSharedFoundationConcerns(input.boxById, input.edges, covered)];
}
