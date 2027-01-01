// Pure IR types, fast fallback layout, and deterministic sequence/workflow layout compilers (zero vendor imports).
import type { ArchifyEnclosure, ExplainerDiagram } from '@relay-v3/contract';

export type ArchifyComponentKind = 'frontend' | 'backend' | 'database' | 'cloud' | 'security' | 'messagebus' | 'external';

export interface ArchifyIrComponent {
  readonly id: string;
  readonly type: ArchifyComponentKind;
  readonly label: string;
  readonly sublabel?: string;
  readonly tag?: string;
  readonly size?: readonly [number, number];
}

export interface ArchifyIrBoundary {
  readonly id: string;
  readonly label: string;
  readonly kind?: string;
  readonly wraps: readonly string[];
}

export interface ArchifyIrConnection {
  readonly id?: string;
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly variant?: 'default' | 'emphasis' | 'dashed';
}

export interface ArchifyIrDocument {
  readonly schema_version: 2;
  readonly meta: { readonly title: string; readonly locale: 'en' };
  readonly layout: { readonly mode: 'auto' };
  readonly components: readonly ArchifyIrComponent[];
  readonly boundaries?: readonly ArchifyIrBoundary[];
  readonly connections: readonly ArchifyIrConnection[];
}

export interface CompiledBox {
  readonly id: string;
  readonly kind: ArchifyComponentKind;
  readonly label: string;
  readonly sublabel: string | null;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CompiledEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string | null;
  readonly variant: string;
  readonly points: readonly (readonly [number, number])[];
  readonly labelRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly anchor: readonly [number, number];
  } | null;
}

export interface CompiledArchitectureLayout {
  readonly viewBox: readonly [number, number];
  readonly boxes: readonly CompiledBox[];
  readonly enclosures: readonly ArchifyEnclosure[];
  readonly edges: readonly CompiledEdge[];
}

/** Deterministic O(N) grid layout fallback when the off-thread layout compiler is unavailable or bypassed in tests. */
export function fallbackArchitectureLayout(ir: ArchifyIrDocument): CompiledArchitectureLayout {
  if (!ir.components.length) {
    return { viewBox: [640, 320], boxes: [], enclosures: [], edges: [] };
  }
  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(ir.components.length))));
  const boxW = 196;
  const boxH = 68;
  const gapX = 56;
  const gapY = 54;
  const pad = 36;
  const boxes: CompiledBox[] = ir.components.map((c, idx) => ({
    id: c.id,
    kind: c.type,
    label: c.label,
    sublabel: c.sublabel ?? null,
    x: pad + (idx % cols) * (boxW + gapX),
    y: pad + Math.floor(idx / cols) * (boxH + gapY),
    width: boxW,
    height: boxH,
  }));
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const edges: CompiledEdge[] = ir.connections.flatMap((c, i) => {
    const a = byId.get(c.from);
    const b = byId.get(c.to);
    if (!a || !b) return [];
    return [{
      id: c.id ?? `${c.from}->${c.to}#${i}`,
      from: c.from,
      to: c.to,
      label: c.label ?? null,
      variant: c.variant ?? 'default',
      points: [[a.x + a.width / 2, a.y + a.height], [b.x + b.width / 2, b.y]] as const,
      labelRect: null,
    }];
  });
  const rows = Math.max(1, Math.ceil(ir.components.length / cols));
  return {
    viewBox: [pad * 2 + cols * boxW + (cols - 1) * gapX, pad * 2 + rows * boxH + (rows - 1) * gapY],
    boxes,
    enclosures: [],
    edges,
  };
}

export interface SequenceParticipantInput {
  readonly id: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly kind?: string;
}

export interface SequenceMessageInput {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly kind?: 'sync' | 'return' | 'async' | 'self';
}

/** Pure, deterministic sequence diagram geometry compiler for interactive Q&A explainers. */
export function compileSequenceLayout(
  participantsInput: readonly SequenceParticipantInput[],
  messagesInput: readonly SequenceMessageInput[],
): Extract<ExplainerDiagram, { kind: 'sequence' }> {
  const boxW = 152;
  const boxH = 50;
  const gapX = 52;
  const padX = 28;
  const topY = 24;
  const rowStart = topY + boxH + 40;
  const rowStep = 56;
  const lifelineBottom = rowStart + Math.max(1, messagesInput.length) * rowStep + 24;

  const participants = participantsInput.map((p, idx) => {
    const x = padX + idx * (boxW + gapX);
    const lifelineX = x + boxW / 2;
    return {
      id: p.id,
      label: p.label,
      ...(p.sublabel ? { sublabel: p.sublabel } : {}),
      kind: p.kind ?? 'backend',
      x,
      y: topY,
      width: boxW,
      height: boxH,
      lifelineX,
      lifelineTop: topY + boxH,
      lifelineBottom,
    };
  });

  const lifelineById = new Map(participants.map((p) => [p.id, p.lifelineX]));
  const messages = messagesInput.flatMap((m, idx) => {
    const fromX = lifelineById.get(m.from);
    const toX = lifelineById.get(m.to);
    if (fromX === undefined || toX === undefined) return [];
    const kind = m.from === m.to ? 'self' : (m.kind ?? 'sync');
    return [{ id: m.id, from: m.from, to: m.to, label: m.label, y: rowStart + idx * rowStep, fromX, toX, kind }];
  });

  const width = Math.max(420, padX * 2 + participants.length * boxW + Math.max(0, participants.length - 1) * gapX);
  return { kind: 'sequence', viewBox: [width, lifelineBottom + 24], participants, messages };
}

export interface WorkflowLaneInput {
  readonly id: string;
  readonly label: string;
}

export interface WorkflowNodeInput {
  readonly id: string;
  readonly lane: string;
  readonly col: number;
  readonly label: string;
  readonly sublabel?: string;
  readonly kind?: string;
}

export interface WorkflowEdgeInput {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly variant?: 'default' | 'emphasis' | 'dashed' | 'warning' | 'destructive';
}

/** Pure swimlane workflow geometry compiler with orthogonal routed connectors. */
export function compileWorkflowLayout(
  lanesInput: readonly WorkflowLaneInput[],
  nodesInput: readonly WorkflowNodeInput[],
  edgesInput: readonly WorkflowEdgeInput[],
): Extract<ExplainerDiagram, { kind: 'workflow' }> {
  const laneLabelW = 112;
  const nodeW = 164;
  const nodeH = 56;
  const colGap = 54;
  const laneH = 104;
  const pad = 20;

  const lanes = lanesInput.map((lane, idx) => ({
    id: lane.id,
    label: lane.label,
    y: pad + idx * laneH,
    height: laneH,
  }));
  const laneIndex = new Map(lanes.map((l, idx) => [l.id, idx]));

  const nodes = nodesInput.map((n) => {
    const row = laneIndex.get(n.lane) ?? 0;
    const x = pad + laneLabelW + 18 + n.col * (nodeW + colGap);
    const y = pad + row * laneH + (laneH - nodeH) / 2;
    return {
      id: n.id,
      label: n.label,
      ...(n.sublabel ? { sublabel: n.sublabel } : {}),
      kind: n.kind ?? 'step',
      x,
      y,
      width: nodeW,
      height: nodeH,
      lane: n.lane,
    };
  });

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = edgesInput.flatMap((e) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return [];
    const points = routeOrthogonal(a, b);
    return [{
      id: e.id,
      from: e.from,
      to: e.to,
      ...(e.label ? { label: e.label } : {}),
      ...(e.variant ? { variant: e.variant } : {}),
      points,
    }];
  });

  const maxCol = nodesInput.reduce((m, n) => Math.max(m, n.col), 0);
  const width = Math.max(520, pad * 2 + laneLabelW + 36 + (maxCol + 1) * nodeW + maxCol * colGap);
  const height = Math.max(200, pad * 2 + lanes.length * laneH);
  return { kind: 'workflow', viewBox: [width, height], lanes, nodes, edges };
}

function routeOrthogonal(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): readonly (readonly [number, number])[] {
  const sameRow = Math.abs(a.y - b.y) < 4;
  if (sameRow && b.x >= a.x) {
    return [[a.x + a.width, a.y + a.height / 2], [b.x, b.y + b.height / 2]];
  }
  const startX = a.x + a.width;
  const startY = a.y + a.height / 2;
  const endX = b.x;
  const endY = b.y + b.height / 2;
  if (endX >= startX + 12) {
    const midX = (startX + endX) / 2;
    return [[startX, startY], [midX, startY], [midX, endY], [endX, endY]];
  }
  const dropY = a.y < b.y ? a.y + a.height + 16 : a.y - 16;
  return [[a.x + a.width / 2, a.y < b.y ? a.y + a.height : a.y], [a.x + a.width / 2, dropY], [b.x + b.width / 2, dropY], [b.x + b.width / 2, a.y < b.y ? b.y : b.y + b.height]];
}
