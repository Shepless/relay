import { useEffect, useRef, useState } from 'react';
import type { Decision, Investigation } from '../../../src/shared/contracts/trace';
import type { SliceEntry } from '../shell/model';

/** How many decisions show before "Show all n". */
export const DECISIONS_SHOWN = 3;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-04" as "4 Dec"; a date in any other shape as it is. */
export function decisionDate(date: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  const month = m ? MONTHS[Number(m[1]) - 1] : undefined;
  return m && month ? `${Number(m[2])} ${month}` : date;
}

/** The slices a decision led to: those whose plan names it (`from-decision:`), in roadmap order. */
export const ledTo = (decision: Decision, entries: readonly SliceEntry[]) => entries.filter((entry) => entry.slice.fromDecision === decision.id);

export interface DecisionsProps {
  /** Newest first, as the `trace:` view gives them. */
  decisions: Decision[];
  investigations: Investigation[];
  /** The milestone's slices, for what each decision led to. */
  entries: SliceEntry[];
  /** The decision the address names (`/roadmap/<milestone>/d<n>`), by its number. */
  highlight?: number;
  onSlice(specPath: string): void;
  /** Opens a question's address; left out, its link is not drawn. */
  onInvestigation?(id: string): void;
}

/**
 * A milestone's decisions, newest first: date, sentence, reason, and links to the question each came from and the
 * slices it led to. Three show, then "Show all n". The one the address names is marked and scrolled into view.
 */
export function Decisions({ decisions, investigations, entries, highlight, onSlice, onInvestigation }: DecisionsProps) {
  const [all, setAll] = useState(false);
  const at = decisions.findIndex((decision) => decision.n === highlight);
  // (the decision the address names is never hidden behind "Show all")
  const shown = all || at >= DECISIONS_SHOWN ? decisions : decisions.slice(0, DECISIONS_SHOWN);
  const more = decisions.length - shown.length;
  return (
    <section className="dec-col" aria-label="Decisions">
      <h3 className="dec-title">
        Decisions <span className="dec-n">{decisions.length}</span>
      </h3>
      <ol className="dec-list">
        {shown.map((decision) => (
          <DecisionRow
            key={decision.id}
            decision={decision}
            from={decision.investigationId ? investigations.find((one) => one.id === decision.investigationId) : undefined}
            slices={ledTo(decision, entries)}
            marked={decision.n === highlight}
            onSlice={onSlice}
            onInvestigation={onInvestigation}
          />
        ))}
      </ol>
      {more > 0 ? (
        <button type="button" className="dec-more" onClick={() => setAll(true)}>
          {`Show all ${decisions.length}`}
        </button>
      ) : null}
    </section>
  );
}

interface RowProps {
  decision: Decision;
  from?: Investigation;
  slices: SliceEntry[];
  marked: boolean;
  onSlice(specPath: string): void;
  onInvestigation?(id: string): void;
}

function DecisionRow({ decision, from, slices, marked, onSlice, onInvestigation }: RowProps) {
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (marked) {
      row.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [marked]);
  const question = decision.investigationId;
  const asker = from?.agent ? `${from.agent}'s question` : 'a question';
  return (
    <li ref={row} className="dec" data-decision={decision.id} aria-current={marked ? 'true' : undefined}>
      <span className="dec-date">{decisionDate(decision.date)}</span>
      <span className="dec-text">
        <b className="dec-sentence">{decision.sentence}</b>
        <span className="dec-why">{decision.reason}</span>
        {(question && onInvestigation) || slices.length ? (
          <span className="dec-links">
            {question && onInvestigation ? (
              <button type="button" className="dec-link" onClick={() => onInvestigation(question)}>
                <span aria-hidden="true">◇ </span>
                {`From ${asker}`}
                <span aria-hidden="true"> ›</span>
              </button>
            ) : null}
            {slices.length ? (
              <button type="button" className="dec-link" aria-expanded={open} onClick={() => setOpen(!open)}>
                {`Led to ${slices.length} ${slices.length === 1 ? 'slice' : 'slices'}`}
                <span aria-hidden="true"> ›</span>
              </button>
            ) : null}
          </span>
        ) : null}
        {open && slices.length ? (
          <span className="dec-slices">
            {slices.map((entry) => (
              <button key={entry.slice.specPath} type="button" className="dec-slice" onClick={() => onSlice(entry.slice.specPath)}>
                <span className="dec-num">{entry.n}</span>
                <span className="dec-name">{entry.slice.title}</span>
              </button>
            ))}
          </span>
        ) : null}
      </span>
    </li>
  );
}
