// Worker-only headless wrapper over Archify's architecture geometry compiler (kept out of relay-engine.mjs).
import type { ArchifyEnclosure } from '@relay-v3/contract';
import { compileArchitecture as rawCompileArchitecture } from 'archify-repository/archify/renderers/architecture/architecture-compiler.mjs';
import {
  fallbackArchitectureLayout,
  type ArchifyComponentKind,
  type ArchifyIrDocument,
  type CompiledArchitectureLayout,
  type CompiledBox,
  type CompiledEdge,
} from './archify-compile';

interface RawReportNode {
  id: string;
  kind?: string;
  label: string;
  sublabel?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface RawReportGroup {
  id: string;
  kind?: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  member_ids?: string[];
  title_rect?: { x: number; y: number; width: number; height: number };
}

interface RawReportEdge {
  id: string;
  from: string;
  to: string;
  variant?: string;
  label?: string;
  points?: [number, number][];
  label_rect?: { x: number; y: number; width: number; height: number; anchor: [number, number] };
}

interface RawLayoutReport {
  viewBox?: [number, number];
  nodes?: RawReportNode[];
  groups?: RawReportGroup[];
  edges?: RawReportEdge[];
}

const VALID_KINDS = new Set<ArchifyComponentKind>(['frontend', 'backend', 'database', 'cloud', 'security', 'messagebus', 'external']);

function toKind(kind?: string): ArchifyComponentKind {
  return VALID_KINDS.has(kind as ArchifyComponentKind) ? (kind as ArchifyComponentKind) : 'backend';
}

function normalizeReport(report: RawLayoutReport, viewBoxRaw: readonly [number, number]): CompiledArchitectureLayout {
  const nodes = (report.nodes ?? []).map((n): CompiledBox => ({
    id: n.id,
    kind: toKind(n.kind),
    label: n.label,
    sublabel: n.sublabel ?? null,
    x: n.x,
    y: n.y,
    width: n.width,
    height: n.height,
  }));
  const enclosures = (report.groups ?? []).map((g): ArchifyEnclosure => ({
    id: g.id,
    label: g.label,
    kind: g.kind ?? 'region',
    x: g.x,
    y: g.y,
    width: g.width,
    height: g.height,
    memberIds: g.member_ids ?? [],
    ...(g.title_rect ? { titleRect: g.title_rect } : {}),
  }));
  const edges = (report.edges ?? []).map((e): CompiledEdge => ({
    id: e.id,
    from: e.from,
    to: e.to,
    label: e.label ?? null,
    variant: e.variant ?? 'default',
    points: (e.points ?? []).map(([x, y]) => [x, y] as const),
    labelRect: e.label_rect
      ? {
          x: e.label_rect.x,
          y: e.label_rect.y,
          width: e.label_rect.width,
          height: e.label_rect.height,
          anchor: [e.label_rect.anchor[0], e.label_rect.anchor[1]] as const,
        }
      : null,
  }));
  return { viewBox: viewBoxRaw, boxes: nodes, enclosures, edges };
}

/** Compiles an architecture IR into exact non-overlapping SVG coordinates (runs inside the scan worker). */
export function compileArchitectureIr(ir: ArchifyIrDocument): CompiledArchitectureLayout {
  if (!ir.components.length) {
    return { viewBox: [640, 320], boxes: [], enclosures: [], edges: [] };
  }
  try {
    const compiled = rawCompileArchitecture(ir, { discoverFixes: false, alternateAxis: ir.components.length >= 6 });
    const report = compiled.buildLayoutReport({ format: 'v2' }) as RawLayoutReport;
    const vb = compiled.composition?.viewBox ?? report.viewBox ?? [800, 420];
    const width = Number.isFinite(vb[0]) && vb[0] > 0 ? vb[0] : 800;
    const height = Number.isFinite(vb[1]) && vb[1] > 0 ? vb[1] : 420;
    return normalizeReport(report, [Math.ceil(width), Math.ceil(height)]);
  } catch {
    return fallbackArchitectureLayout(ir);
  }
}
