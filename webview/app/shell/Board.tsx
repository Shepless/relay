import { useContext, useEffect, useRef, useState } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { nowLine } from '../../../src/shared/core';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { Button, CheckBadge, ConfirmDialog, FilterChip, SegControl } from '../kit';
import { useClock } from '../ui';
import { ACTION_WORD, BOARD_COLUMNS, actionOf, boardColumnOf, boardMove, standingOf, startAllOf, tagOf, type BoardColumn, type SliceEntry } from './model';

const MOBILE_BREAKPOINT = 900;

/** How a move went: Relay is moving it (the card waits where it was dropped), queued it to start later, or refused. */
export type BoardOutcome = 'moved' | 'queued' | 'refused';

export interface BoardActions {
  /** Built now if it can be, else queued to start by itself as soon as it can (Build when ready). */
  build(specPath: string): Promise<BoardOutcome>;
  stop(specPath: string): Promise<BoardOutcome>;
  retry(specPath: string): Promise<BoardOutcome>;
  /** A move that is not something Relay can do: said, and the card goes back. */
  refuse(why: string): void;
  open(specPath: string): void;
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

/**
 * Approach B Board:
 * - Desktop: 4 equal hairline-divided independently scrolling columns (`To do`, `In progress`, `Failed`, `Done`),
 *   fixed-height 84px cards (tag + CheckBadge, ellipsis title, single-line status, red left accent on Failed),
 *   `Start all` in To do, and milestone filter chips.
 * - Mobile (<900px): single-column view switched via column chips + Board ⇄ Roadmap segmented switch in the Plan bar.
 */
export function Board({
  milestones,
  entries,
  selected,
  act,
  mobile: mobileOverride,
  onSwitchPlan,
}: {
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  selected?: string;
  act: BoardActions;
  /** Optional mobile override (<900px) for tests. */
  mobile?: boolean;
  /** Optional Plan view switcher callback when rendered standalone on mobile. */
  onSwitchPlan?(view: 'board' | 'roadmap'): void;
}) {
  const isMobile = useIsMobile(mobileOverride);
  const inside = useContext(InsideRelay);
  const [only, setOnly] = useState<string>('all');
  const [activeCol, setActiveCol] = useState<BoardColumn>(() => {
    if (entries.some((entry) => boardColumnOf(entry) === 'progress')) {
      return 'progress';
    }
    if (entries.some((entry) => boardColumnOf(entry) === 'failed')) {
      return 'failed';
    }
    return 'todo';
  });
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<BoardColumn | null>(null);
  const [stopping, setStopping] = useState<SliceEntry | null>(null);
  const [moving, setMoving] = useState<Record<string, BoardColumn>>({});
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const active = timers.current;
    return () => {
      active.forEach(clearTimeout);
      active.clear();
    };
  }, []);
  // Reset milestone filter if the filtered milestone was deleted
  useEffect(() => {
    if (only !== 'all' && !milestones.some((milestone) => milestone.id === only)) {
      setOnly('all');
    }
  }, [milestones, only]);

  const columnOf = (entry: SliceEntry): BoardColumn => moving[entry.slice.specPath] ?? boardColumnOf(entry);
  const hold = (entry: SliceEntry, to: BoardColumn, run: Promise<BoardOutcome>) => {
    const { specPath } = entry.slice;
    setMoving((was) => ({ ...was, [specPath]: to }));
    const settle = () =>
      setMoving((was) => {
        const next = { ...was };
        delete next[specPath];
        return next;
      });
    void run.then((outcome) => (outcome === 'moved' ? undefined : settle()), settle);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      settle();
    }, 60_000);
    timers.current.add(timer);
  };
  useEffect(() => {
    const arrived = Object.entries(moving).filter(([specPath, to]) => {
      const entry = entries.find((one) => one.slice.specPath === specPath);
      return !entry || boardColumnOf(entry) === to;
    });
    if (arrived.length) {
      setMoving((was) => Object.fromEntries(Object.entries(was).filter(([specPath]) => !arrived.some(([done]) => done === specPath))));
    }
  }, [entries, moving]);

  const shown = entries.filter((entry) => only === 'all' || entry.milestone.id === only);
  const lifted = dragging ? entries.find((entry) => entry.slice.specPath === dragging) : undefined;
  const toStart = startAllOf(shown);
  const startAll = async () => {
    for (const entry of toStart) {
      await act.build(entry.slice.specPath);
    }
  };
  const drop = (to: BoardColumn) => {
    const entry = lifted;
    setDragging(null);
    setOver(null);
    if (!entry) {
      return;
    }
    if (moving[entry.slice.specPath]) {
      return;
    }
    const move = boardMove(entry, to);
    if ('no' in move) {
      if (move.no) {
        act.refuse(move.no);
      }
      return;
    }
    const { specPath } = entry.slice;
    if (move.do === 'build') {
      hold(entry, to, act.build(specPath));
    } else if (move.do === 'retry') {
      hold(entry, to, act.retry(specPath));
    } else {
      setStopping(entry);
    }
  };

  const activeMilestone = only === 'all' ? undefined : milestones.find((milestone) => milestone.id === only);
  const summaryText = activeMilestone
    ? `${tagOf(activeMilestone)} · ${shown.length} ${shown.length === 1 ? 'slice' : 'slices'}`
    : `${milestones.length} ${milestones.length === 1 ? 'milestone' : 'milestones'} · ${shown.length} ${shown.length === 1 ? 'slice' : 'slices'}`;

  const columnsToRender = isMobile ? BOARD_COLUMNS.filter((column) => column.id === activeCol) : BOARD_COLUMNS;

  return (
    <div className="k-board-wrap" style={{ overflow: 'hidden', minWidth: 0 }}>
      {inside ? (
        <>
          {!isMobile ? <PageTitle after={<span className="k-hint">{summaryText}</span>}>Board</PageTitle> : null}
          <ActionBar>{null}</ActionBar>
        </>
      ) : (
        <header className="k-pagebar">
          {isMobile ? (
            <SegControl<'board' | 'roadmap'>
              label="Plan view"
              value="board"
              options={[
                { value: 'board', label: 'Board' },
                { value: 'roadmap', label: 'Roadmap' },
              ]}
              onChange={(next) => onSwitchPlan?.(next)}
            />
          ) : (
            <div className="k-pagebar-title">
              <h1>Board</h1>
              <span className="k-hint">{summaryText}</span>
            </div>
          )}
        </header>
      )}
      <div
        className="k-board-bar"
        style={{
          padding: isMobile ? '10px 14px' : '10px 24px',
          background: 'transparent',
          borderBottom: '1px solid var(--r-line)',
          gap: 6,
          flexWrap: 'wrap',
          alignItems: 'center',
          flex: 'none',
        }}
      >
        <div role="toolbar" aria-label="Filter by milestone" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, flex: '1 1 auto', minWidth: 0 }}>
          <FilterChip active={only === 'all'} count={entries.length} onClick={() => setOnly('all')}>
            All milestones
          </FilterChip>
          {milestones.map((milestone) => (
            <FilterChip
              key={milestone.id}
              active={only === milestone.id}
              count={entries.filter((entry) => entry.milestone.id === milestone.id).length}
              onClick={() => setOnly(milestone.id)}
            >
              {tagOf(milestone)} · {milestone.title}
            </FilterChip>
          ))}
        </div>
        {!isMobile ? <span className="k-board-hint">Drag a card to build, stop or try again. Relay moves the rest.</span> : null}
      </div>
      {isMobile ? (
        <div
          role="toolbar"
          aria-label="Board columns"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 6,
            padding: '10px 14px',
            borderBottom: '1px solid var(--r-line)',
            flex: 'none',
          }}
        >
          {BOARD_COLUMNS.map((column) => {
            const count = shown.filter((entry) => columnOf(entry) === column.id).length;
            return (
              <FilterChip key={column.id} active={activeCol === column.id} count={count} onClick={() => setActiveCol(column.id)}>
                {column.name}
              </FilterChip>
            );
          })}
        </div>
      ) : null}
      <div
        className="k-board"
        style={
          isMobile
            ? { display: 'flex', flexDirection: 'column', gap: 0, padding: 0, overflow: 'hidden', flex: 1, minHeight: 0 }
            : { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 0, padding: 0, overflow: 'hidden', flex: 1, minHeight: 0 }
        }
      >
        {columnsToRender.map((column, index) => {
          const cards = shown.filter((entry) => columnOf(entry) === column.id);
          const ordered = column.id === 'done' ? [...cards].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)) : cards;
          const verdict = lifted ? boardMove(lifted, column.id) : undefined;
          const state = over === column.id && verdict ? ('do' in verdict ? ' k-bcol-yes' : verdict.no ? ' k-bcol-no' : '') : '';
          return (
            <section
              key={column.id}
              className={`k-bcol${state}`}
              aria-label={column.name}
              style={{
                border: 0,
                borderRadius: 0,
                background: state ? undefined : 'transparent',
                borderRight: !isMobile && index < columnsToRender.length - 1 ? '1px solid var(--r-line)' : 'none',
                minWidth: 0,
                minHeight: 0,
                flex: isMobile ? 1 : undefined,
              }}
              onDragOver={(event) => {
                if (dragging) {
                  event.preventDefault();
                  setOver(column.id);
                }
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) {
                  setOver((current) => (current === column.id ? null : current));
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                drop(column.id);
              }}
            >
              <header className="k-bcol-head">
                <b>{column.name}</b>
                <span className="k-bcol-n">{cards.length}</span>
                <span className="k-bcol-says">{column.says}</span>
                {column.id === 'todo' && toStart.length ? (
                  <Button
                    size="sm"
                    title={`Builds ${toStart.length === 1 ? 'the planned slice' : `the ${toStart.length} planned slices`} shown here, in the order they can be built. One that needs another first waits its turn.`}
                    onClick={startAll}
                  >
                    Start all
                  </Button>
                ) : null}
              </header>
              <div
                className="k-bcol-cards"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  overflowX: 'hidden',
                  padding: isMobile ? '10px 14px 20px' : '8px 10px 16px',
                  gap: 8,
                }}
              >
                {ordered.map((entry) => (
                  <Card
                    key={entry.slice.specPath}
                    entry={entry}
                    mobile={isMobile}
                    waiting={!!moving[entry.slice.specPath]}
                    current={selected === entry.slice.specPath}
                    lifted={dragging === entry.slice.specPath}
                    onOpen={() => act.open(entry.slice.specPath)}
                    onOnly={() => setOnly(entry.milestone.id)}
                    onLift={() => setDragging(entry.slice.specPath)}
                    onDrop={() => (setDragging(null), setOver(null))}
                  />
                ))}
                {!cards.length ? <p className="k-bcol-empty">{column.empty}</p> : null}
              </div>
            </section>
          );
        })}
      </div>
      {stopping ? (
        <ConfirmDialog
          message={`Stop ${stopping.n} · ${stopping.slice.title}?`}
          detail="Its agents stop after the step under way. Its work so far is kept in its own copy; building it again carries on from there."
          action="Stop"
          danger
          onAnswer={(yes) => {
            const entry = stopping;
            setStopping(null);
            if (yes) {
              hold(entry, 'todo', act.stop(entry.slice.specPath));
            }
          }}
        />
      ) : null}
    </div>
  );
}

function Card({
  entry,
  mobile,
  waiting,
  current,
  lifted,
  onOpen,
  onOnly,
  onLift,
  onDrop,
}: {
  entry: SliceEntry;
  mobile: boolean;
  waiting: boolean;
  current: boolean;
  lifted: boolean;
  onOpen(): void;
  onOnly(): void;
  onLift(): void;
  onDrop(): void;
}) {
  const stands = standingOf(entry);
  const action = actionOf(entry);
  const said = entry.slice.record?.core?.now;
  const now = useClock();
  return (
    <div
      className={`k-bcard${action ? ` k-act k-act-${action}` : ''}${current ? ' k-bcard-current' : ''}${lifted ? ' k-bcard-lifted' : ''}${waiting ? ' k-bcard-waiting' : ''}`}
      style={{
        height: 84,
        boxSizing: 'border-box',
        flex: 'none',
        justifyContent: 'center',
        padding: '10px 12px',
        gap: 4,
        borderRadius: 'var(--k-r-lg)',
        overflow: 'hidden',
        minWidth: 0,
        whiteSpace: 'nowrap',
        ...(entry.phase === 'failed' ? { borderLeft: '2px solid var(--k-bad)' } : {}),
      }}
      aria-busy={waiting || undefined}
      draggable={!mobile && !waiting}
      tabIndex={0}
      role="group"
      aria-label={`${entry.slice.title}: ${stands.word}`}
      title={said && !said.done ? nowLine(said, now).title : undefined}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', entry.slice.specPath);
        onLift();
      }}
      onDragEnd={onDrop}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <span className="k-bcard-meta">
        <button
          type="button"
          className="k-bcard-tag"
          title={`Show only ${entry.milestone.title}`}
          onClick={(event) => {
            event.stopPropagation();
            onOnly();
          }}
        >
          {tagOf(entry.milestone)}
        </button>
        <span className="k-bcard-num">{entry.n}</span>
        {entry.slice.checkSize ? <CheckBadge size={entry.slice.checkSize} /> : null}
        {action ? <span className={`k-actpill k-act-${action}`}>{ACTION_WORD[action]}</span> : null}
      </span>
      <span className="k-bcard-title">{entry.slice.title}</span>
      {action ? null : (
        <span className="k-bcard-meta">
          <span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>
        </span>
      )}
      {entry.phase === 'failed' && entry.slice.record?.reason ? (
        <span className="k-bcard-why" style={{ display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {entry.slice.record.reason}
        </span>
      ) : null}
    </div>
  );
}
