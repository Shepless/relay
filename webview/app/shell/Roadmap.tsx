import { useContext, useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneProgress, milestoneStanding, milestoneWaits } from '../../../src/shared/needs';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { Button, CheckBadge, Chip, Disclosure, Empty, FilterChip, SegControl, Spinner } from '../kit';
import { milestoneGraphLayout, type GraphOrientation } from './mapRoutes';
import { detailOf, lineOf, milestoneDone, milestoneNow, standingOf, tagOf, type SliceEntry, type SliceStanding } from './model';

/** A milestone on one line (folded, or not planned yet) is this wide, and an open one at least this wide. */
const LINE_W = 782;
/** The room between two milestones, and what an open one has more of, above and below. */
const BAND = 12;
const OPEN = 16;
/** Where the canvas starts: the room left of and above what it is opened on. */
const EDGE_X = 28;
const EDGE_Y = 20;
const W = 210;
const H = 90;
const GAP_X = 56;
const GAP_Y = 24;
const PAD = 20;
const HEAD = 46;
const MOBILE_BREAKPOINT = 900;

/** How a milestone is drawn in `mapLayout`: its slices in a box, folded to one line, or one line with no slices yet. */
export type BandKind = 'open' | 'folded' | 'line';
type MilestoneData = { milestone: PlanMilestone; current: boolean; kind: BandKind; folds: boolean };

/** Kept for legacy canvas tests (`shellRoadmapBoard.test.tsx`) while Roadmap renders the Approach B outline-first view. */
export function MilestoneBox({ data, width, height }: { data: MilestoneData; width?: number; height?: number }) {
  const { milestone, current, kind, folds } = data;
  const { done, total } = milestoneProgress(milestone);
  const folded = kind === 'folded';
  return (
    <div className={`k-map-ms${kind === 'open' ? '' : ' k-map-ms-line'}${current ? ' k-map-current' : ''}`} style={{ width, height }}>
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

const NONE: ReadonlySet<string> = new Set();

/** Geometry layout preserved for `mapRoutes` and existing tests. */
export function mapLayout(
  milestones: PlanMilestone[],
  folded: ReadonlySet<string> = NONE,
): { bands: { id: string; kind: BandKind; x: number; y: number; w: number; h: number }[]; at: Map<string, { x: number; y: number }> } {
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
 * The milestone the Roadmap opens on: the first with slices that are not all in, else the next to plan, else the last.
 */
export function openedOn(milestones: PlanMilestone[], entries: SliceEntry[]): PlanMilestone | undefined {
  return milestones.find((milestone) => milestone.slices.length > 0 && !milestoneDone(milestone, entries)) ?? milestoneNow(milestones) ?? milestones.at(-1);
}

/** Viewport calculation preserved for legacy canvas tests. */
export function readingAt(bands: { id: string; y: number; h: number }[], id: string | undefined, windowHeight: number): { x: number; y: number; zoom: number } {
  const band = bands.find((one) => one.id === id);
  const fits = !band || band.y <= windowHeight - band.h - 2 * EDGE_Y;
  return { x: EDGE_X, y: EDGE_Y - (fits ? 0 : (band as { y: number }).y), zoom: 1 };
}

export type RoadmapFilter = 'all' | 'active' | 'planned' | 'failed' | 'done';

export const ROADMAP_FILTERS: readonly { id: Exclude<RoadmapFilter, 'all'> | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'planned', label: 'Planned' },
  { id: 'failed', label: 'Failed' },
  { id: 'done', label: 'Done' },
];

/** Classifies a milestone for Roadmap filter chips and Unfinished/Finished grouping. */
export function milestoneFilterKind(milestone: PlanMilestone, entries: SliceEntry[]): Exclude<RoadmapFilter, 'all'> {
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  if (milestoneWaits(milestone) || milestone.release?.state === 'failed' || own.some((entry) => entry.phase === 'failed')) {
    return 'failed';
  }
  if (milestone.record?.state === 'merging' || milestone.release?.state === 'releasing') {
    return 'active';
  }
  if (milestoneDone(milestone, entries)) {
    return 'done';
  }
  if (
    Boolean(milestone.planning) ||
    own.some((entry) => entry.group === 'active' || entry.phase === 'done' || entry.slice.queued)
  ) {
    return 'active';
  }
  return 'planned';
}

/** Derives a Roadmap milestone header's chip word, tone, and active spinner flag. */
export function roadmapMilestoneStanding(
  milestone: PlanMilestone,
  ownEntries: SliceEntry[],
): { word: string; tone: SliceStanding['tone']; spin: boolean } {
  if (milestone.planning && !milestone.slices.length) {
    return { word: 'Planning', tone: 'work', spin: true };
  }
  const base = milestoneStanding(milestone);
  if (base.word === 'Not merged' || base.word === 'Release failed') {
    return { ...base, spin: false };
  }
  if (base.word === 'Merging' || base.word === 'Releasing') {
    return { ...base, spin: true };
  }
  const activelyWorking = ownEntries.some((entry) => entry.group === 'active' || entry.slice.queued);
  if (base.word === 'Being built') {
    if (!activelyWorking && ownEntries.some((entry) => entry.phase === 'failed')) {
      return { word: 'Failed', tone: 'bad', spin: false };
    }
    return { word: base.word, tone: base.tone, spin: activelyWorking };
  }
  if (!milestoneDone(milestone, ownEntries)) {
    if (ownEntries.some((entry) => entry.phase === 'failed')) {
      return { word: 'Failed', tone: 'bad', spin: false };
    }
    if (ownEntries.some((entry) => entry.question && entry.phase !== 'done')) {
      return { word: 'Needs you', tone: 'needs', spin: false };
    }
    if (base.word === 'In progress') {
      return { word: 'In progress', tone: 'work', spin: false };
    }
    if (ownEntries.some((entry) => entry.slice.queued)) {
      return { word: 'Queued', tone: 'work', spin: false };
    }
  }
  return { ...base, spin: false };
}

/** Concise status text for a Roadmap slice row, preserving phase prefixes and question prompts. */
export function sliceRowStatus(entry: SliceEntry): string {
  const sStanding = standingOf(entry);
  if (entry.question && entry.phase !== 'done') {
    return entry.question.title ? `${sStanding.word} · ${entry.question.title}` : sStanding.word;
  }
  if (entry.phase === 'plan') {
    return detailOf(entry) || sStanding.word;
  }
  if (entry.phase === 'stopped') {
    return sStanding.word;
  }
  return lineOf(entry.slice);
}

function useIsMobile(override?: boolean): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < MOBILE_BREAKPOINT : false));
  useEffect(() => {
    if (override !== undefined || typeof window === 'undefined') {
      return;
    }
    let frame = 0;
    const onResize = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setNarrow(window.innerWidth < MOBILE_BREAKPOINT);
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
    };
  }, [override]);
  return override ?? narrow;
}

function toneColor(tone: SliceStanding['tone']): string {
  switch (tone) {
    case 'done':
      return 'var(--k-done)';
    case 'work':
      return 'var(--k-work)';
    case 'bad':
      return 'var(--k-bad)';
    case 'needs':
      return 'var(--k-needs)';
    default:
      return 'var(--k-faint)';
  }
}

function StatusDot({ tone }: { tone: SliceStanding['tone'] }) {
  if (tone === 'work') {
    return <Spinner />;
  }
  const base: CSSProperties = {
    width: 8,
    height: 8,
    borderRadius: 'var(--k-r-pill)',
    flex: 'none',
    display: 'inline-block',
  };
  if (tone === 'quiet') {
    return <span style={{ ...base, border: '1.5px solid var(--k-faint)', boxSizing: 'border-box' }} aria-hidden="true" />;
  }
  return <span style={{ ...base, background: toneColor(tone) }} aria-hidden="true" />;
}

function ChevronSvg({ expanded }: { expanded: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{
        width: 13,
        height: 13,
        flex: 'none',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        transform: expanded ? 'rotate(90deg)' : undefined,
        transition: 'transform 0.15s',
      }}
    >
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function ProgressBar({ done, total, tone }: { done: number; total: number; tone: SliceStanding['tone'] }) {
  const pct = total > 0 && done > 0 ? Math.max(3, Math.round((done / total) * 100)) : 0;
  return (
    <span
      role="img"
      aria-label={`${done} of ${total} merged`}
      style={{
        display: 'block',
        height: 4,
        borderRadius: 'var(--k-r-pill)',
        background: 'var(--k-quiet-soft)',
        overflow: 'hidden',
        width: '100%',
      }}
    >
      <i style={{ display: 'block', height: '100%', width: `${pct}%`, background: toneColor(tone), borderRadius: 'var(--k-r-pill)' }} />
    </span>
  );
}

function MilestoneGraph({
  milestone,
  entries,
  selected,
  mobile,
  onSlice,
}: {
  milestone: PlanMilestone;
  entries: SliceEntry[];
  selected?: RoadmapMapProps['selected'];
  mobile: boolean;
  onSlice(specPath: string): void;
}) {
  const [focusedSlice, setFocusedSlice] = useState<string | null>(null);
  const orientation: GraphOrientation = useMemo(() => {
    if (mobile) {
      return 'vertical';
    }
    const horiz = milestoneGraphLayout(milestone.slices, 'horizontal');
    // Fall back to vertical when horizontal depth would scale node text below readable size in the 880px outline column
    return horiz.width > 820 ? 'vertical' : 'horizontal';
  }, [milestone.slices, mobile]);
  const layout = useMemo(() => milestoneGraphLayout(milestone.slices, orientation), [milestone.slices, orientation]);
  const byPath = useMemo(() => new Map(entries.map((entry) => [entry.slice.specPath, entry])), [entries]);
  const rawId = useId();
  const markerId = `rm-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const picked = selected?.kind === 'slice' ? selected.specPath : undefined;
  const maxChars = orientation === 'vertical' ? 19 : 21;

  return (
    <div
      data-milestone-graph={milestone.id}
      data-orientation={orientation}
      style={{
        margin: '6px 0 4px',
        border: '1px solid var(--r-line)',
        borderRadius: 'var(--k-r-md)',
        padding: 12,
        background: 'color-mix(in srgb, var(--r-rail, var(--r-pane)) 45%, transparent)',
        overflow: 'hidden',
        maxWidth: '100%',
        boxSizing: 'border-box',
      }}
    >
      <svg
        viewBox={layout.viewBox}
        width={layout.width}
        height={layout.height}
        style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
        role="img"
        aria-label={`Dependency graph of ${tagOf(milestone)} ${milestone.title}`}
      >
        <defs>
          <marker id={markerId} viewBox="0 0 6 6" refX="5" refY="3" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0L6 3L0 6z" fill="var(--k-line-strong)" />
          </marker>
        </defs>
        {layout.edges.map((edge) => (
          <path key={edge.id} d={edge.d} fill="none" stroke="var(--k-line-strong)" strokeWidth="1.3" markerEnd={`url(#${markerId})`} />
        ))}
        {layout.nodes.map((node) => {
          const entry = byPath.get(node.specPath);
          if (!entry) {
            return null;
          }
          const standing = standingOf(entry);
          const isCurrent = picked === node.specPath;
          const isFocused = focusedSlice === node.specPath;
          const title = entry.slice.title.length > maxChars ? `${entry.slice.title.slice(0, maxChars - 1)}…` : entry.slice.title;
          return (
            <g
              key={node.specPath}
              role="button"
              tabIndex={0}
              aria-label={`${entry.n} ${entry.slice.title}: ${standing.word}`}
              data-graph-slice={node.specPath}
              style={{ cursor: 'pointer', outline: 'none' }}
              onClick={() => onSlice(node.specPath)}
              onFocus={() => setFocusedSlice(node.specPath)}
              onBlur={() => setFocusedSlice((was) => (was === node.specPath ? null : was))}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSlice(node.specPath);
                }
              }}
            >
              {isFocused ? (
                <rect
                  x={node.x - 2}
                  y={node.y - 2}
                  width={node.w + 4}
                  height={node.h + 4}
                  rx="9"
                  fill="none"
                  stroke="var(--r-focus)"
                  strokeWidth="2"
                />
              ) : null}
              <rect
                x={node.x}
                y={node.y}
                width={node.w}
                height={node.h}
                rx="8"
                fill="var(--r-raised)"
                stroke={isCurrent ? 'var(--accent)' : 'var(--r-line)'}
                strokeWidth={isCurrent ? '1.6' : '1'}
              />
              <rect x={node.x + 1} y={node.y + 8} width="3" height={node.h - 16} rx="1.5" fill={toneColor(standing.tone)} />
              <text x={node.x + 12} y={node.y + 14} fill="var(--r-faint)" fontSize="10" fontFamily="var(--k-mono)">
                {entry.n}
                {standing.tone === 'work' ? ` · ${standing.word}` : ''}
              </text>
              <text x={node.x + 12} y={node.y + 29} fill="var(--r-fg)" fontSize="11.5">
                {title}
              </text>
            </g>
          );
        })}
      </svg>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px 12px',
          marginTop: 10,
          fontSize: 'var(--k-t-xs)',
          color: 'var(--r-faint)',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', background: 'var(--k-done)' }} aria-hidden="true" />
          Merged
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', background: 'var(--k-work)' }} aria-hidden="true" />
          Being built
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', background: 'var(--k-bad)' }} aria-hidden="true" />
          Failed
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 8, height: 8, borderRadius: 'var(--k-r-pill)', border: '1.5px solid var(--k-faint)', boxSizing: 'border-box' }} aria-hidden="true" />
          To do
        </span>
        <span>Arrows point to what waits</span>
      </div>
    </div>
  );
}

export interface RoadmapMapProps {
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  /** What is open in the drawer, to mark it. */
  selected?: { kind: 'slice'; specPath: string } | { kind: 'milestone'; id: string };
  onSlice(specPath: string): void;
  onMilestone(id: string): void;
  /** Retained for Shell.tsx call-site compatibility; drawers sit over a full-screen scrim in Approach B. */
  covered?: number;
  /** What sits in the bar at its right. */
  end?: ReactNode;
  /** Finished milestones unfolded by the owner (persisted by Shell). */
  unfolded?: ReadonlySet<string>;
  /** Called when a finished milestone is folded or unfolded. */
  onUnfold?(id: string, unfolded: boolean): void;
  /** Optional mobile override (<900px) for tests. */
  mobile?: boolean;
  /** Optional Plan view switcher callback when rendered standalone on mobile. */
  onSwitchPlan?(view: 'board' | 'roadmap'): void;
}

/**
 * Approach B Outline-First Roadmap:
 * - Filter chips (`All · Active · Planned · Failed · Done`) under the page bar
 * - Independently collapsible **Unfinished** and **Finished** groups
 * - Independently collapsible milestones (finished start folded; active milestone starts open)
 * - Inline progress bars ("n of m merged"), milestone drawer trigger, concise slice rows
 * - On-demand per-milestone **Show the dependency graph** responsive SVG renderer
 */
export function RoadmapMap({
  milestones,
  entries,
  selected,
  onSlice,
  onMilestone,
  end,
  unfolded = NONE,
  onUnfold,
  mobile: mobileOverride,
  onSwitchPlan,
}: RoadmapMapProps) {
  const isMobile = useIsMobile(mobileOverride);
  const inside = useContext(InsideRelay);
  const [filter, setFilter] = useState<RoadmapFilter>('all');
  const [groupOpen, setGroupOpen] = useState<{ unfinished?: boolean; finished?: boolean }>({});
  const [milestoneOpen, setMilestoneOpen] = useState<Record<string, boolean>>({});
  const [graphOpen, setGraphOpen] = useState<Record<string, boolean>>({});

  const entriesByMilestone = useMemo(() => {
    const map = new Map<string, SliceEntry[]>();
    for (const entry of entries) {
      const list = map.get(entry.milestone.id);
      if (list) {
        list.push(entry);
      } else {
        map.set(entry.milestone.id, [entry]);
      }
    }
    return map;
  }, [entries]);

  const filterKinds = useMemo(() => {
    const map = new Map<string, Exclude<RoadmapFilter, 'all'>>();
    for (const milestone of milestones) {
      map.set(milestone.id, milestoneFilterKind(milestone, entries));
    }
    return map;
  }, [milestones, entries]);

  const activeId = useMemo(() => {
    const unfinishedList = milestones.filter((milestone) => filterKinds.get(milestone.id) !== 'done');
    if (!unfinishedList.length) {
      return undefined;
    }
    const candidate = openedOn(unfinishedList, entries);
    return candidate?.id ?? unfinishedList[0]?.id;
  }, [milestones, entries, filterKinds]);

  const filterCounts = useMemo(() => {
    const counts: Record<RoadmapFilter, number> = { all: milestones.length, active: 0, planned: 0, failed: 0, done: 0 };
    for (const kind of filterKinds.values()) {
      counts[kind] += 1;
    }
    return counts;
  }, [milestones.length, filterKinds]);

  const visible = useMemo(
    () => (filter === 'all' ? milestones : milestones.filter((milestone) => filterKinds.get(milestone.id) === filter)),
    [milestones, filter, filterKinds],
  );
  const unfinished = useMemo(() => visible.filter((milestone) => filterKinds.get(milestone.id) !== 'done'), [visible, filterKinds]);
  const finished = useMemo(() => visible.filter((milestone) => filterKinds.get(milestone.id) === 'done'), [visible, filterKinds]);

  const finishedTargeted = finished.some(
    (milestone) =>
      unfolded.has(milestone.id) ||
      (selected?.kind === 'milestone' && selected.id === milestone.id) ||
      (selected?.kind === 'slice' && milestone.slices.some((slice) => slice.specPath === selected.specPath)),
  );
  const isUnfinishedOpen = groupOpen.unfinished ?? true;
  const isFinishedOpen = groupOpen.finished ?? (unfinished.length === 0 || filter === 'done' || finishedTargeted);

  const isMilestoneOpen = (milestone: PlanMilestone): boolean => {
    if (milestone.id in milestoneOpen) {
      return milestoneOpen[milestone.id];
    }
    if (unfolded.has(milestone.id)) {
      return true;
    }
    if (selected?.kind === 'milestone' && selected.id === milestone.id) {
      return true;
    }
    if (selected?.kind === 'slice' && milestone.slices.some((slice) => slice.specPath === selected.specPath)) {
      return true;
    }
    if (filterKinds.get(milestone.id) === 'done') {
      return false;
    }
    return milestone.id === activeId;
  };

  const toggleMilestone = (milestone: PlanMilestone) => {
    const next = !isMilestoneOpen(milestone);
    setMilestoneOpen((was) => ({ ...was, [milestone.id]: next }));
    if (filterKinds.get(milestone.id) === 'done') {
      onUnfold?.(milestone.id, next);
    }
  };

  const anyVisibleOpen = visible.some((milestone) => {
    const inUnfinished = filterKinds.get(milestone.id) !== 'done';
    if (inUnfinished && !isUnfinishedOpen) {
      return false;
    }
    if (!inUnfinished && !isFinishedOpen) {
      return false;
    }
    return isMilestoneOpen(milestone);
  });

  const toggleCollapseAll = () => {
    const nextOpen = !anyVisibleOpen;
    setMilestoneOpen((was) => {
      const next = { ...was };
      for (const milestone of visible) {
        next[milestone.id] = nextOpen;
      }
      return next;
    });
    if (nextOpen) {
      setGroupOpen((was) => ({
        ...was,
        ...(unfinished.length ? { unfinished: true } : {}),
        ...(finished.length && (unfinished.length === 0 || filter === 'done') ? { finished: true } : {}),
      }));
    }
  };

  const doneSlices = entries.filter((entry) => entry.phase === 'done').length;
  const summaryText = `${milestones.length} ${milestones.length === 1 ? 'milestone' : 'milestones'} · ${entries.length} ${entries.length === 1 ? 'slice' : 'slices'} · ${doneSlices} merged`;

  const actionControls = (
    <>
      {visible.length > 0 ? (
        <Button variant="quiet" size="sm" onClick={toggleCollapseAll}>
          {anyVisibleOpen ? 'Collapse all' : 'Expand all'}
        </Button>
      ) : null}
      {end}
    </>
  );

  const selectFilter = (next: RoadmapFilter) => {
    setFilter(next);
    if (next === 'done') {
      setGroupOpen((was) => ({ ...was, finished: true }));
    }
  };

  const renderGroup = (key: 'unfinished' | 'finished', label: string, list: PlanMilestone[], open: boolean, meta: string) => {
    if (!list.length) {
      return null;
    }
    return (
      <section key={key} aria-label={label} data-roadmap-group={key}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setGroupOpen((was) => ({ ...was, [key]: !open }))}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            padding: key === 'unfinished' ? '4px 0 8px' : '18px 0 8px',
            border: 0,
            background: 'none',
            color: 'var(--r-faint)',
            textAlign: 'left',
            cursor: 'pointer',
          }}
        >
          <ChevronSvg expanded={open} />
          <span
            style={{
              fontSize: 'var(--k-t-xs)',
              fontWeight: 600,
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            {label}
            <span style={{ fontWeight: 500, letterSpacing: 0, textTransform: 'none', fontVariantNumeric: 'tabular-nums' }}>
              {list.length}
            </span>
          </span>
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 'var(--k-t-sm)', fontVariantNumeric: 'tabular-nums' }}>{meta}</span>
        </button>
        {open ? (
          <div style={{ borderTop: '1px solid var(--r-line)' }}>
            {list.map((milestone) => {
              const mOpen = isMilestoneOpen(milestone);
              const gOpen = !!graphOpen[milestone.id];
              const own = entriesByMilestone.get(milestone.id) ?? [];
              const { done, total } = milestoneProgress(milestone);
              const standing = roadmapMilestoneStanding(milestone, own);
              const isSelectedMs = selected?.kind === 'milestone' && selected.id === milestone.id;
              return (
                <div
                  key={milestone.id}
                  data-milestone-id={milestone.id}
                  data-open={mOpen ? 'true' : 'false'}
                  style={{
                    borderBottom: '1px solid var(--r-line)',
                    background: isSelectedMs ? 'var(--r-sel)' : undefined,
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? '24px 32px minmax(0, 1fr) 44px' : '24px 36px minmax(0, 1fr) 140px 36px',
                      alignItems: 'center',
                      gap: isMobile ? 6 : 8,
                      minHeight: 56,
                      padding: '6px 0',
                    }}
                  >
                    <button
                      type="button"
                      aria-expanded={mOpen}
                      aria-label={mOpen ? `Fold ${milestone.title}` : `Show slices of ${milestone.title}`}
                      onClick={() => toggleMilestone(milestone)}
                      style={{
                        width: 24,
                        height: 24,
                        padding: 0,
                        display: 'grid',
                        placeItems: 'center',
                        borderRadius: 'var(--k-r-sm)',
                        border: 0,
                        background: 'none',
                        color: 'var(--r-faint)',
                        cursor: 'pointer',
                      }}
                    >
                      <ChevronSvg expanded={mOpen} />
                    </button>
                    <span style={{ fontFamily: 'var(--k-mono)', fontSize: 'var(--k-t-xs)', color: 'var(--r-faint)' }}>{tagOf(milestone)}</span>
                    <button
                      type="button"
                      onClick={() => toggleMilestone(milestone)}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 4,
                        width: '100%',
                        textAlign: 'left',
                        minWidth: 0,
                        padding: 0,
                        border: 0,
                        background: 'none',
                        cursor: 'pointer',
                      }}
                    >
                      <b
                        style={{
                          fontWeight: 500,
                          fontSize: 'var(--k-t-read)',
                          color: 'var(--r-fg)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          maxWidth: '100%',
                        }}
                      >
                        {milestone.title}
                      </b>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--k-t-sm)', flexWrap: 'wrap', maxWidth: '100%' }}>
                        <Chip tone={standing.tone} spin={standing.spin}>
                          {standing.word}
                        </Chip>
                        {isMobile && total > 0 ? (
                          <span style={{ width: 56, flex: 'none' }}>
                            <ProgressBar done={done} total={total} tone={standing.tone} />
                          </span>
                        ) : null}
                        <span style={{ color: 'var(--r-faint)', fontVariantNumeric: 'tabular-nums' }}>
                          {total > 0 ? `${done} of ${total} merged` : '0 slices'}
                        </span>
                      </span>
                    </button>
                    {!isMobile ? (
                      <span style={{ display: 'flex', alignItems: 'center' }}>
                        {total > 0 ? <ProgressBar done={done} total={total} tone={standing.tone} /> : null}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      aria-label={`Open ${milestone.title}`}
                      title={`Open ${milestone.title}`}
                      onClick={() => onMilestone(milestone.id)}
                      style={{
                        width: isMobile ? 44 : 32,
                        height: isMobile ? 44 : 32,
                        padding: 0,
                        display: 'grid',
                        placeItems: 'center',
                        borderRadius: 'var(--k-r-sm)',
                        border: 0,
                        background: 'none',
                        color: 'var(--r-muted)',
                        cursor: 'pointer',
                      }}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        style={{ width: 15, height: 15, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }}
                      >
                        <path d="M14 4h6v6" />
                        <path d="M10 14L20 4" />
                        <path d="M20 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5" />
                      </svg>
                    </button>
                  </div>
                  {mOpen ? (
                    <div style={{ padding: isMobile ? '0 0 12px 4px' : '0 0 14px 60px' }}>
                      {own.length ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                          {own.map((entry) => {
                            const sStanding = standingOf(entry);
                            const isSliceCurrent = selected?.kind === 'slice' && selected.specPath === entry.slice.specPath;
                            const detail = sliceRowStatus(entry);
                            return (
                              <button
                                key={entry.slice.specPath}
                                type="button"
                                aria-current={isSliceCurrent ? 'true' : undefined}
                                onClick={() => onSlice(entry.slice.specPath)}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 10,
                                  minHeight: 38,
                                  padding: '5px 8px',
                                  borderRadius: 'var(--k-r-sm)',
                                  border: 0,
                                  background: isSliceCurrent ? 'var(--r-sel)' : 'none',
                                  width: '100%',
                                  textAlign: 'left',
                                  minWidth: 0,
                                  cursor: 'pointer',
                                }}
                              >
                                <StatusDot tone={sStanding.tone} />
                                <span style={{ fontFamily: 'var(--k-mono)', fontSize: 'var(--k-t-xs)', color: 'var(--r-faint)', width: 20, flex: 'none' }}>
                                  {entry.n}
                                </span>
                                <span
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    display: 'flex',
                                    flexDirection: isMobile ? 'column' : 'row',
                                    alignItems: isMobile ? 'flex-start' : 'baseline',
                                    gap: isMobile ? 1 : 10,
                                  }}
                                >
                                  <span
                                    style={{
                                      flex: isMobile ? 'none' : '0 1 auto',
                                      minWidth: 0,
                                      maxWidth: isMobile ? '100%' : '58%',
                                      whiteSpace: 'nowrap',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      fontSize: 'var(--k-t-md)',
                                      color: 'var(--r-fg)',
                                    }}
                                  >
                                    {entry.slice.title}
                                  </span>
                                  <span
                                    style={{
                                      flex: isMobile ? 'none' : '1 1 96px',
                                      minWidth: 0,
                                      maxWidth: '100%',
                                      color: 'var(--r-faint)',
                                      fontSize: 'var(--k-t-sm)',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {detail}
                                  </span>
                                </span>
                                {entry.slice.checkSize ? <CheckBadge size={entry.slice.checkSize} /> : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="k-hint" style={{ padding: '4px 8px' }}>
                          {milestone.planning ? 'Lead is planning it.' : 'Not planned yet.'}
                        </p>
                      )}
                      {milestone.slices.length > 0 ? (
                        <div style={{ marginTop: 2 }}>
                          <Disclosure
                            open={gOpen}
                            onToggle={(next) => setGraphOpen((was) => ({ ...was, [milestone.id]: next }))}
                            label="Show the dependency graph"
                            openLabel="Hide the dependency graph"
                          >
                            <MilestoneGraph milestone={milestone} entries={own} selected={selected} mobile={isMobile} onSlice={onSlice} />
                          </Disclosure>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </section>
    );
  };

  const unfinishedRemaining = unfinished.reduce((sum, milestone) => {
    const { done, total } = milestoneProgress(milestone);
    return sum + Math.max(0, total - done);
  }, 0);
  const readyToRelease = finished.find((milestone) => milestone.release?.state === 'ready' && !milestone.release.notYet);
  const finishedMergedCount = finished.reduce((sum, milestone) => sum + milestoneProgress(milestone).done, 0);
  const finishedMeta = readyToRelease ? `${tagOf(readyToRelease)} ready to release` : `${finishedMergedCount} merged`;

  return (
    <section
      aria-label="Roadmap"
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {inside ? (
        <>
          {!isMobile ? <PageTitle after={<span className="k-hint">{summaryText}</span>}>Roadmap</PageTitle> : null}
          <ActionBar>{actionControls}</ActionBar>
        </>
      ) : (
        <header className="k-pagebar">
          {isMobile ? (
            <SegControl<'board' | 'roadmap'>
              label="Plan view"
              value="roadmap"
              options={[
                { value: 'board', label: 'Board' },
                { value: 'roadmap', label: 'Roadmap' },
              ]}
              onChange={(next) => onSwitchPlan?.(next)}
            />
          ) : (
            <div className="k-pagebar-title">
              <h1>Roadmap</h1>
              <span className="k-hint">{summaryText}</span>
            </div>
          )}
          <span className="k-grow" />
          <div className="k-pagebar-do">{actionControls}</div>
        </header>
      )}
      <div
        role="toolbar"
        aria-label="Filter milestones"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 6,
          padding: isMobile ? '10px 14px' : '10px 24px',
          borderBottom: '1px solid var(--r-line)',
          flex: 'none',
        }}
      >
        {ROADMAP_FILTERS.map((item) => (
          <FilterChip key={item.id} active={filter === item.id} count={filterCounts[item.id]} onClick={() => selectFilter(item.id)}>
            {item.label}
          </FilterChip>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
        <div
          style={{
            maxWidth: 880,
            width: '100%',
            margin: '0 auto',
            padding: isMobile ? '14px 14px 32px' : '22px 24px 56px',
            boxSizing: 'border-box',
            minWidth: 0,
          }}
        >
          {!milestones.length ? (
            <Empty>No roadmap yet.</Empty>
          ) : !visible.length ? (
            <Empty>No milestone matches this filter.</Empty>
          ) : (
            <>
              {renderGroup(
                'unfinished',
                'Unfinished',
                unfinished,
                isUnfinishedOpen,
                `${unfinishedRemaining} ${unfinishedRemaining === 1 ? 'slice' : 'slices'} to go`,
              )}
              {renderGroup('finished', 'Finished', finished, isFinishedOpen, finishedMeta)}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
