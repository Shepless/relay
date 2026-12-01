import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BaseEdge, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneProgress } from '../../../src/shared/needs';
import { CheckBadge, Select } from '../kit';
import { milestoneStanding } from '../../../src/shared/needs';
import { ACTION_WORD, actionOf, boardColumnOf, milestoneDone, milestoneNow, standingOf, tagOf, type SliceEntry } from './model';
// (a slice's box and the room around it: the canvas's one set of sizes, which the arrows are routed by)
import { GAP_X, GAP_Y, H, HEAD, PAD, W, mapRoutes, pathOf, type Point } from './mapRoutes';
/** A milestone on one line (folded, or not planned yet) is this wide, and an open one at least this wide. */
const LINE_W = 782;
/** The room between two milestones, and what an open one has more of, above and below. */
const BAND = 12;
const OPEN = 16;
/** Where the canvas starts: the room left of and above what it is opened on. */
const EDGE_X = 28;
const EDGE_Y = 20;

/** How a milestone is drawn: its slices in a box; folded to one line (a finished one); or one line, with no slices planned yet. */
export type BandKind = 'open' | 'folded' | 'line';
type MilestoneData = { milestone: PlanMilestone; current: boolean; kind: BandKind; /** Finished: it can be folded to one line and back. */ folds: boolean };
type SliceData = { entry: SliceEntry; current: boolean };

/** A milestone on the canvas: its heading, and (open) the box its slices sit in. */
export function MilestoneBox({ data, width, height }: Pick<NodeProps<Node<MilestoneData>>, 'data' | 'width' | 'height'>) {
  const { milestone, current, kind, folds } = data;
  const { done, total } = milestoneProgress(milestone);
  const folded = kind === 'folded';
  return (
    <div className={`k-map-ms${kind === 'open' ? '' : ' k-map-ms-line'}${current ? ' k-map-current' : ''}`} style={{ width, height }}>
      {/* (two controls: the arrow folds a finished milestone to one line and back; its name opens its panel) */}
      <div className="k-map-msh">
        {folds ? (
          <button type="button" className="k-map-fold" aria-expanded={!folded} aria-label={folded ? 'Show its slices' : 'Fold it to one line'} title={folded ? 'Show its slices' : 'Fold it to one line'}>
            <svg className="k-chev" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </button>
        ) : (
          <span className="k-map-nofold" />
        )}
        <button type="button" className="k-map-name" title={`Open ${milestone.title}`}>
          <span className="k-map-id">{tagOf(milestone)}</span>
          <b>{milestone.title}</b>
        </button>
        {kind === 'line' ? (
          <span className="k-map-prog">Not planned yet</span>
        ) : folded ? (
          <span className="k-map-prog">
            <span className="k-map-dot k-map-dot-done" aria-hidden="true" />
            {/* (released: said with its version, in the one word every screen uses) */}
            {milestone.release ? milestoneStanding(milestone).word : 'Done'} · {total} {total === 1 ? 'slice' : 'slices'}
          </span>
        ) : (
          <span className="k-map-prog">
            <span className="k-map-track">
              <i style={{ width: `${total ? (100 * done) / total : 0}%` }} />
            </span>
            {done} / {total}
          </span>
        )}
      </div>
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

/**
 * An arrow between two slices: the line `mapRoutes` gave it, around the boxes and never over one. (Where the canvas
 * itself would draw it, straight between the two, is not used.)
 */
function RoutedEdge({ data, markerEnd, style }: EdgeProps<Edge<{ points: Point[] }>>) {
  return <BaseEdge path={pathOf(data?.points ?? [])} markerEnd={markerEnd} style={style} />;
}

const TYPES = { milestone: MilestoneBox, slice: SliceBox };
const EDGES = { routed: RoutedEdge };

const NONE: ReadonlySet<string> = new Set();

/**
 * Where everything goes: each milestone a band, top to bottom in the roadmap's order; inside it, its slices left to
 * right by what they wait for (a slice is one column right of the last slice it needs), in the plan's order down.
 * A milestone that is folded, and one with no slices planned yet, is one line: no slice of it is placed. Lines sit
 * close together; an open milestone has more room above and below it.
 */
export function mapLayout(milestones: PlanMilestone[], folded: ReadonlySet<string> = NONE): { bands: { id: string; kind: BandKind; x: number; y: number; w: number; h: number }[]; at: Map<string, { x: number; y: number }> } {
  const bands: { id: string; kind: BandKind; x: number; y: number; w: number; h: number }[] = [];
  const at = new Map<string, { x: number; y: number }>();
  let y = 0;
  for (const milestone of milestones) {
    const kind: BandKind = !milestone.slices.length ? 'line' : folded.has(milestone.id) ? 'folded' : 'open';
    const last = bands.at(-1);
    y += last ? last.h + BAND + (last.kind === 'open' ? OPEN : 0) + (kind === 'open' ? OPEN : 0) : 0;
    if (kind !== 'open') {
      bands.push({ id: milestone.id, kind, x: 0, y, w: LINE_W, h: HEAD });
      continue;
    }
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
    const w = Math.max(LINE_W, PAD * 2 + Math.max(1, filled.length) * W + Math.max(0, filled.length - 1) * GAP_X);
    const h = HEAD + PAD * 2 + rows * H + (rows - 1) * GAP_Y;
    bands.push({ id: milestone.id, kind, x: 0, y, w, h });
  }
  return { bands, at };
}

/**
 * The milestone the Roadmap opens on: the one under way (the first with slices that are not all in), else the next
 * to plan, else the last.
 */
export function openedOn(milestones: PlanMilestone[], entries: SliceEntry[]): PlanMilestone | undefined {
  return milestones.find((milestone) => milestone.slices.length > 0 && !milestoneDone(milestone, entries)) ?? milestoneNow(milestones) ?? milestones.at(-1);
}

/**
 * Where the canvas stands to read a milestone at 100%: everything above it stays in view when it and the milestone
 * fit in the window; else the milestone starts just under the window's top.
 */
export function readingAt(bands: { id: string; y: number; h: number }[], id: string | undefined, windowHeight: number): { x: number; y: number; zoom: number } {
  const band = bands.find((one) => one.id === id);
  const fits = !band || band.y <= windowHeight - band.h - 2 * EDGE_Y;
  return { x: EDGE_X, y: EDGE_Y - (fits ? 0 : (band as { y: number }).y), zoom: 1 };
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
  /** The finished milestones the owner unfolded: every other finished one is one line. Kept by the shell, per project. */
  unfolded?: ReadonlySet<string>;
  /** A finished milestone folded to one line (`false`) or unfolded (`true`). */
  onUnfold?(id: string, unfolded: boolean): void;
}

/**
 * The Roadmap (the owner, 2026-11-27): the whole plan on one canvas, to move around by dragging and to zoom with a
 * pinch, ⌘ and the wheel, or − / + / Fit. Each milestone is a box, its slices inside it and arrows to what each
 * unlocks, which go around the boxes and never over one (`mapRoutes`); the open slice's arrows are lit. A milestone's
 * name zooms to it.
 *
 * Readable on a real plan (the owner, 2026-11-29; docs/design/mockups/first-use-fixes.html, screens C): it opens at
 * 100% on the milestone under way, never fitted to everything. A finished milestone is one line, with an arrow to
 * unfold it; one not planned yet is one line too. "Milestone" beside the zoom goes to one (a finished one unfolds).
 * Fit leaves what is folded folded.
 */
export function RoadmapMap(props: RoadmapMapProps) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}

/** What the canvas is given that never changes: made once, so the canvas is not handed new ones each time it is drawn. */
const PRO = { hideAttribution: true };

function Canvas({ milestones, entries, selected, onSlice, onMilestone, covered, end, unfolded = NONE, onUnfold }: RoadmapMapProps) {
  const flow = useReactFlow();
  const [zoom, setZoom] = useState(1);
  // Re-read arrowhead colours whenever the app or editor theme changes
  const [themeTick, setThemeTick] = useState(0);
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(() => setThemeTick((tick) => tick + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-relay-theme', 'class', 'style'] });
    return () => observer.disconnect();
  }, []);
  // (which milestones are finished is the one rule every screen reads, `milestoneDone`; folded: finished, and not unfolded)
  const finished = useMemo(() => new Set(milestones.filter((milestone) => milestoneDone(milestone, entries)).map((milestone) => milestone.id)), [milestones, entries]);
  const folded = useMemo(() => new Set([...finished].filter((id) => !unfolded.has(id))), [finished, unfolded]);
  const layout = useMemo(() => mapLayout(milestones, folded), [milestones, folded]);
  const byPath = useMemo(() => new Map(entries.map((entry) => [entry.slice.specPath, entry])), [entries]);
  // (what is open, as two plain values: the boxes are made again when it changes, not each time the window is drawn)
  const picked = selected?.kind === 'slice' ? selected.specPath : undefined;
  const shownMilestone = selected?.kind === 'milestone' ? selected.id : undefined;
  const nodes = useMemo((): Node[] => {
    const out: Node[] = [];
    for (const band of layout.bands) {
      const milestone = milestones.find((candidate) => candidate.id === band.id) as PlanMilestone;
      out.push({ id: `ms:${band.id}`, type: 'milestone', position: { x: band.x, y: band.y }, width: band.w, height: band.h, data: { milestone, current: shownMilestone === band.id, kind: band.kind, folds: finished.has(band.id) }, selectable: false, draggable: false, zIndex: 0 });
      for (const slice of milestone.slices) {
        const entry = byPath.get(slice.specPath);
        const at = layout.at.get(slice.specPath);
        if (entry && at) {
          out.push({ id: slice.specPath, type: 'slice', parentId: `ms:${band.id}`, position: at, width: W, height: H, data: { entry, current: picked === slice.specPath }, selectable: false, draggable: false, zIndex: 4 });
        }
      }
    }
    return out;
  }, [layout, milestones, byPath, picked, shownMilestone, finished]);
  const edges = useMemo((): Edge[] => {
    // (an arrow's head is drawn in a colour of its own, not a token: read from the theme as it is now)
    const style = getComputedStyle(document.documentElement);
    const lit = style.getPropertyValue('--accent').trim() || '#8f8fff';
    const plain = style.getPropertyValue('--r-faint').trim() || '#707070';
    // (an arrow is drawn between two slices that are both on the canvas: none into or out of a folded milestone. Each
    // goes around the boxes, through the gaps between them: `mapRoutes`, the one place that says where)
    return mapRoutes(milestones, layout).map((route): Edge => {
      const before = byPath.get(route.from);
      const after = byPath.get(route.to);
      // (still to come: the slice it needs is not in yet, and this one is not done)
      const waiting = !!before && !!after && boardColumnOf(before) !== 'done' && boardColumnOf(after) !== 'done';
      const how = picked === route.from ? 'k-map-edge-out' : picked === route.to ? 'k-map-edge-in' : waiting ? 'k-map-edge-wait' : '';
      return { id: route.id, source: route.from, target: route.to, type: 'routed', data: { points: route.points }, className: `k-map-edge ${how}`, zIndex: how === 'k-map-edge-out' ? 3 : 2, markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: how ? lit : plain }, focusable: false, selectable: false };
    });
  }, [milestones, layout, byPath, picked, themeTick]);

  const fit = (band?: { x: number; y: number; w: number; h: number }) => {
    const all = layout.bands;
    const box = band ?? (all.length ? { x: 0, y: 0, w: Math.max(...all.map((one) => one.w)), h: (all.at(-1) as { y: number; h: number }).y + (all.at(-1) as { h: number }).h } : { x: 0, y: 0, w: 1, h: 1 });
    // (the open panel covers the right: the box is fitted into what is left)
    void flow.fitBounds({ x: box.x, y: box.y, width: box.w + covered / Math.max(0.3, flow.getZoom()), height: box.h }, { padding: 0.08, duration: 280 });
  };
  // A milestone opened: the canvas glides to it
  useEffect(() => {
    const band = layout.bands.find((one) => one.id === shownMilestone);
    // (one on a single line stays as it is read: fitting a line would fill the window with it)
    if (band && band.kind === 'open') {
      fit(band);
    }
  }, [shownMilestone]);

  // Where it is read from: the milestone it opened on, then the one picked in "Milestone". The canvas goes there at
  // 100% once the boxes are where they will be (picking a finished one unfolds it first, which moves everything under it)
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ id: string | undefined; n: number }>(() => ({ id: openedOn(milestones, entries)?.id, n: 0 }));
  const reading = (duration: number) => void flow.setViewport(readingAt(layout.bands, at.id, box.current?.clientHeight ?? 0), { duration });
  const opened = useRef(false);
  const going = useRef(false);
  useEffect(() => {
    // (a finished one picked is unfolded first: the canvas goes once its slices are drawn, and only that once)
    if (!going.current || !opened.current || (onUnfold && layout.bands.find((band) => band.id === at.id)?.kind === 'folded')) {
      return;
    }
    going.current = false;
    reading(280);
  }, [at, layout]);
  const jump = (id: string) => {
    if (finished.has(id) && !unfolded.has(id)) {
      onUnfold?.(id, true);
    }
    going.current = true;
    setAt((was) => ({ id, n: was.n + 1 }));
  };

  // (the same functions for as long as the canvas is shown; a click reads who to tell when it happens)
  const told = useRef({ onSlice, onMilestone, onUnfold, unfolded });
  told.current = { onSlice, onMilestone, onUnfold, unfolded };
  const onMove = useCallback((_event: unknown, viewport: { zoom: number }) => setZoom(viewport.zoom), []);
  const onInit = useCallback(() => {
    opened.current = true;
    reading(0);
  }, []);
  const onNodeClick = useCallback((event: { target: EventTarget | null }, node: Node) => {
    const on = event.target as HTMLElement;
    const id = node.id.slice('ms:'.length);
    if (node.type === 'slice') {
      told.current.onSlice(node.id);
    } else if (on.closest('.k-map-fold')) {
      told.current.onUnfold?.(id, !told.current.unfolded.has(id));
    } else if (on.closest('.k-map-name')) {
      told.current.onMilestone(id);
    }
  }, []);

  return (
    <div className="k-map">
      <div className="k-map-bar">
        <div className="k-map-legend">
          <span>
            <span className="k-map-dot k-map-dot-bad" />
            failed
          </span>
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
        <label htmlFor="map-milestone" className="k-map-jump-label">
          Milestone
        </label>
        <Select id="map-milestone" className="k-map-jump" label="Milestone" value={at.id ?? ''} onChange={jump} options={milestones.map((milestone) => ({ value: milestone.id, label: `${tagOf(milestone)} · ${milestone.title}` }))} />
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
      <div className="k-map-canvas" ref={box}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={TYPES}
          edgeTypes={EDGES}
          // (it opens at 100% on the milestone under way, `onInit`; Fit can show a long plan whole)
          onInit={onInit}
          minZoom={0.1}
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
          // (a click on a slice opens it; on a milestone, its name opens it and its arrow folds it: the rest of its box is canvas to drag.
          // Given here, not on each box: the library lets a box be clicked only when the canvas listens for it)
          onNodeClick={onNodeClick}
          aria-label="Roadmap"
        />
      </div>
    </div>
  );
}
