import { nowLine } from '../../../src/shared/core';
import { CheckBadge, KindMark } from '../kit';
import { useClock } from '../ui';
import { ACTION_WORD, actionOf, standingOf, tagOf, type SliceEntry } from './model';

export function Card({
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
        <KindMark kind={entry.slice.kind} />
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
