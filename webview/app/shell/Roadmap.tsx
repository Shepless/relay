import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneProgress, milestoneStanding } from '../../../src/shared/needs';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { Button, CheckBadge, Chip, Disclosure, Empty, FilterChip, SegControl } from '../kit';
import { milestoneDone, milestoneNow, standingOf, tagOf, type SliceEntry } from './model';
import { MilestoneGraph, ProgressBar, StatusDot, ChevronSvg } from '../roadmap/MilestoneGraph';
import { ROADMAP_FILTERS, milestoneFilterKind, roadmapMilestoneStanding, sliceRowStatus, type RoadmapFilter } from '../roadmap/standing';

export { ROADMAP_FILTERS, milestoneFilterKind, roadmapMilestoneStanding, sliceRowStatus, type RoadmapFilter };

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
