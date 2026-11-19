import { useCallback, useEffect, useState } from 'react';
import { BOARD_COLUMNS, type Board, type BoardCard, type BoardColumn, type BoardRun } from '../../../src/shared/contracts/board';
import type { Bridge } from '../bridge';

const COLUMN_TITLE: Record<BoardColumn, string> = { needs_you: 'Needs you', working: 'Working', done: 'Done', idle: 'Idle' };
const STATE_LABEL: Record<string, string> = { starting: 'Starting', idle: 'Idle', working: 'Working', needs_user: 'Needs you', stopped: 'Closed', failed: 'Failed', interrupted: 'Cut off' };

/** Loads a query and loads it again whenever anything in the store changes (at most once per frame). */
export function useLive<T>(bridge: Bridge, load: () => Promise<T | undefined>, everyMs = 0): T | undefined {
  const [value, setValue] = useState<T | undefined>();
  const reload = useCallback(async () => {
    const next = await load();
    if (next !== undefined) {
      setValue(next);
    }
  }, [bridge]);
  useEffect(() => {
    void reload();
    let frame = 0;
    let waiting = 0;
    const ask = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        void reload();
      });
    };
    return bridge.onChanges(() => {
      // A wide query (the whole Dashboard) is asked a few times a second at most, however fast replies stream
      if (!everyMs) {
        ask();
      } else {
        waiting ||= window.setTimeout(() => {
          waiting = 0;
          ask();
        }, everyMs);
      }
    });
  }, [bridge, reload, everyMs]);
  return value;
}

/** Cards of one column, grouped by run: a run's coordinator first, its workers under it. */
export function groupCards(cards: BoardCard[], runs: BoardRun[]): { run: BoardRun | undefined; cards: BoardCard[] }[] {
  const groups = new Map<string, { run: BoardRun | undefined; cards: BoardCard[] }>();
  for (const card of [...cards].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = card.runId ?? `solo:${card.sessionId}`;
    const group = groups.get(key) ?? { run: runs.find((run) => run.runId === card.runId), cards: [] };
    group.cards.push(card);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.cards.sort((a, b) => Number(a.parentSessionId !== null) - Number(b.parentSessionId !== null));
  }
  return [...groups.values()];
}

export function BoardColumns({ board, onOpen, onRun }: { board: Board; onOpen(sessionId: string): void; onRun(runId: string): void }) {
  return (
    <div className="board-columns">
      {BOARD_COLUMNS.map((column) => {
        const cards = board.cards.filter((card) => card.column === column);
        return (
          <section key={column} className={`board-column board-${column}`} aria-label={COLUMN_TITLE[column]}>
            <h2>
              {COLUMN_TITLE[column]} <span className="count">{cards.length}</span>
            </h2>
            {groupCards(cards, board.runs).map((group, index) => (
              <div key={group.run?.runId ?? index} className="board-group">
                {group.run ? (
                  <button type="button" className="board-run" onClick={() => onRun(group.run!.runId)} title="Open the job">
                    <span className="board-run-title">{group.run.objective}</span>
                    <span className="board-run-counts">
                      {group.run.tasksDone}/{group.run.tasks} tasks{group.run.tasksFailed ? `, ${group.run.tasksFailed} failed` : ''} · {group.run.turns} replies
                      {group.run.openGates ? ` · ${group.run.openGates} decision${group.run.openGates === 1 ? '' : 's'} waiting` : ''}
                    </span>
                  </button>
                ) : null}
                {group.cards.map((card) => (
                  <button type="button" key={card.sessionId} className={`board-card${card.parentSessionId ? ' board-card-worker' : ''}`} onClick={() => onOpen(card.sessionId)}>
                    <span className="board-card-head">
                      <span className="board-agent">{card.agent}</span>
                      <span className="board-state">{STATE_LABEL[card.state] ?? card.state}</span>
                    </span>
                    {card.task ? <span className="board-task">{card.task}</span> : null}
                    {card.needs ? <span className="board-needs">{card.needs}</span> : null}
                    {!card.needs && card.lastResult ? <span className="board-result">{firstLines(card.lastResult)}</span> : null}
                    {card.queued ? <span className="board-queued">{card.queued} queued</span> : null}
                  </button>
                ))}
              </div>
            ))}
            {!cards.length ? <p className="hint">Nothing here.</p> : null}
          </section>
        );
      })}
    </div>
  );
}

/** A summary's first lines, without its heading: enough to say what the session last did. */
function firstLines(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/^[#*\s_-]+|[*_]+$/g, '').trim())
    .filter((line) => line && !/^Requested\s*(→|->)\s*Done:?$/i.test(line));
  return lines.slice(0, 2).join(' · ').slice(0, 200);
}

/** The board: every session as a card in its column, and the way into chats, runs and settings. */
export function BoardView({ bridge }: { bridge: Bridge }) {
  const board = useLive(bridge, async () => {
    const answer = await bridge.request('board.get', {});
    return answer.ok ? answer.value : undefined;
  });
  return (
    <div className="board">
      <header className="board-head">
        <button type="button" className="primary" onClick={() => void bridge.host('host.newChat', {})}>
          New chat
        </button>
        <button type="button" className="link" onClick={() => void bridge.host('host.openSettings', {})}>
          Settings
        </button>
      </header>
      {board ? (
        <BoardColumns board={board} onOpen={(sessionId) => void bridge.host('host.openChat', { sessionId })} onRun={(runId) => void bridge.host('host.openRun', { runId })} />
      ) : (
        <p className="empty">Loading…</p>
      )}
    </div>
  );
}
