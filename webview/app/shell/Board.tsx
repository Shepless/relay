import { useState } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { AskDialog } from '../kit';
import { BOARD_COLUMNS, boardColumnOf, boardMove, standingOf, type BoardColumn, type SliceEntry } from './model';

export interface BoardActions {
  agree(specPath: string): void;
  build(specPath: string): void;
  approve(specPath: string): void;
  requestChanges(specPath: string, text: string): void;
  /** A move that is not something Relay can do: said, and the card goes back. */
  refuse(why: string): void;
  open(specPath: string): void;
}

/**
 * The Board (the owner, 2026-11-27): every slice as a card, in five columns from Needs plan to Done. Dragging a
 * card is one of the owner's own actions (agree, build, approve, ask for changes), or it is refused and says why
 * (boardMove, the one rule); Relay alone moves cards through In progress and into Done. A milestone's tag on a card
 * shows that milestone only.
 */
export function Board({ milestones, entries, selected, act }: { milestones: PlanMilestone[]; entries: SliceEntry[]; selected?: string; act: BoardActions }) {
  const [only, setOnly] = useState<string>('all');
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<BoardColumn | null>(null);
  const [asking, setAsking] = useState<SliceEntry | null>(null);
  const shown = entries.filter((entry) => only === 'all' || entry.milestone.id === only);
  const lifted = dragging ? entries.find((entry) => entry.slice.specPath === dragging) : undefined;
  const drop = (to: BoardColumn) => {
    const entry = lifted;
    setDragging(null);
    setOver(null);
    if (!entry) {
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
    if (move.do === 'agree') {
      act.agree(specPath);
    } else if (move.do === 'build') {
      act.build(specPath);
    } else if (move.do === 'approve') {
      act.approve(specPath);
    } else {
      setAsking(entry);
    }
  };
  return (
    <div className="k-board-wrap">
      <div className="k-board-bar">
        <label htmlFor="board-milestone">Milestone</label>
        <select id="board-milestone" className="k-input k-board-pick" value={only} onChange={(event) => setOnly(event.target.value)}>
          <option value="all">All milestones</option>
          {milestones.map((milestone) => (
            <option key={milestone.id} value={milestone.id}>
              {milestone.id} · {milestone.title}
            </option>
          ))}
        </select>
        <span className="k-grow" />
        <span className="k-board-hint">Drag a card to agree, build, approve or ask for changes. Relay moves the rest.</span>
      </div>
      <div className="k-board">
        {BOARD_COLUMNS.map((column) => {
          const cards = shown.filter((entry) => boardColumnOf(entry) === column.id);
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
              </header>
              <div className="k-bcol-cards">
                {ordered.map((entry) => (
                  <Card key={entry.slice.specPath} entry={entry} current={selected === entry.slice.specPath} lifted={dragging === entry.slice.specPath} onOpen={() => act.open(entry.slice.specPath)} onOnly={() => setOnly(entry.milestone.id)} onLift={() => setDragging(entry.slice.specPath)} onDrop={() => (setDragging(null), setOver(null))} />
                ))}
                {!cards.length ? <p className="k-bcol-empty">{column.empty}</p> : null}
              </div>
            </section>
          );
        })}
      </div>
      {asking ? (
        <AskDialog
          title={`Ask for changes to ${asking.n} · ${asking.slice.title}?`}
          prompt="Say what should be different. It goes back to its builder as a new revision, and comes back to you when proven."
          placeHolder="What should change"
          onAnswer={(text) => {
            const entry = asking;
            setAsking(null);
            if (text) {
              act.requestChanges(entry.slice.specPath, text);
            }
          }}
        />
      ) : null}
    </div>
  );
}

function Card({ entry, current, lifted, onOpen, onOnly, onLift, onDrop }: { entry: SliceEntry; current: boolean; lifted: boolean; onOpen(): void; onOnly(): void; onLift(): void; onDrop(): void }) {
  const stands = standingOf(entry);
  const live = entry.phase === 'build' || entry.phase === 'test' || entry.phase === 'review' || entry.phase === 'merging' ? entry.slice.record?.detail : null;
  return (
    <div
      className={`k-bcard k-bcard-${stands.tone}${current ? ' k-bcard-current' : ''}${lifted ? ' k-bcard-lifted' : ''}`}
      draggable
      tabIndex={0}
      role="button"
      aria-label={`${entry.slice.title}: ${stands.word}`}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', entry.slice.specPath);
        onLift();
      }}
      onDragEnd={onDrop}
      onClick={onOpen}
      onKeyDown={(event) => (event.key === 'Enter' ? onOpen() : undefined)}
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
          {entry.milestone.id}
        </button>
        <span className="k-bcard-num">{entry.n}</span>
      </span>
      <span className="k-bcard-title">{entry.slice.title}</span>
      <span className="k-bcard-meta">
        <span className={`k-map-dot k-map-dot-${stands.tone}`} aria-hidden="true" />
        <span className={`k-chip${stands.tone === 'quiet' || stands.tone === 'agreed' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>
      </span>
      {live && live !== 'starting' ? <span className="k-bcard-live">{live}</span> : null}
    </div>
  );
}

