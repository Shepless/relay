import { useEffect, useRef, useState } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { Button, CheckBadge, ConfirmDialog, Select } from '../kit';
import { ACTION_WORD, BOARD_COLUMNS, actionOf, boardColumnOf, boardMove, standingOf, startAllOf, tagOf, type BoardColumn, type SliceEntry } from './model';
import { nowLine } from '../../../src/shared/core';
import { useClock } from '../ui';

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

/**
 * The Board (the owner, 2026-11-27): every slice as a card, in four columns: To do, In progress, Failed, Done.
 * Dragging a card is one of the owner's own actions (build, stop, try again), or it is refused and says why
 * (boardMove, the one rule). A card that needs the owner says which kind of action, in that kind's colour. A
 * milestone's tag on a card shows that milestone only.
 *
 * A card never changes height while its slice is worked on (the owner, 2026-11-30): its tag, number, title and how it
 * stands. What its agent is doing this minute is on the slice's own page. "Start all", at the top of To do, builds
 * every planned slice the column shows (startAllOf, the one rule), each through Build when ready.
 */
export function Board({ milestones, entries, selected, act }: { milestones: PlanMilestone[]; entries: SliceEntry[]; selected?: string; act: BoardActions }) {
  const [only, setOnly] = useState<string>('all');
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<BoardColumn | null>(null);
  const [stopping, setStopping] = useState<SliceEntry | null>(null);
  // Cards dropped and waiting for Relay to move them: shown where they were dropped, faded and not draggable, until
  // their slice is there or the move was refused or queued (the owner, 2026-11-27)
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
    const settle = () => setMoving((was) => {
      const next = { ...was };
      delete next[specPath];
      return next;
    });
    void run.then((outcome) => (outcome === 'moved' ? undefined : settle()), settle);
    // (never held for ever: Relay's answer and the plan's change come in seconds)
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      settle();
    }, 60_000);
    timers.current.add(timer);
  };
  // A card is let go once its slice is where it was dropped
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
  // (what "Start all" starts: the planned slices this column shows, in the order they can be built)
  const toStart = startAllOf(shown);
  const startAll = async () => {
    // (one after the other, in dependency order: each is the Build of its own card, and one that must wait is queued)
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
    // (a card waiting for Relay is not moved again)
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
  return (
    <div className="k-board-wrap">
      <div className="k-board-bar">
        <label htmlFor="board-milestone">Milestone</label>
        <Select id="board-milestone" className="k-board-pick" label="Milestone" value={only} onChange={setOnly} options={[{ value: 'all', label: 'All milestones' }, ...milestones.map((milestone) => ({ value: milestone.id, label: `${tagOf(milestone)} · ${milestone.title}` }))]} />
        <span className="k-grow" />
        <span className="k-board-hint">Drag a card to build, stop or try again. Relay moves the rest.</span>
      </div>
      <div className="k-board">
        {BOARD_COLUMNS.map((column) => {
          const cards = shown.filter((entry) => columnOf(entry) === column.id);
          // (Done: the latest first)
          const ordered = column.id === 'done' ? [...cards].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)) : cards;
          const verdict = lifted ? boardMove(lifted, column.id) : undefined;
          const state = over === column.id && verdict ? ('do' in verdict ? ' k-bcol-yes' : verdict.no ? ' k-bcol-no' : '') : '';
          return (
            <section
              key={column.id}
              className={`k-bcol${state}`}
              aria-label={column.name}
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
                  <Button size="sm" title={`Builds ${toStart.length === 1 ? 'the planned slice' : `the ${toStart.length} planned slices`} shown here, in the order they can be built. One that needs another first waits its turn.`} onClick={startAll}>
                    Start all
                  </Button>
                ) : null}
              </header>
              <div className="k-bcol-cards">
                {ordered.map((entry) => (
                  <Card key={entry.slice.specPath} entry={entry} waiting={!!moving[entry.slice.specPath]} current={selected === entry.slice.specPath} lifted={dragging === entry.slice.specPath} onOpen={() => act.open(entry.slice.specPath)} onOnly={() => setOnly(entry.milestone.id)} onLift={() => setDragging(entry.slice.specPath)} onDrop={() => (setDragging(null), setOver(null))} />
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

function Card({ entry, waiting, current, lifted, onOpen, onOnly, onLift, onDrop }: { entry: SliceEntry; /** Dropped here, waiting for Relay to move it: faded, and not dragged again. */ waiting: boolean; current: boolean; lifted: boolean; onOpen(): void; onOnly(): void; onLift(): void; onDrop(): void }) {
  const stands = standingOf(entry);
  const action = actionOf(entry);
  // (where it is now is the card's hover only, never a line on it: a live line made the cards jump (the owner, 2026-11-30))
  const said = entry.slice.record?.core?.now;
  const now = useClock();
  return (
    <div
      className={`k-bcard${action ? ` k-act k-act-${action}` : ''}${current ? ' k-bcard-current' : ''}${lifted ? ' k-bcard-lifted' : ''}${waiting ? ' k-bcard-waiting' : ''}`}
      aria-busy={waiting || undefined}
      draggable={!waiting}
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
      {/* (said once: what it waits on the owner for is its pill at the top, not said again under the title) */}
      {action ? null : (
        <span className="k-bcard-meta">
          <span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>
        </span>
      )}
      {/* (why it failed: said once, and it does not change. Never what an agent is doing this minute: that moved the card about) */}
      {entry.phase === 'failed' && entry.slice.record?.reason ? <span className="k-bcard-why">{entry.slice.record.reason}</span> : null}
    </div>
  );
}

