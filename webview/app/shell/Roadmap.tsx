import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneProgress } from '../../../src/shared/needs';
import { CheckBadge } from '../kit';
import { ACTION_WORD, actionOf, boardColumnOf, standingOf, tagOf, type SliceEntry } from './model';

/** A slice's box, and the room between boxes and around a milestone's slices. */
const W = 210;
const H = 90;
const GAP_X = 56;
const GAP_Y = 14;
const PAD = 20;
const HEAD = 46;
const BAND = 44;

type MilestoneData = { milestone: PlanMilestone; current: boolean };
type SliceData = { entry: SliceEntry; current: boolean };

function MilestoneBox({ data, width, height }: NodeProps<Node<MilestoneData>>) {
  const { milestone, current } = data;
  const { done, total } = milestoneProgress(milestone);
  return (
    <div className={`k-map-ms${current ? ' k-map-current' : ''}`} style={{ width, height }}>
      <button type="button" className="k-map-msh" title={`Open ${milestone.title}`}>
        <span className="k-map-id">{tagOf(milestone.id)}</span>
        <b>{milestone.title}</b>
        <span className="k-map-prog">
          <span className="k-map-track">
            <i style={{ width: `${total ? (100 * done) / total : 0}%` }} />
          </span>
          {done} / {total}
        </span>
      </button>
    </div>
  );
}

function SliceBox({ data }: NodeProps<Node<SliceData>>) {
  const { entry, current } = data;
  const stands = standingOf(entry);
  const action = actionOf(entry);
  return (
    <button type="button" className={`k-map-node k-map-${stands.tone}${action ? ` k-act k-act-${action}` : ''}${current ? ' k-map-current' : ''}`} style={{ width: W, height: H }} title={`${entry.slice.title}: ${stands.word}`}>
      <span className="k-map-top">
        <span className={`k-map-dot k-map-dot-${stands.tone}`} aria-hidden="true" />
        <span className="k-map-num">{entry.n}</span>
        {/* (what it waits on is said once: by its pill when it waits on the owner, else in words) */}
        {action ? <span className={`k-actpill k-act-${action}`}>{ACTION_WORD[action]}</span> : <span>{stands.word}</span>}
      </span>
      <span className="k-map-title">{entry.slice.title}</span>
      {/* (the size of its check, at its foot: the one badge the Board's card and the slice's page show too) */}
      {entry.slice.checkSize ? (
        <span className="k-map-foot">
          <CheckBadge size={entry.slice.checkSize} />
        </span>
      ) : null}
      {/* (where its arrows meet it: in from the left, out to the right; not shown, nothing is joined by hand) */}
      <Handle type="target" position={Position.Left} isConnectable={false} className="k-map-handle" />
      <Handle type="source" position={Position.Right} isConnectable={false} className="k-map-handle" />
    </button>
  );
}

const TYPES = { milestone: MilestoneBox, slice: SliceBox };

/**
 * Where everything goes: each milestone a band, top to bottom in the roadmap's order; inside it, its slices left to
 * right by what they wait for (a slice is one column right of the last slice it needs), in the plan's order down.
 */
export function mapLayout(milestones: PlanMilestone[]): { bands: { id: string; x: number; y: number; w: number; h: number }[]; at: Map<string, { x: number; y: number }> } {
  const bands: { id: string; x: number; y: number; w: number; h: number }[] = [];
  const at = new Map<string, { x: number; y: number }>();
  let y = 0;
  for (const milestone of milestones) {
    const inside = new Set(milestone.slices.map((slice) => slice.specPath));
    const depth = new Map<string, number>();
    const depthOf = (specPath: string, seen: Set<string> = new Set()): number => {
      const known = depth.get(specPath);
      if (known !== undefined) {
        return known;
      }
      const slice = milestone.slices.find((candidate) => candidate.specPath === specPath);
      // (a loop in what waits for what is drawn flat, not followed for ever)
      const before = (slice?.needs ?? []).filter((need) => inside.has(need) && !seen.has(need));
      const value = before.length ? 1 + Math.max(...before.map((need) => depthOf(need, new Set([...seen, specPath])))) : 0;
      depth.set(specPath, value);
      return value;
    };
    const columns: string[][] = [];
    for (const slice of milestone.slices) {
      (columns[depthOf(slice.specPath)] ??= []).push(slice.specPath);
    }
    const filled = columns.filter(Boolean);
    const rows = Math.max(1, ...filled.map((column) => column.length));
    filled.forEach((column, x) =>
      column.forEach((specPath, row) => {
        const shift = ((rows - column.length) * (H + GAP_Y)) / 2;
        at.set(specPath, { x: PAD + x * (W + GAP_X), y: HEAD + PAD + shift + row * (H + GAP_Y) });
      }),
    );
    const w = Math.max(520, PAD * 2 + Math.max(1, filled.length) * W + Math.max(0, filled.length - 1) * GAP_X);
    const h = HEAD + PAD * 2 + rows * H + (rows - 1) * GAP_Y;
    bands.push({ id: milestone.id, x: 0, y, w, h });
    y += h + BAND;
  }
  return { bands, at };
}

export interface RoadmapMapProps {
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  /** What is open in the panel, to mark it and light its arrows. */
  selected?: { kind: 'slice'; specPath: string } | { kind: 'milestone'; id: string };
  onSlice(specPath: string): void;
  onMilestone(id: string): void;
  /** Room the open panel takes at the right, so fitting a milestone leaves it in view. */
  covered: number;
  /** What sits in the canvas's own bar, at its right (New milestone). */
  end?: ReactNode;
}

/**
 * The Roadmap (the owner, 2026-11-27): the whole plan on one canvas, to move around by dragging and to zoom with a
 * pinch, ⌘ and the wheel, or − / + / Fit. Each milestone is a box, its slices inside it and arrows to what each
 * unlocks; the open slice's arrows are lit. A milestone's name zooms to it.
 */
export function RoadmapMap(props: RoadmapMapProps) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}

/** What the canvas is given that never changes: made once, so the canvas is not handed new ones each time it is drawn. */
const FIT = { padding: 0.06 };
const PRO = { hideAttribution: true };

function Canvas({ milestones, entries, selected, onSlice, onMilestone, covered, end }: RoadmapMapProps) {
  const flow = useReactFlow();
  const [zoom, setZoom] = useState(1);
  const layout = useMemo(() => mapLayout(milestones), [milestones]);
  const byPath = useMemo(() => new Map(entries.map((entry) => [entry.slice.specPath, entry])), [entries]);
  // (what is open, as two plain values: the boxes are made again when it changes, not each time the window is drawn)
  const picked = selected?.kind === 'slice' ? selected.specPath : undefined;
  const shownMilestone = selected?.kind === 'milestone' ? selected.id : undefined;
  const nodes = useMemo((): Node[] => {
    const out: Node[] = [];
    for (const band of layout.bands) {
      const milestone = milestones.find((candidate) => candidate.id === band.id) as PlanMilestone;
      out.push({ id: `ms:${band.id}`, type: 'milestone', position: { x: band.x, y: band.y }, width: band.w, height: band.h, data: { milestone, current: shownMilestone === band.id }, selectable: false, draggable: false, zIndex: 0 });
      for (const slice of milestone.slices) {
        const entry = byPath.get(slice.specPath);
        const at = layout.at.get(slice.specPath);
        if (entry && at) {
          out.push({ id: slice.specPath, type: 'slice', parentId: `ms:${band.id}`, position: at, width: W, height: H, data: { entry, current: picked === slice.specPath }, selectable: false, draggable: false, zIndex: 4 });
        }
      }
    }
    return out;
  }, [layout, milestones, byPath, picked, shownMilestone]);
  const edges = useMemo((): Edge[] => {
    // (an arrow's head is drawn in a colour of its own, not a token: read from the theme as it is now)
    const style = getComputedStyle(document.documentElement);
    const lit = style.getPropertyValue('--accent').trim() || '#8f8fff';
    const plain = style.getPropertyValue('--r-faint').trim() || '#707070';
    const out: Edge[] = [];
    for (const milestone of milestones) {
      for (const slice of milestone.slices) {
        for (const need of slice.needs) {
          if (!layout.at.has(need)) {
            continue;
          }
          const before = byPath.get(need);
          const after = byPath.get(slice.specPath);
          // (still to come: the slice it needs is not in yet, and this one is not done)
          const waiting = !!before && !!after && boardColumnOf(before) !== 'done' && boardColumnOf(after) !== 'done';
          const how = picked === need ? 'k-map-edge-out' : picked === slice.specPath ? 'k-map-edge-in' : waiting ? 'k-map-edge-wait' : '';
          out.push({ id: `${need}->${slice.specPath}`, source: need, target: slice.specPath, type: 'default', className: `k-map-edge ${how}`, zIndex: how === 'k-map-edge-out' ? 3 : 2, markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: how ? lit : plain }, focusable: false, selectable: false });
        }
      }
    }
    return out;
  }, [milestones, layout, byPath, picked]);

  const fit = (band?: { x: number; y: number; w: number; h: number }) => {
    const all = layout.bands;
    const box = band ?? (all.length ? { x: 0, y: 0, w: Math.max(...all.map((one) => one.w)), h: (all.at(-1) as { y: number; h: number }).y + (all.at(-1) as { h: number }).h } : { x: 0, y: 0, w: 1, h: 1 });
    // (the open panel covers the right: the box is fitted into what is left)
    void flow.fitBounds({ x: box.x, y: box.y, width: box.w + covered / Math.max(0.3, flow.getZoom()), height: box.h }, { padding: 0.08, duration: 280 });
  };
  // A milestone opened: the canvas glides to it
  useEffect(() => {
    const band = layout.bands.find((one) => one.id === shownMilestone);
    if (band) {
      fit(band);
    }
  }, [shownMilestone]);

  // (the same functions for as long as the canvas is shown; a click reads who to tell when it happens)
  const told = useRef({ onSlice, onMilestone });
  told.current = { onSlice, onMilestone };
  const onMove = useCallback((_event: unknown, viewport: { zoom: number }) => setZoom(viewport.zoom), []);
  const onNodeClick = useCallback((event: { target: EventTarget | null }, node: Node) => {
    if (node.type === 'slice') {
      told.current.onSlice(node.id);
    } else if ((event.target as HTMLElement).closest('.k-map-msh')) {
      told.current.onMilestone(node.id.slice('ms:'.length));
    }
  }, []);

  return (
    <div className="k-map">
      <div className="k-map-bar">
        <div className="k-map-legend">
          <span>
            <span className="k-map-dot k-map-dot-needs" />
            needs you
          </span>
          <span>
            <span className="k-map-dot k-map-dot-work" />
            in progress
          </span>
          <span>
            <span className="k-map-dot k-map-dot-done" />
            done
          </span>
          <span>
            <span className="k-map-dot k-map-dot-quiet" />
            not started
          </span>
        </div>
        <span className="k-grow" />
        <div className="k-map-zoom" role="group" aria-label="Zoom">
          <button type="button" aria-label="Zoom out" onClick={() => void flow.zoomOut({ duration: 160 })}>
            −
          </button>
          <span className="k-map-pct">{Math.round(zoom * 100)}%</span>
          <button type="button" aria-label="Zoom in" onClick={() => void flow.zoomIn({ duration: 160 })}>
            +
          </button>
          <button type="button" onClick={() => fit()}>
            Fit
          </button>
        </div>
        {end}
      </div>
      <div className="k-map-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={TYPES}
          fitView
          fitViewOptions={FIT}
          minZoom={0.2}
          maxZoom={2}
          panOnScroll
          zoomOnPinch
          zoomOnScroll={false}
          zoomActivationKeyCode="Meta"
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          edgesFocusable={false}
          zoomOnDoubleClick={false}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          proOptions={PRO}
          onMove={onMove}
          // (a click on a slice opens it; on a milestone, only its name does: the rest of its box is canvas to drag.
          // Given here, not on each box: the library lets a box be clicked only when the canvas listens for it)
          onNodeClick={onNodeClick}
          aria-label="Roadmap"
        />
      </div>
    </div>
  );
}
