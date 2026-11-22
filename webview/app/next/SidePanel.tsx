import type { ReactNode } from 'react';
import { Mark, type Status } from './status';

/** A section of the side panel's body. */
export function PanelSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="sp-section">
      <h5>{title}</h5>
      {children}
    </section>
  );
}

/** What happened, in order: a line each, with its mark and time. */
export function Timeline({ entries }: { entries: { status: Status; text: ReactNode; when?: string }[] }) {
  return (
    <ol className="timeline-next">
      {entries.map((entry, index) => (
        <li key={index}>
          <Mark of={entry.status} />
          <span className="tln-text">{entry.text}</span>
          {entry.when ? <span className="tln-when">{entry.when}</span> : null}
        </li>
      ))}
    </ol>
  );
}
